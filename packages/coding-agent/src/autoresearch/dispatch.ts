import { type } from "@oh-my-pi/omptype";
import { AsyncJobError } from "../async/job-manager";
import type { CustomTool } from "../extensibility/custom-tools/types";
import { taskSpawnPermit } from "../task/spawn-run";
import {
	runStructuredSubagent,
	StructuredSubagentError,
	type StructuredSubagentRequest,
} from "../task/structured-subagent";
import type { SingleResult } from "../task/task-details";
import type { ToolSession } from "../tools/registry";

const signalSchema = type({ summary: "string", evidence: type("string").array().atLeastLength(1) });

/** One closure per reserved researcher. A retry must not wake the leader twice. */
export function researchSignal(
	current: () => boolean,
	record: (summary: string, evidence: string[]) => Promise<void>,
): CustomTool<typeof signalSchema> {
	const receipts = new Map<string, Promise<void>>();
	return {
		name: "research_signal",
		label: "Research signal",
		description: "Register a decision-changing observation with verifiable evidence. Not for progress or questions.",
		parameters: signalSchema,
		loadMode: "essential",
		async execute(callId, { summary, evidence }, _update, _ctx, signal) {
			if (!current() || signal?.aborted) throw new Error("Research assignment expired.");
			if (!summary.trim() || !evidence.length || evidence.some(item => !item.trim())) {
				throw new Error("A summary and non-empty evidence are required.");
			}
			let receipt = receipts.get(callId);
			if (!receipt) {
				receipt = record(summary, evidence);
				receipts.set(callId, receipt);
			}
			await receipt;
			if (!current() || signal?.aborted) throw new Error("Research assignment expired.");
			return { content: [{ type: "text", text: "Observation registered." }], details: undefined };
		},
	};
}

export interface ResearchJob {
	jobId: string;
	done: Promise<SingleResult>;
}

export function startResearchJob(session: ToolSession, request: StructuredSubagentRequest): ResearchJob {
	const manager = session.asyncJobManager;
	const ownerId = session.getAgentId?.();
	const id = request.identity?.id;
	if (!manager || !ownerId || !id || request.session !== session || !session.isToolActive?.("task")) {
		throw new Error("Autoresearch requires task support.");
	}
	if (!session.getSessionFile() || !session.getArtifactsDir?.())
		throw new Error("Autoresearch requires a saved session.");
	const permit = taskSpawnPermit(session);
	let result: SingleResult | undefined;
	let failure: unknown;
	const jobId = manager.register(
		"task",
		request.identity?.label ?? id,
		async ({ signal, reportProgress, markRunning }) => {
			await permit.acquire(signal);
			try {
				signal.throwIfAborted();
				markRunning();
				({ result } = await runStructuredSubagent({
					...request,
					signal,
					invocationKind: "task",
					detached: true,
					keepAlive: false,
					schemaMode: "strict",
					structured: true,
					onProgress: progress => {
						void reportProgress(progress.currentTool ?? progress.lastIntent ?? progress.status);
					},
				}));
				if (
					result.aborted ||
					result.exitCode !== 0 ||
					result.error ||
					result.structuredOutput?.status !== "valid"
				) {
					throw new AsyncJobError(
						result.error || result.abortReason || result.stderr || "Invalid research result",
						result.structuredOutput,
					);
				}
				return { text: result.output, structured: result.structuredOutput };
			} catch (error) {
				failure = error;
				if (error instanceof StructuredSubagentError)
					throw new AsyncJobError(error.message, error.result?.structuredOutput);
				throw error;
			} finally {
				permit.release();
			}
		},
		{ id, agentId: id, ownerId, queued: true },
	);
	manager.acknowledgeDeliveries([jobId]);
	const job = manager.getJob(jobId);
	const done = (async () => {
		try {
			if (!job) throw new AsyncJobError("Research job was not registered.");
			await job.promise;
			if (job.status !== "completed" || !result) {
				if (job.status === "cancelled") throw new AsyncJobError("Cancelled");
				throw failure ?? new AsyncJobError(job.errorText ?? "Research job failed.", job.structured);
			}
			return result;
		} finally {
			manager.consumeJobResults([jobId]);
		}
	})();
	return { jobId, done };
}

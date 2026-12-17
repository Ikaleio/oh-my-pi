/** @jsxImportSource @oh-my-pi/pi-tui */
import { logger, prompt } from "@oh-my-pi/pi-utils";
import type { ExtensionAPI, ExtensionContext } from "../extensibility/extensions";
import findingTemplate from "../prompts/autoresearch/finding.md" with { type: "text" };
import { RESEARCH_FINDING_MESSAGE_TYPE } from "../session/transcript/messages";
import type { ToolSession } from "../tools/registry";
import { truncateLineBytes } from "../tools/streaming-output";
import { address, type Observation, type ResearchProject } from "./journal";

const skip = "NO_UPDATE";
const interval = 120_000;

interface Finding {
	observation: Observation;
	change?: string;
}

function brief({ observation, change }: Finding) {
	const observed = observation.kind === "signal" ? observation.summary : observation.report.observations;
	const evidence = observation.kind === "signal" ? observation.evidence : observation.report.evidence;
	const unexpected = observation.kind === "report" ? observation.report.surprise : undefined;
	return {
		record: address(observation),
		observed: truncateLineBytes(observed, 900).text,
		evidence: evidence.slice(0, 2).map(item => truncateLineBytes(item, 200).text),
		unexpected: unexpected && truncateLineBytes(unexpected, 360).text,
		interpretation: change && truncateLineBytes(change, 460).text,
	};
}

/** Only Main's words enter the conversation. A side turn can neither run tools nor steer the foreground. */
export function createFindingChannel(
	api: ExtensionAPI,
	session: ToolSession,
	settled: () => Promise<void>,
	context: () => ExtensionContext | undefined,
) {
	const pending: Finding[] = [];
	let project: ResearchProject | undefined;
	let timer: NodeJS.Timeout | undefined;
	let drafting: AbortController | undefined;
	let next = 0;

	api.registerMessageRenderer(RESEARCH_FINDING_MESSAGE_TYPE, message =>
		typeof message.content === "string" ? <md text={message.content} /> : undefined,
	);
	api.on("agent_start", () => drafting?.abort());
	api.on("agent_end", () => schedule());

	function clear() {
		clearTimeout(timer);
		timer = undefined;
		drafting?.abort();
		drafting = undefined;
		project = undefined;
		pending.length = 0;
		next = 0;
	}

	function offer(p: ResearchProject, observation: Observation, change?: string) {
		project = p;
		pending.push({ observation, change });
		if (pending.length > 3) pending.shift();
		schedule();
	}

	function update(p?: ResearchProject) {
		if (!p || p.status !== "running" || p.latest.kind === "revise") return clear();
		const entry = p.latest;
		// Signals and evidenced surprises matter even before the next Leader takes stock.
		if (entry.kind === "signal" || (entry.kind === "report" && p.leads.has(entry.id))) return offer(p, entry);
		if (entry.kind === "review" && p.objections.at(-1) === entry) drafting?.abort();
		if (entry.kind !== "decision") return;
		const { action, progress, delivery } = entry.decision;
		if (action === "ask" || action === "finish" || action === "stalled") return clear();

		// Only credited deltas: the journal already checked freshness, evidence and duplicates.
		const moved = p.lastDelivery === entry ? delivery : undefined;
		const pivot = moved && (moved.kind === "redirect" || moved.kind === "eliminate" || moved.kind === "unblock");
		const delta = pivot ? moved : p.lastAdvance === entry ? progress : undefined;
		if (!delta || delta.kind === "coverage") return;
		const source = p.get(delta.source.trim());
		// A signal or surprise was already offered when it arrived.
		if (source?.kind === "report" && !source.report.surprise?.trim()) offer(p, source, delta.change);
	}

	function schedule() {
		if (!pending.length || timer || drafting) return;
		timer = setTimeout(
			() => {
				timer = undefined;
				void share();
			},
			Math.max(0, next - performance.now()),
		).unref();
	}

	async function share() {
		const ctx = context();
		const p = project;
		if (!p || !ctx?.runEphemeralTurn || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		const abort = (drafting = new AbortController());
		const current = () => !abort.signal.aborted && session.research?.active && !session.isDisposed?.();
		try {
			await settled();
			if (!current() || !ctx.isIdle() || ctx.hasPendingMessages()) return;
			const objection = p.objections.at(-1)?.review;
			const promptText = prompt.render(findingTemplate, {
				skip,
				goal: truncateLineBytes(p.goal, 800).text,
				findings: JSON.stringify(pending.map(brief)),
				objection: objection && truncateLineBytes(objection.reason, 500).text,
			});
			const latest = pending.at(-1);
			for (let attempt = 0; attempt < 2; attempt++) {
				session.costGate?.admit();
				const { replyText, assistantMessage } = await ctx.runEphemeralTurn({
					promptText,
					purpose: RESEARCH_FINDING_MESSAGE_TYPE,
					signal: abort.signal,
				});
				await settled();
				if (!current() || latest !== pending.at(-1) || !ctx.isIdle() || ctx.hasPendingMessages()) return;
				if (assistantMessage.stopReason !== "stop")
					throw new Error(`Incomplete reply: ${assistantMessage.stopReason}`);
				// An empty provider response is not an editorial decision to stay quiet.
				if (!replyText) continue;
				pending.length = 0;
				next = performance.now() + interval;
				if (replyText.includes(skip)) return;
				const { api: modelApi, provider, model } = assistantMessage;
				api.sendMessage({
					customType: RESEARCH_FINDING_MESSAGE_TYPE,
					content: replyText,
					display: true,
					details: { api: modelApi, provider, model },
				});
				return;
			}
			throw new Error("Empty reply after retry");
		} catch (error) {
			if (!current()) return;
			logger.warn("Could not share a research finding", { error: String(error) });
			pending.length = 0;
		} finally {
			if (drafting === abort) {
				drafting = undefined;
				if (session.research?.active && ctx.isIdle() && !ctx.hasPendingMessages()) schedule();
			}
		}
	}

	return { update, clear };
}

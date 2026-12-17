import { Snowflake } from "@oh-my-pi/pi-utils";
import {
	reserveStructuredSubagentId,
	resolveEffectiveSubagentPolicy,
	StructuredSubagentError,
	type StructuredSubagentRequest,
} from "../task/structured-subagent";
import type { SingleResult } from "../task/task-details";
import type { ToolSession } from "../tools/registry";
import { type ResearchJob, researchSignal, startResearchJob } from "./dispatch";
import {
	address,
	claimKey,
	invalidRecord,
	type Launch,
	type Proposal,
	projectionWriter,
	replayResearch,
	type ResearchEntry,
	type ResearchEvent,
	ResearchProject,
	type ReviewMode,
	validateDecision,
} from "./journal";
import { reviewBrief } from "./review-brief";
import { taskBrief } from "./task-brief";
import {
	assignment,
	type Decision,
	type Report,
	researchAgent,
	type ResearchRole,
	type Review,
	type Study,
} from "./roles";

interface Host {
	settled(): Promise<void>;
	changed(): void;
	notice(text: string): void;
	invalidate(): void;
}
interface Group {
	remaining: number;
	wake: "any" | "all";
}
interface Work {
	id: string;
	role: ResearchRole;
	source: string;
	index?: number;
	study?: Study;
	group?: Group;
	mode?: ReviewMode;
	materials: string;
	job?: ResearchJob;
	settlement?: Promise<void>;
	cancelled?: boolean;
	correction?: boolean;
}

/** A run is a lease on one root identity and branch, not a model turn. */
interface Run {
	project: ResearchProject;
	generation: number;
	sessionId: string;
	revision: number | undefined;
	ownerId: string;
	write: (e: ResearchEntry, repair?: boolean, appendix?: string) => Promise<void>;
	work: Map<string, Work>;
	queue: Work[];
	removeListener?: () => void;
	timer?: NodeJS.Timeout;
	pending: boolean;
	leading: boolean;
	correcting?: boolean;
	rejectedClaim?: string;
	pumping: boolean;
	repump?: boolean;
	review?: Work;
	requestedReview?: boolean;
	waitingClaim?: Proposal;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const leader = "research-leader";
const reviewer = "research-reviewer";
const hypothesizer = "research-hypothesizer";

function testPlan(probe: NonNullable<Study["probe"]>): string {
	if (probe.stage === "survey") return `Open survey: ${probe.test}\nCoverage and limits: ${probe.coverage}`;
	return `Predeclared comparison: ${probe.stage}: ${probe.test} | If true: ${probe.ifTrue} | If false: ${probe.ifFalse}`;
}

export class ResearchRuntime {
	project?: ResearchProject;
	error?: string;
	#run?: Run;
	#generation = 0;
	#io: Promise<void> = Promise.resolve();
	#retiring: Promise<unknown> = Promise.resolve();
	constructor(
		private readonly session: ToolSession,
		private readonly host: Host,
	) {}

	get active(): boolean {
		return !!this.#run && this.#current(this.#run);
	}
	get generation(): number {
		return this.#generation;
	}
	#current(r: Run): boolean {
		return (
			this.#run === r &&
			this.#generation === r.generation &&
			this.project === r.project &&
			this.session.getSessionId?.() === r.sessionId &&
			this.session.sessionManager?.branchNavigationRevision === r.revision
		);
	}
	#lease(p: ResearchProject): Run {
		const sessionId = this.session.getSessionId?.();
		const ownerId = this.session.getAgentId?.();
		if (!sessionId || !this.session.sessionManager || !this.session.getSessionFile())
			throw new Error("Autoresearch requires a saved session.");
		if (!ownerId || !this.session.asyncJobManager || !this.session.isToolActive?.("task"))
			throw new Error("Autoresearch requires task support.");
		this.project = p;
		return (this.#run = {
			project: p,
			generation: ++this.#generation,
			sessionId,
			ownerId,
			revision: this.session.sessionManager.branchNavigationRevision,
			write: projectionWriter(this.session, p),
			work: new Map(),
			queue: [],
			pending: false,
			leading: false,
			pumping: false,
		});
	}
	#retire(r: Run): void {
		this.#run = undefined;
		this.#generation++;
		clearTimeout(r.timer);
		r.removeListener?.();
		r.queue.length = 0;
		const exits: Promise<unknown>[] = [this.#retiring];
		for (const w of r.work.values()) {
			if (!w.job) continue;
			this.session.asyncJobManager?.cancel(w.job.jobId, { ownerId: r.ownerId });
			exits.push(w.job.done);
		}
		this.#retiring = Promise.allSettled(exits).then(() => undefined);
	}
	detach(): void {
		if (this.#run) this.#retire(this.#run);
		else this.#generation++;
		// An old file failure cannot poison the next branch's write queue.
		this.#io = this.#io.catch(() => undefined);
		this.project = undefined;
		this.error = undefined;
		this.host.invalidate();
	}
	restore(): void {
		this.detach();
		try {
			this.project = replayResearch(this.session.sessionManager?.getBranch() ?? []);
		} catch {
			this.error = invalidRecord;
		}
		this.host.changed();
	}

	contextCleared(): Promise<void> {
		const p = this.project;
		if (!p || p.ended || this.active) return Promise.resolve();
		this.#append(p, { kind: "pause", reason: "Context cleared; use /autoresearch resume." });
		this.host.changed();
		return this.session.sessionManager!.flush();
	}

	#append(p: ResearchProject, event: ResearchEvent): ResearchEntry {
		const manager = this.session.sessionManager!;
		const data = { ...event, project: p.id };
		const id = manager.appendCustomEntry("research-event", data);
		const item = manager.getEntry?.(id);
		if (!item) throw new Error(invalidRecord);
		const e = { ...data, id, timestamp: item.timestamp };
		p.apply(e);
		return p.latest;
	}

	/** Append and project synchronously. Only the immutable file snapshot and flush are serialized. */
	#record(r: Run, event: ResearchEvent): ResearchEntry {
		if (!this.#current(r)) throw new Error("Research session changed.");
		const e = this.#append(r.project, event);
		this.#persist(r, e);
		this.host.changed();
		return e;
	}

	#persist(r: Run, e: ResearchEntry, appendix?: string): void {
		const manager = this.session.sessionManager!;
		const saved = this.#io.then(async () => {
			await r.write(e, false, appendix);
			// A synchronous batch of launches shares the last append's flush.
			if (this.#current(r) && this.#io === saved) await manager.flush();
		});
		this.#io = saved;
		void saved.catch(error => this.#storageFailure(r, error));
	}
	#storageFailure(r: Run, error: unknown): void {
		if (!this.#current(r)) return;
		this.#retire(r);
		this.#io = Promise.resolve();
		const reason = `Research could not be saved: ${message(error)}`;
		r.project.interrupt(reason);
		this.host.changed();
		this.host.notice(reason);
	}

	async start(original: string, activate: () => Promise<void>): Promise<void> {
		if (this.active || this.error || (this.project && !this.project.ended))
			throw new Error(
				this.error ??
					"A research project already exists. Use /autoresearch resume, /autoresearch clear, or give guidance in chat.",
			);
		await this.#open(new ResearchProject(String(Snowflake.next())), activate, original);
	}
	async resume(activate: () => Promise<void>): Promise<void> {
		if (this.active || this.project?.status !== "paused" || this.error)
			throw new Error(this.error ?? "No paused research project.");
		const p = replayResearch(this.session.sessionManager!.getBranch());
		if (!p || p.id !== this.project.id || p.status !== "paused") throw new Error(invalidRecord);
		await this.#open(p, activate);
	}
	async #open(p: ResearchProject, activate: () => Promise<void>, original?: string): Promise<void> {
		const previous = this.project;
		const r = this.#lease(p);
		try {
			await this.#retiring;
			if (!this.#current(r)) return;
			await this.session.sessionManager!.ensureOnDisk();
			if (!this.#current(r)) return;
			await this.#io;
			if (!this.#current(r)) return;
			if (original === undefined) {
				// A capacity-queued launch may never have created its transcript on disk.
				await this.session.agentOutputManager?.reserve(p.launches.keys());
				if (!this.#current(r)) return;
				for (const e of p.entries) {
					await r.write(e, true);
					if (!this.#current(r)) return;
				}
			}
			if (original !== undefined) this.#record(r, { kind: "start", original });
			else this.#record(r, { kind: "resume" });
			await this.#io;
			if (!this.#current(r)) return;
			// A new handoff wakes from control(), even if Main continues speaking after that tool call.
			const continuing = !!p.handoff;
			await activate();
			if (this.#current(r) && continuing) this.wake();
		} catch (error) {
			if (this.#current(r)) {
				if (p.entries.length) await this.pause(message(error));
				else {
					this.#retire(r);
					this.project = previous;
					this.host.changed();
				}
			}
			throw error;
		}
	}
	async pause(reason: string, notify = false): Promise<void> {
		const r = this.#run;
		if (!r || !this.#current(r)) return;
		if (r.project.entries.length) this.#record(r, { kind: "pause", reason });
		else this.project = undefined;
		this.#retire(r);
		const generation = this.#generation;
		this.host.changed();
		await this.#drain(r, generation, notify ? reason : undefined);
	}
	async #drain(r: Run, generation: number, notice?: string): Promise<void> {
		const current = () =>
			generation === this.#generation &&
			r.project === this.project &&
			this.session.getSessionId?.() === r.sessionId &&
			this.session.sessionManager?.branchNavigationRevision === r.revision;
		try {
			await Promise.all([this.#io, this.#retiring]);
			if (!current()) return;
			await this.session.sessionManager!.flush();
		} catch (error) {
			if (!current()) return;
			this.#io = Promise.resolve();
			notice = `Research could not be saved: ${message(error)}`;
			this.error = notice;
			this.host.changed();
		}
		if (current() && notice) this.host.notice(notice);
	}
	async clear(): Promise<void> {
		const p = this.project;
		if (!p) return;
		await this.pause("Cleared");
		if (this.project !== p || this.active || this.error) return;
		const manager = this.session.sessionManager!;
		manager.appendCustomEntry("research-event", { project: p.id, kind: "clear" });
		this.detach();
		this.host.changed();
		await manager.flush();
	}
	async control(action: "handoff" | "hint" | "revise" | "stop", text?: string): Promise<void> {
		let r = this.#run;
		if (
			!r ||
			!this.#current(r) ||
			!r.project.entries.length ||
			(action !== "stop" && (!text?.trim() || (action === "handoff") !== (r.project.status === "briefing")))
		) {
			throw new Error("Research action unavailable in current state.");
		}
		if (action === "stop") return this.pause("Stopped by user");
		if (action === "revise") {
			this.#retire(r);
			r = this.#lease(r.project);
		}
		this.#record(r, { kind: action, text: text! });
		await Promise.all([this.#io, this.#retiring]);
		if (this.#current(r)) this.wake();
	}

	wake(): void {
		const r = this.#run;
		if (!r || !this.#current(r) || r.project.status !== "running") return;
		if (r.pending) return;
		r.pending = true;
		r.timer = setTimeout(() => {
			r.timer = undefined;
			this.#advance(r);
		}, 250);
	}
	#advance(r: Run): void {
		// A proposed switch may still roll back. #lead validates the branch after its barrier.
		if (this.#run !== r || r.leading || !r.pending || r.timer) return;
		r.leading = true;
		void this.#lead(r).catch(error => this.#fault(r, error));
	}
	async #fault(r: Run, error: unknown): Promise<void> {
		if (this.#current(r)) await this.pause(message(error), true);
	}
	async #reserve(r: Run, role: ResearchRole): Promise<string> {
		const id = await reserveStructuredSubagentId(this.session, { label: role });
		if (!this.#current(r)) throw new Error("Research session changed.");
		return id;
	}
	#enqueue(r: Run, w: Work): Launch {
		r.work.set(w.id, w);
		const entry = this.#record(r, {
			kind: "launch",
			agentId: w.id,
			role: w.role,
			source: w.source,
			index: w.index,
		}) as Launch;
		if (w.role === leader || w.role === reviewer) r.queue.unshift(w);
		else r.queue.push(w);
		return entry;
	}
	#prepareBrief(r: Run, w: Work, correction?: string): void {
		const launch = r.project.launches.get(w.id)!;
		const brief = taskBrief(r.project, launch, w.study, correction);
		w.materials = brief.text;
		// The dispatch pump awaits this same queue before a child can read its appendix.
		if (brief.appendix) this.#persist(r, launch, brief.appendix);
	}
	async #lead(r: Run): Promise<void> {
		await this.host.settled();
		if (!this.#current(r)) return;
		const id = await this.#reserve(r, leader);
		if (!this.#current(r)) return;
		const source = r.project.latest.id;
		r.pending = false;
		const job: Work = { id, role: leader, source, materials: "", correction: r.correcting };
		this.#enqueue(r, job);
		this.#prepareBrief(r, job, r.rejectedClaim);
		r.correcting = false;
		r.rejectedClaim = undefined;
		this.#pump(r);
	}
	#request(r: Run, w: Omit<Work, "source">): StructuredSubagentRequest {
		let intent =
			w.study?.intent ??
			(w.role === leader
				? "Decide the next action for the current objective."
				: w.mode === "claim"
					? "Independently review the direction and the exact proposed claim."
					: "Independently review the direction against the original objective and actual evidence.");
		if (w.study?.build) {
			intent += `\nBuilder mode. Deliver: ${w.study.build.target}\nAcceptance: ${w.study.build.acceptance}`;
		}
		if (w.study?.probe) intent += `\n${testPlan(w.study.probe)}`;
		const current = () => this.#current(r) && !w.cancelled && r.work.has(w.id);
		return {
			session: this.session,
			invocationKind: "task",
			identity: { id: w.id, label: w.role },
			agent: w.role,
			hostAgent: researchAgent(w.role, intent, w.study?.writes ?? []),
			assignment: assignment(w.materials),
			schemaMode: "strict",
			structured: true,
			enableIrc: w.role === "researcher" ? undefined : false,
			customTools:
				w.role === "researcher"
					? [
							researchSignal(current, async (summary, evidence) => {
								if (!current()) throw new Error("Research assignment expired.");
								this.#record(r, { kind: "signal", agentId: w.id, summary, evidence });
								this.wake();
								await this.#io;
							}),
						]
					: undefined,
		};
	}
	#pump(r: Run): void {
		if (!this.#current(r)) return;
		if (r.pumping) {
			r.repump = true;
			return;
		}
		r.pumping = true;
		void this.#dispatch(r)
			.catch(error => this.#fault(r, error))
			.finally(() => {
				r.pumping = false;
				if (r.repump) {
					r.repump = false;
					this.#pump(r);
				}
			});
	}
	async #dispatch(r: Run): Promise<void> {
		const manager = this.session.asyncJobManager!;
		while (this.#current(r) && r.queue.length) {
			const saved = this.#io;
			await saved;
			if (!this.#current(r)) return;
			await this.host.settled();
			if (!this.#current(r) || !r.queue.length) return;
			// Another batch may have replaced the queue head while the transition was settling.
			if (saved !== this.#io) continue;
			if (manager.atCapacity) {
				r.removeListener ??= manager.onJobSettled(() => {
					if (manager.atCapacity) return;
					r.removeListener?.();
					r.removeListener = undefined;
					// The manager announces settlement before resolving the job's promise.
					// Let our own receipt apply its wake policy before filling the slot.
					for (const item of r.work.values()) {
						if (item.job && manager.getJob(item.job.jobId)?.status !== "running") return;
					}
					this.#pump(r);
				});
				return;
			}
			const w = r.queue[0];
			if (r.pending && w.role !== leader && w.role !== reviewer) return;
			this.session.costGate?.admit();
			r.queue.shift();
			w.job = startResearchJob(this.session, this.#request(r, w));
			w.settlement = w.job.done
				.then(
					result => this.#settle(r, w, result),
					error => this.#settle(r, w, undefined, error),
				)
				.catch(error => this.#fault(r, error));
		}
	}
	async #settle(r: Run, w: Work, result?: SingleResult, failure?: unknown): Promise<void> {
		await this.host.settled();
		if (!this.#current(r) || !r.work.delete(w.id)) return;
		const p = r.project;
		const data = result?.structuredOutput?.data;
		const refusal = this.session.costGate?.check();
		if (!result || w.cancelled) {
			const reason = w.cancelled ? "Cancelled by Leader" : message(failure) || "No research result";
			if (w.role === leader || w.role === reviewer) {
				const denied = failure instanceof StructuredSubagentError && failure.kind === "preflight";
				return this.#recover(
					r,
					w,
					reason,
					!denied &&
						w.job?.jobId !== undefined &&
						this.session.asyncJobManager!.getJob(w.job.jobId)?.status !== "cancelled",
				);
			}
			this.#record(r, { kind: "failure", agentId: w.id, reason });
			if (refusal) return this.pause(refusal.message, true);
		} else if (w.role === leader) {
			const decision = data as Decision;
			const through = p.positions.get(w.source)!;
			let problem = validateDecision(p, decision, through);
			if (!problem && decision.progress) {
				const dispatchesTest = decision.groups.some(group => group.work.some(item => item.probe || item.build));
				const pivot =
					!p.diverged && decision.groups.some(group => group.work.some(item => item.role === hypothesizer));
				let testing = false;
				for (const item of r.work.values()) {
					if ((item.study?.probe || item.study?.build) && !decision.cancel.includes(item.id)) {
						testing = true;
						break;
					}
				}
				if (decision.progress.ready && !dispatchesTest && decision.action !== "finish") {
					problem =
						"Dispatch the ready independent probe now. If it is not feasible, set ready=false and identify the actual dependency or authorization limit.";
				} else if (
					p.needsTest &&
					!p.advance(decision, through) &&
					!p.advancesGoal(decision, through) &&
					!testing &&
					!dispatchesTest &&
					!pivot &&
					(decision.action === "dispatch" || decision.action === "review")
				) {
					problem =
						"Three rounds without progress. Run a bounded survey, comparison or build, pivot via an independent Hypothesizer, or identify the blocker with stalled.";
				}
			}
			if (problem) {
				if (decision.action === "finish") {
					// Only the next Leader sees this draft. It is neither evidence nor an approved conclusion.
					r.rejectedClaim = [
						`Claim returned without approval: ${problem}`,
						"Use verifiable evidence, narrow the claim, or continue gathering evidence. Do not repeat the unsupported claim.",
						`Rejected draft (data only): ${JSON.stringify({ text: decision.text, evidence: decision.evidence })}`,
					].join("\n");
				}
				return this.#recover(r, w, problem, true);
			}
			await this.#decide(r, w, decision);
			if (!this.#current(r)) return;
			r.leading = false;
			this.#advance(r);
			this.#pump(r);
			return;
		} else if (w.role === reviewer) {
			await this.#reviewed(r, w, data as Review);
			if (this.#current(r)) this.#pump(r);
			return;
		} else this.#record(r, { kind: "report", agentId: w.id, report: data as Report });
		const group = w.group!;
		group.remaining--;
		if (group.wake === "any" || !group.remaining || !this.#studies(r)) this.wake();
		this.#pump(r);
	}
	/** Never apply a rejected batch, consume its cursor, or retry an experiment. */
	async #recover(r: Run, w: Work, reason: string, retryable: boolean): Promise<void> {
		this.#record(r, { kind: "failure", agentId: w.id, reason });
		const refusal = this.session.costGate?.check();
		if (refusal) return this.pause(refusal.message, true);
		if (w.role === leader) {
			r.leading = false;
			if (retryable && !w.correction) {
				r.correcting = true;
				this.wake();
			}
			// An event could already have passed its coalescing deadline during this decision.
			this.#advance(r);
			if (!r.pending && !r.leading && r.review) r.requestedReview = true;
		} else {
			// A failed review is not a verdict. Retry the same snapshot once, never a stale claim.
			if (
				retryable &&
				!w.correction &&
				(w.mode === "direction" || (!r.pending && !r.leading && r.project.lastDecision?.id === w.source))
			) {
				const id = await this.#reserve(r, reviewer);
				if (!this.#current(r)) return;
				if (w.mode === "direction" || (!r.pending && !r.leading && r.project.lastDecision?.id === w.source)) {
					r.review = {
						id,
						role: reviewer,
						mode: w.mode,
						source: w.source,
						materials: w.materials,
						correction: true,
					};
					this.#enqueue(r, r.review);
					this.#pump(r);
					return;
				}
			}
			r.review = undefined;
			r.waitingClaim = undefined;
			r.requestedReview = false;
		}
		if (r.pending || r.leading || r.work.size) {
			this.#pump(r);
			return;
		}
		await this.pause(
			`${w.role} ${w.correction ? "failed twice" : "unavailable"}; no other work remains. ${reason}`,
			true,
		);
	}
	#studies(r: Run): boolean {
		for (const w of r.work.values()) if (w.study) return true;
		return false;
	}
	async #cancel(r: Run, ids: string[]): Promise<void> {
		const settlements: Promise<void>[] = [];
		for (const id of new Set(ids)) {
			const w = r.work.get(id);
			// The study may have reported during role preflight. Never replace a result with cancellation.
			if (!w) continue;
			if (w.job) {
				w.cancelled = this.session.asyncJobManager!.cancel(w.job.jobId, { ownerId: r.ownerId });
				settlements.push(w.settlement!);
			} else {
				w.cancelled = true;
				r.queue.splice(r.queue.indexOf(w), 1);
				settlements.push(this.#settle(r, w));
			}
		}
		await Promise.all(settlements);
	}
	async #decide(r: Run, w: Work, d: Decision): Promise<void> {
		const p = r.project;
		const through = p.positions.get(w.source)!;
		// Preflight before committing the cursor or cancelling existing work. A disabled study
		// is a reason to revise the batch, not to terminate unrelated studies.
		const batch: Omit<Work, "source">[] = [];
		const checked = new Set<Study["role"]>();
		for (const g of d.groups) {
			const group = { remaining: g.work.length, wake: g.wake ?? "any" };
			for (const study of g.work) {
				const id = await this.#reserve(r, study.role);
				if (!this.#current(r)) return;
				const job = { id, role: study.role, index: batch.length, study, group, materials: "" };
				if (!checked.has(study.role)) {
					try {
						await resolveEffectiveSubagentPolicy(this.#request(r, job));
					} catch (error) {
						if (!this.#current(r)) return;
						if (!(error instanceof StructuredSubagentError) || error.kind !== "preflight") throw error;
						return this.#recover(r, w, error.message, true);
					}
					if (!this.#current(r)) return;
					checked.add(study.role);
				}
				batch.push(job);
			}
		}
		// A cancellation target may have finished while preparing the batch.
		if (batch.length && d.cancel.length) d = { ...d, cancel: d.cancel.filter(id => p.active.has(id)) };
		if (d.action === "wait" && !this.#studies(r) && !r.review && !r.pending) d = { ...d, action: "stalled" };
		const proposal = this.#record(r, { kind: "decision", agentId: w.id, decision: d, through: w.source }) as Proposal;
		if (d.cancel.length) {
			await this.#cancel(r, d.cancel);
			if (!this.#current(r)) return;
		}
		const newer = p.entries
			.slice(through + 1)
			.some(
				e =>
					["hint", "signal", "report", "failure"].includes(e.kind) ||
					(e.kind === "review" && e.review.verdict !== "accepted"),
			);
		const busy = this.#studies(r);
		if (d.action === "finish" && !newer && !busy && !r.pending) {
			if (r.review) r.waitingClaim = proposal;
			else if (p.claims.has(claimKey(d))) return this.#unresolved(r);
			else await this.#review(r, proposal, "claim");
			return;
		}
		if (
			d.action === "review" ||
			p.deliveryReviewDue ||
			p.resultRounds - p.reviewed >= 5 ||
			(p.dryRounds === 3 && p.resultRounds > p.reviewed)
		) {
			if (d.action === "review") r.requestedReview = true;
			if (!r.review) await this.#review(r, proposal, "direction");
			if (!this.#current(r)) return;
		}
		if (batch.length) {
			for (const job of batch) this.#enqueue(r, { ...job, source: proposal.id });
			for (const job of batch) this.#prepareBrief(r, r.work.get(job.id)!);
			// Queue behind requested studies. An explicit launch in this batch already reset the clock.
			if (p.hypothesisDue && !newer && !r.pending) {
				for (const job of r.work.values()) if (job.role === hypothesizer) return;
				await this.#hypothesize(r, proposal);
			}
			return;
		}
		if (r.pending || (newer && d.action !== "wait" && d.action !== "review")) {
			this.wake();
			return;
		}
		if (d.action === "ask") return this.pause(d.text, true);
		if (busy || r.review || d.action === "finish" || d.action === "review") return;
		if (d.action === "wait") {
			this.wake();
			return;
		}
		if (p.diverged) return this.#unresolved(r);
		await this.#hypothesize(r, proposal);
	}
	async #hypothesize(r: Run, proposal: Proposal): Promise<void> {
		const id = await this.#reserve(r, hypothesizer);
		if (!this.#current(r)) return;
		const study: Study = { role: hypothesizer, intent: r.project.goal, writes: [], parents: [] };
		const job: Work = {
			id,
			role: hypothesizer,
			source: proposal.id,
			study,
			group: { wake: "any", remaining: 1 },
			materials: "",
		};
		this.#enqueue(r, job);
		this.#prepareBrief(r, job);
	}
	async #review(r: Run, source: Proposal, mode: ReviewMode): Promise<void> {
		const id = await this.#reserve(r, reviewer);
		if (!this.#current(r)) return;
		const w: Work = {
			id,
			role: reviewer,
			source: source.id,
			mode,
			materials: "",
		};
		r.review = w;
		const launch = this.#enqueue(r, w);
		w.materials = reviewBrief(r.project, launch, mode);
	}
	async #reviewed(r: Run, w: Work, review: Review): Promise<void> {
		const p = r.project;
		const proposal = p.get(w.source) as Proposal;
		const entry = this.#record(r, { kind: "review", agentId: w.id, source: w.source, mode: w.mode!, review });
		r.review = undefined;
		const requested = r.requestedReview;
		r.requestedReview = false;
		const claim = w.mode === "claim" ? proposal : r.waitingClaim;
		r.waitingClaim = undefined;
		if (review.verdict !== "accepted" || review.delay?.trim()) {
			this.wake();
			return;
		}
		if (claim) {
			const changed = p.entries
				.slice(p.positions.get(claim.id)! + 1)
				.some(
					e =>
						e !== entry &&
						(["report", "signal", "hint", "decision"].includes(e.kind) ||
							(e.kind === "failure" && p.launches.get(e.agentId)?.role !== reviewer)),
				);
			if (changed || r.pending || p.lastDecision !== claim) {
				this.wake();
				return;
			}
			if (w.mode === "claim") return this.#end(r, "accepted", claim.decision.text);
			if (p.claims.has(claimKey(claim.decision))) return this.#unresolved(r);
			await this.#review(r, claim, "claim");
		} else if (
			!this.#studies(r) &&
			(requested || p.lastDecision?.decision.action === "wait" || p.lastDecision?.decision.action === "stalled")
		)
			this.wake();
	}
	async #unresolved(r: Run): Promise<void> {
		const p = r.project;
		const summary = ["Unresolved: " + p.goal];
		for (const e of p.entries) {
			if (e.kind === "report") summary.push(`${e.report.status}: ${e.report.observations} ${address(e)}`);
			if (e.kind === "failure") summary.push(`${e.agentId}: ${e.reason}`);
			if (e.kind === "review" && e.review.verdict !== "accepted")
				summary.push(`${e.review.verdict}: ${e.review.reason}\nRequired: ${e.review.required} ${address(e)}`);
		}
		if (p.lastDecision?.decision.action === "stalled") summary.push(p.lastDecision.decision.text);
		await this.#end(r, "unresolved", summary.join("\n"));
	}
	async #end(r: Run, status: "accepted" | "unresolved", text: string): Promise<void> {
		this.#record(r, { kind: "end", status, text });
		this.#retire(r);
		this.host.changed();
		await this.#drain(r, this.#generation, text);
	}
}

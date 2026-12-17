import * as fs from "node:fs/promises";
import * as path from "node:path";
import { validateJsonSchemaValue } from "@oh-my-pi/pi-ai/utils/schema";
import { isRecord } from "@oh-my-pi/pi-utils";
import { sessionLocalProtocolOptions } from "../internal-urls/context";
import { resolveLocalRoot } from "../internal-urls/local-root";
import { writeArtifact } from "../session/artifacts";
import type { SessionEntry } from "../session/session-entries";
import type { ToolSession } from "../tools/registry";
import { truncateLineBytes } from "../tools/streaming-output";
import {
	type Decision,
	decisionSchema,
	type Report,
	reportSchema,
	type ResearchRole,
	type Review,
	reviewSchema,
	type Study,
} from "./roles";

export type ReviewMode = "direction" | "claim";
export type ResearchEvent =
	| { kind: "start"; original: string }
	| { kind: "handoff" | "hint" | "revise"; text: string }
	| { kind: "launch"; agentId: string; role: ResearchRole; source: string; index?: number }
	| { kind: "decision"; agentId: string; through: string; decision: Decision }
	| { kind: "signal"; agentId: string; summary: string; evidence: string[] }
	| { kind: "report"; agentId: string; report: Report }
	| { kind: "failure"; agentId: string; reason: string }
	| { kind: "review"; agentId: string; source: string; mode: ReviewMode; review: Review }
	| { kind: "pause"; reason: string }
	| { kind: "resume" | "clear" }
	| { kind: "end"; status: "accepted" | "unresolved"; text: string };
export type ResearchEntry = ResearchEvent & { id: string; timestamp: string; project: string; skippedLeads?: number };
type Entry<K> = Extract<ResearchEntry, { kind: K }>;
export type Launch = Entry<"launch">;
export type Proposal = Entry<"decision">;
export type Observation = Entry<"report" | "signal">;
export const invalidRecord = "Invalid autoresearch record";
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const milestoneKey = (id: string) => id.trim().toLowerCase().replace(/\s+/g, " ");
const safeId = (id: unknown): id is string => typeof id === "string" && /^[\w-]+$/.test(id);

export function claimKey(decision: Decision): string {
	return JSON.stringify([decision.text.trim(), [...new Set(decision.evidence.map(id => id.trim()))].sort()]);
}

/** A rejected proposal is feedback for the next Leader, not an exception in the scheduler. */
export function validateDecision(p: ResearchProject, d: Decision, through: number): string | undefined {
	if (!nonempty(d.state) || !nonempty(d.text) || (d.action === "dispatch") !== d.groups.length > 0) {
		return "Invalid research decision";
	}
	const known = (id: string) => {
		const index = p.positions.get(id.trim());
		return index !== undefined && index <= through ? p.entries[index] : undefined;
	};
	if (d.delivery?.next === "survey" && !nonempty(d.delivery.value))
		return "Describe the information gain and cost of the survey.";
	for (const group of d.groups) {
		if (!group.work.length) return "Empty research group";
		for (const study of group.work) {
			if (
				!nonempty(study.intent) ||
				!study.writes.every(nonempty) ||
				(study.role !== "researcher" && study.writes.length)
			) {
				return "Invalid research assignment";
			}
			if (
				study.build &&
				(study.role !== "researcher" || !nonempty(study.build.target) || !nonempty(study.build.acceptance))
			) {
				return "A build needs a Researcher, a concrete artifact and an acceptance check.";
			}
			const probe = study.probe;
			if (probe) {
				if (study.role !== "researcher" || !nonempty(probe.test))
					return "A probe needs a Researcher and a concrete test.";
				if (probe.stage === "survey") {
					if (!nonempty(probe.coverage)) return "A survey needs bounded coverage and a stopping rule.";
				} else if (
					!nonempty(probe.ifTrue) ||
					!nonempty(probe.ifFalse) ||
					probe.ifTrue.trim() === probe.ifFalse.trim()
				) {
					return "A comparison needs distinct predictions.";
				}
			}
			for (const parent of study.parents) {
				const entry = known(parent);
				if (entry?.kind !== "report" && entry?.kind !== "review") return `Unknown research parent: ${parent}`;
			}
		}
	}
	if (d.action === "finish" && !d.evidence.length) return "A conclusion requires existing evidence.";
	for (const id of d.evidence) {
		const entry = known(id);
		if (!entry) return `Unknown record in this decision snapshot: ${id}`;
		// A question or previous plan can justify waiting, but cannot establish a conclusion.
		if (d.action === "finish" && !["report", "signal", "review", "handoff"].includes(entry.kind)) {
			return `Record ${id} is a ${entry.kind}, not evidence for a final claim. Cite reports, signals, reviews or the handoff.`;
		}
	}
	for (const id of d.cancel) {
		const launch = p.active.get(id);
		if (!launch || launch.index === undefined || !known(launch.id)) return `Cannot cancel research agent: ${id}`;
	}
	return undefined;
}

/** Only the scheduler appends. Replay uses exactly the same synchronous reducer. */
export class ResearchProject {
	readonly entries: ResearchEntry[] = [];
	readonly positions = new Map<string, number>();
	readonly active = new Map<string, Launch>();
	readonly launches = new Map<string, Launch>();
	readonly interrupted: Launch[] = [];
	readonly objections: Entry<"review">[] = [];
	readonly claims = new Set<string>();
	readonly #coverage = new Map<string, number>();
	original = "";
	goal = "";
	handoff?: string;
	handoffRecord?: ResearchEntry;
	revisionRecord?: ResearchEntry;
	readonly hints: ResearchEntry[] = [];
	readonly observations: Observation[] = [];
	readonly signals: Entry<"signal">[] = [];
	readonly contrary: Observation[] = [];
	readonly leads = new Map<string, { observation: string; revisit?: string }>();
	readonly #resolvedLeads = new Set<string>();
	#roundsSinceHypothesis = 0;
	readonly observationIndex = new Map<string, number>();
	lastDecision?: Proposal;
	lastReview?: Entry<"review">;
	status: "briefing" | "running" | "paused" | "accepted" | "unresolved" = "briefing";
	reason = "";
	round = 0;
	resultRounds = 0;
	dryRounds = 0;
	readonly #changes = new Set<string>();
	lastAdvance?: Proposal;
	best?: string;
	lastDelivery?: Proposal;
	readonly goalAdvances = new Set<string>();
	readonly #milestones = new Set<string>();
	readonly #outcomes = new Set<string>();
	knowledgeOnly = 0;
	deliveryCheckpoint?: Proposal;
	reviewed = 0;
	cursor = -1;
	diverged = false;
	constructor(readonly id: string) {}

	get latest(): ResearchEntry {
		return this.entries[this.entries.length - 1];
	}
	get ended(): boolean {
		return this.status === "accepted" || this.status === "unresolved";
	}
	get(id: string): ResearchEntry | undefined {
		const index = this.positions.get(id);
		return index === undefined ? undefined : this.entries[index];
	}
	study(launch: Launch): Study | undefined {
		const source = this.get(launch.source);
		if (source?.kind !== "decision" || launch.index === undefined) return;
		let index = launch.index;
		for (const group of source.decision.groups) {
			if (index < group.work.length) return group.work[index];
			index -= group.work.length;
		}
	}
	/** Use the Leader's cutoff, not reports that arrived while it was deciding. */
	#newObservation(id: string, through: number): Observation | undefined {
		const index = this.positions.get(id.trim());
		if (index === undefined || index <= this.cursor || index > through) return;
		if (this.revisionRecord && index <= this.positions.get(this.revisionRecord.id)!) return;
		const e = this.entries[index];
		if (e.kind === "signal") return e;
		if (
			e.kind === "report" &&
			this.launches.get(e.agentId)?.role === "researcher" &&
			e.report.observations.trim() &&
			e.report.evidence.some(nonempty)
		)
			return e;
	}

	advance(d: Decision, through: number): boolean {
		const delta = d.progress;
		if (!delta || delta.kind === "none" || !nonempty(delta.change) || this.#changes.has(delta.change.trim()))
			return false;
		const e = this.#newObservation(delta.source, through);
		if (!e) return false;
		if (delta.kind !== "coverage") return true;
		return (
			e.kind === "report" &&
			e.report.status === "completed" &&
			this.study(this.launches.get(e.agentId)!)?.probe?.stage === "survey"
		);
	}

	/** Evidence is necessary, not sufficient: the reviewer still audits relevance and independence. */
	advancesGoal(d: Decision, through: number): boolean {
		const delta = d.delivery;
		if (
			!delta ||
			delta.kind === "none" ||
			!delta.milestone.trim() ||
			!delta.change.trim() ||
			this.#milestones.has(milestoneKey(delta.milestone)) ||
			this.#outcomes.has(delta.change.trim())
		)
			return false;
		const e = this.#newObservation(delta.source, through);
		if (!e || (e.kind === "report" && e.report.status !== "completed")) return false;
		// Dropping a pilot is knowledge, not a second win against the user's acceptance criteria.
		if (delta.kind === "eliminate") {
			const probe = this.study(this.launches.get(e.agentId)!)?.probe;
			if (probe && probe.stage !== "confirm") return false;
		}
		if (delta.kind === "prototype" || delta.kind === "improve" || delta.kind === "verify") {
			if (e.kind !== "report") return false;
			const receipt = e.report.receipt;
			return !!receipt?.passed && nonempty(receipt.artifact) && nonempty(receipt.check);
		}
		return true;
	}

	/** Only one extra direction check on crossing the threshold, not a review per wake. */
	get deliveryReviewDue(): boolean {
		if (!this.deliveryCheckpoint) return false;
		return (
			!this.lastReview ||
			this.positions.get(this.lastReview.source)! < this.positions.get(this.deliveryCheckpoint.id)!
		);
	}

	get needsTest(): boolean {
		return this.dryRounds >= 3;
	}
	get hypothesisDue(): boolean {
		return this.#roundsSinceHypothesis >= 8;
	}

	// A Leader can notice a lead the author didn't flag. This never grants evidence credit.
	#leadText(id: string, through: number): string | undefined {
		const index = this.positions.get(id);
		if (index === undefined || index > through || this.#resolvedLeads.has(id)) return;
		if (this.revisionRecord && index <= this.positions.get(this.revisionRecord.id)!) return;
		const open = this.leads.get(id);
		if (open) return open.observation;
		const e = this.entries[index];
		if (e.kind === "signal") return e.summary;
		if (e.kind !== "report") return;
		const { report } = e;
		if (this.launches.get(e.agentId)?.role === "research-hypothesizer") {
			if (report.status === "completed" && nonempty(report.summary))
				return `Proposal, not evidence: ${report.summary}`;
		} else if (nonempty(report.observations) && report.evidence.some(nonempty)) return report.observations;
	}

	// The journal retains the submission. Live views and replay expose only applied annotations.
	#applyLeads(entry: Proposal, through: number): Proposal {
		const submitted = entry.decision.leads;
		if (!submitted?.length) return entry;
		const seen = new Set<string>();
		const leads = submitted.filter(lead => {
			const id = lead.source.trim();
			if (seen.has(id) || !nonempty(lead.reason)) return false;
			const observation = this.#leadText(id, through);
			if (!observation) return false;
			seen.add(id);
			if (lead.action === "defer") this.leads.set(id, { observation, revisit: lead.reason });
			else {
				this.leads.delete(id);
				this.#resolvedLeads.add(id);
			}
			return true;
		});
		const skippedLeads = submitted.length - leads.length;
		return skippedLeads ? { ...entry, decision: { ...entry.decision, leads }, skippedLeads } : entry;
	}

	interrupt(reason: string): void {
		this.interrupted.push(...this.active.values());
		this.active.clear();
		this.reason = reason;
		this.status = "paused";
	}
	apply(entry: ResearchEntry): void {
		switch (entry.kind) {
			case "start":
				this.original = this.goal = entry.original;
				break;
			case "handoff":
				this.handoff = entry.text;
				this.handoffRecord = entry;
				this.status = "running";
				break;
			case "hint":
				this.hints.push(entry);
				break;
			case "revise":
				this.revisionRecord = entry;
				this.interrupt("");
				this.goal = entry.text;
				this.status = "running";
				this.claims.clear();
				this.#changes.clear();
				this.dryRounds = 0;
				this.lastAdvance = undefined;
				this.best = undefined;
				this.lastDelivery = undefined;
				this.#milestones.clear();
				this.#outcomes.clear();
				this.knowledgeOnly = 0;
				this.deliveryCheckpoint = undefined;
				this.diverged = false;
				this.objections.length = 0;
				this.contrary.length = 0;
				this.leads.clear();
				this.#resolvedLeads.clear();
				this.#roundsSinceHypothesis = 0;
				this.reviewed = this.resultRounds;
				this.lastDecision = undefined;
				break;
			case "resume":
				this.interrupt("");
				this.status = this.handoff ? "running" : "briefing";
				break;
			case "launch": {
				this.launches.set(entry.agentId, entry);
				this.active.set(entry.agentId, entry);
				if (entry.role === "research-hypothesizer") {
					const source = this.get(entry.source);
					if (this.needsTest || (source?.kind === "decision" && source.decision.action === "stalled"))
						this.diverged = true;
					this.#roundsSinceHypothesis = 0;
				}
				break;
			}
			case "decision": {
				const through = this.positions.get(entry.through)!;
				let report = false;
				let measured = false;
				let evaluated = false;
				for (let i = this.cursor + 1; i <= through; i++) {
					const event = this.entries[i];
					if (event.kind === "report") {
						report = true;
						if (!measured && event.report.status === "completed" && this.#newObservation(event.id, through))
							measured = true;
					}
					if (
						event.kind === "signal" ||
						(event.kind === "failure" && this.launches.get(event.agentId)?.role === "researcher")
					)
						evaluated = true;
				}
				if (report) this.resultRounds++;
				if (measured) this.#roundsSinceHypothesis++;
				entry = this.#applyLeads(entry, through);
				const { delivery } = entry.decision;
				const learned = this.advance(entry.decision, through);
				const delivered = this.advancesGoal(entry.decision, through);
				if (learned) {
					const { kind, source, change } = entry.decision.progress!;
					this.#changes.add(change.trim());
					this.lastAdvance = entry;
					if (kind === "refutation" || kind === "counterexample" || kind === "measurement_limit") {
						this.contrary.push(this.get(source.trim()) as Observation);
					}
				}
				// Older decisions had no delivery assessment. Never backfill a fictional drought on upgrade.
				if (delivery) {
					this.best ??= delivery.best;
					if (delivered) {
						this.best = delivery.best;
						this.#milestones.add(milestoneKey(delivery.milestone));
						this.#outcomes.add(delivery.change.trim());
						this.goalAdvances.add(entry.id);
						this.lastDelivery = entry;
						this.knowledgeOnly = 0;
						this.deliveryCheckpoint = undefined;
					} else if (learned) {
						this.knowledgeOnly++;
						if (this.knowledgeOnly === 3) this.deliveryCheckpoint = entry;
					}
				}
				if (learned || delivered) {
					this.dryRounds = 0;
					this.diverged = false;
				} else if (entry.decision.progress && (report || evaluated || entry.decision.action === "review")) {
					this.dryRounds++;
				}
				this.cursor = through;
				this.#coverage.set(entry.id, this.resultRounds);
				this.round++;
				this.lastDecision = entry;
				this.active.delete(entry.agentId);
				break;
			}
			case "signal":
			case "report":
				if (this.launches.get(entry.agentId)?.role === "researcher") {
					this.observationIndex.set(entry.id, this.observations.length);
					this.observations.push(entry);
					if (entry.kind === "signal") this.signals.push(entry);
					else if (
						entry.report.surprise?.trim() &&
						entry.report.observations.trim() &&
						entry.report.evidence.some(nonempty)
					) {
						this.leads.set(entry.id, { observation: entry.report.surprise.trim() });
					}
				}
				if (entry.kind === "report") this.active.delete(entry.agentId);
				break;
			case "failure":
				this.active.delete(entry.agentId);
				break;
			case "review": {
				this.active.delete(entry.agentId);
				this.lastReview = entry;
				this.reviewed = this.#coverage.get(entry.source)!;
				const source = this.get(entry.source) as Proposal;
				if (entry.mode === "claim") this.claims.add(claimKey(source.decision));
				if (entry.review.verdict !== "accepted" || entry.review.delay?.trim()) this.objections.push(entry);
				break;
			}
			case "pause":
				this.interrupt(entry.reason);
				break;
			case "end":
				this.status = entry.status;
				this.reason = entry.text;
				break;
		}
		this.positions.set(entry.id, this.entries.length);
		this.entries.push(entry);
	}
}

function valid(p: ResearchProject, e: ResearchEntry): boolean {
	if (e.project !== p.id || !safeId(e.id) || p.positions.has(e.id) || p.ended) return false;
	if ("agentId" in e && !nonempty(e.agentId)) return false;
	const launch = "agentId" in e ? p.active.get(e.agentId) : undefined;
	switch (e.kind) {
		case "start":
			return !p.entries.length && nonempty(e.original);
		case "handoff":
			return !p.handoff && nonempty(e.text);
		case "hint":
		case "revise":
			return !!p.handoff && nonempty(e.text);
		case "launch": {
			const source = p.get(e.source);
			if (!source || p.launches.has(e.agentId) || p.status !== "running") return false;
			if (e.index !== undefined) return Number.isInteger(e.index) && e.index >= 0 && p.study(e)?.role === e.role;
			return (
				e.role === "research-leader" ||
				(source.kind === "decision" &&
					(e.role === "research-reviewer" ||
						(e.role === "research-hypothesizer" &&
							(source.decision.action === "stalled" ||
								(source.decision.action === "dispatch" && p.hypothesisDue)))))
			);
		}
		case "decision": {
			const through = p.positions.get(e.through);
			if (
				launch?.role !== "research-leader" ||
				through === undefined ||
				through < p.cursor ||
				!validateJsonSchemaValue(decisionSchema, e.decision).success
			)
				return false;
			return validateDecision(p, e.decision, through) === undefined;
		}
		case "signal":
			return (
				launch?.role === "researcher" &&
				nonempty(e.summary) &&
				Array.isArray(e.evidence) &&
				e.evidence.length > 0 &&
				e.evidence.every(nonempty)
			);
		case "report":
			return (
				(launch?.role === "researcher" || launch?.role === "research-hypothesizer") &&
				validateJsonSchemaValue(reportSchema, e.report).success
			);
		case "failure":
			return !!launch && nonempty(e.reason);
		case "review":
			return (
				launch?.role === "research-reviewer" &&
				launch.source === e.source &&
				(e.mode === "direction" || e.mode === "claim") &&
				validateJsonSchemaValue(reviewSchema, e.review).success
			);
		case "pause":
			return nonempty(e.reason);
		case "resume":
			return true;
		case "end":
			return (
				!p.active.size &&
				nonempty(e.text) &&
				(e.status === "unresolved" ||
					(e.status === "accepted" &&
						p.lastReview?.mode === "claim" &&
						p.lastReview.review.verdict === "accepted" &&
						p.lastReview.source === p.lastDecision?.id &&
						e.text === p.lastDecision.decision.text))
			);
		default:
			return false;
	}
}

export function replayResearch(branch: readonly SessionEntry[]): ResearchProject | undefined {
	let project: ResearchProject | undefined;
	let invalid = false;
	for (const item of branch) {
		if (item.type !== "custom" || item.customType !== "research-event") continue;
		const data = item.data;
		if (isRecord(data) && data.kind === "clear" && project && data.project === project.id) {
			project = undefined;
			invalid = false;
			continue;
		}
		if (isRecord(data) && data.kind === "start" && safeId(data.project)) {
			project = new ResearchProject(data.project);
			invalid = false;
		}
		if (!project || !isRecord(data)) {
			invalid = true;
			continue;
		}
		const entry = { ...data, id: item.id, timestamp: item.timestamp } as ResearchEntry;
		try {
			if (!invalid && valid(project, entry)) project.apply(entry);
			else invalid = true;
		} catch {
			invalid = true;
		}
	}
	if (invalid) throw new Error(invalidRecord);
	if (project && !project.ended && project.status !== "paused")
		project.interrupt("Interrupted; use /autoresearch resume.");
	return project;
}

export function address(e: ResearchEntry): string {
	return `local://research/${e.project}/${e.id}.md`;
}

export function observationAddress(e: Observation): string {
	return `local://research/${e.project}/obs-${e.id}.md`;
}

/** These pages are safe to hand to a blind Hypothesizer. Only link backwards on this branch. */
function observationPage(project: ResearchProject, i: number): string {
	const e = project.observations[i];
	const rows = [`# ${e.id} · ${e.kind === "report" ? e.report.status : "signal"}`];
	if (i) {
		rows.push("Earlier observations (follow the oldest for the next page):");
		for (let j = i - 1; j >= Math.max(0, i - 12); j--) {
			const older = project.observations[j];
			const text = older.kind === "signal" ? older.summary : older.report.observations;
			rows.push(`- ${observationAddress(older)} · ${truncateLineBytes(text, 120).text.replace(/\s+/g, " ")}`);
		}
	}
	const material = e.kind === "signal" ? e : e.report;
	rows.push(
		"",
		"## Observation",
		e.kind === "signal" ? e.summary : e.report.observations,
		"",
		"## Evidence",
		...material.evidence,
	);
	return rows.join("\n");
}

/** Reconstruct a review's exact window from its launch, including on replay. A report
 * arriving during a prior decision or review belongs to the next window. */
export function reviewWindow(p: ResearchProject, launch: Launch) {
	const source = p.get(launch.source) as Proposal;
	const end = p.positions.get(source.through)!;
	for (let i = p.positions.get(launch.id)! - 1; i >= 0; i--) {
		const e = p.entries[i];
		if (e.kind !== "review") continue;
		const previous = p.get(e.source) as Proposal;
		return { source, start: p.positions.get(previous.through)! + 1, end, previous: p.launches.get(e.agentId) };
	}
	return { source, start: 0, end, previous: undefined };
}

/** A small linked catalogue, not another copy of every report. No Leader reasoning. */
function reviewIndex(p: ResearchProject, launch: Launch): string {
	const { source, start, end, previous } = reviewWindow(p, launch);
	const rows = [`Evidence through ${source.through}; decision ${source.id}: ${source.decision.action}`];
	for (const lead of source.decision.leads ?? [])
		rows.push(`Lead ${lead.action}: ${address(p.get(lead.source.trim())!)}`);
	if (previous) rows.push(`Earlier evidence index: ${address(previous)}`);
	if (source.decision.action === "finish") {
		rows.push("## Cited records");
		for (const id of new Set(source.decision.evidence)) rows.push(address(p.get(id.trim())!));
	}
	rows.push("## Records in this window");
	for (let i = start; i <= end; i++) {
		const e = p.entries[i];
		switch (e.kind) {
			case "decision":
				rows.push(`${e.id} decision: ${e.decision.action}`);
				for (const lead of e.decision.leads ?? [])
					rows.push(`Lead ${lead.action}: ${address(p.get(lead.source.trim())!)}`);
				if (e.decision.delivery && p.goalAdvances.has(e.id)) {
					const d = e.decision.delivery;
					rows.push(
						`Reported milestone to audit: ${d.kind} · ${d.milestone} · ${address(p.get(d.source.trim())!)}`,
					);
				}
				break;
			case "launch":
				if (e.role === "researcher" || e.role === "research-hypothesizer") {
					const study = p.study(e);
					rows.push(
						`${e.id} ${e.role} history://${e.agentId} ${study ? JSON.stringify(study.probe ?? study.build ?? study.intent) : ""}`,
					);
				}
				break;
			case "start":
			case "handoff":
			case "revise":
			case "hint":
			case "report":
			case "review":
			case "signal":
			case "failure":
				rows.push(`${e.kind} ${address(e)}${"agentId" in e ? ` history://${e.agentId}` : ""}`);
		}
	}
	return rows.join("\n");
}

function markdown(e: ResearchEntry, project: ResearchProject): string | undefined {
	switch (e.kind) {
		case "launch":
			return e.role === "research-reviewer" ? reviewIndex(project, e) : undefined;
		case "signal":
			return [e.summary, "## Evidence", ...e.evidence].join("\n");
		case "failure":
			return e.reason;
		case "start":
			return e.original;
		case "handoff":
		case "revise":
		case "hint":
		case "end":
			return e.text;
		case "decision":
			return `${e.decision.state}\n\n${e.decision.leads?.length ? `Leads: ${JSON.stringify(e.decision.leads)}\n\n` : ""}${e.decision.progress ? `Progress: ${JSON.stringify(e.decision.progress)}\n\n` : ""}${e.decision.delivery ? `Delivery (${project.goalAdvances.has(e.id) ? "supported change" : "no credited change"}): ${JSON.stringify(e.decision.delivery)}\n\n` : ""}## ${e.decision.action}\n${e.decision.text}\n\nEvidence: ${e.decision.evidence.join(", ")}\n\n${e.decision.groups.flatMap(g => g.work.map(w => `- ${w.role} (${g.wake ?? "any"}): ${w.intent}${w.build ? ` · build: ${JSON.stringify(w.build)}` : ""}${w.probe ? ` · ${JSON.stringify(w.probe)}` : ""}; writes: ${w.writes.join(", ")}; parents: ${w.parents.join(", ")}`)).join("\n")}`;
		case "report":
			return `${e.report.summary}${e.report.surprise ? `\n\n## Unexpected observation\n${e.report.surprise}` : ""}${e.report.receipt ? `\n\n## Acceptance receipt\n${JSON.stringify(e.report.receipt)}` : ""}${e.report.probe ? `\n\nProposed probe: ${JSON.stringify(e.report.probe)}` : ""}\n\n## Observations (${e.report.status})\n${e.report.observations}\n\n## Interpretation\n${e.report.interpretation}\n\n## Evidence\n${e.report.evidence.join("\n")}`;
		case "review":
			return `${e.mode}: ${e.review.verdict}\n\n${e.review.reason}${e.review.delay ? `\n\nDelay: ${e.review.delay}` : ""}\n\n## Evidence\n${e.review.evidence.join("\n")}\n\n## Required\n${e.review.required}`;
	}
}

/** Capture the path before any await: an old write must never follow a session switch. */
export function projectionWriter(session: ToolSession, project: ResearchProject) {
	const dir = path.join(resolveLocalRoot(sessionLocalProtocolOptions(session)), "research", project.id);
	let ready = false;
	return async (e: ResearchEntry, repair = false, appendix?: string) => {
		if (e.kind === "launch" && e.role !== "research-reviewer" && !appendix) return;
		if (!ready) {
			await fs.mkdir(dir, { recursive: true });
			ready = true;
		}
		const index = project.observationIndex.get(e.id);
		if (index !== undefined) {
			const raw = path.join(dir, `obs-${e.id}.md`);
			if (!repair || !(await Bun.file(raw).exists())) await writeArtifact(raw, observationPage(project, index));
		}
		const target = path.join(dir, `${e.id}.md`);
		if (repair && (await Bun.file(target).exists())) return;
		const body = appendix ?? markdown(e, project);
		if (body === undefined) return;
		await writeArtifact(
			target,
			`# ${e.kind} · ${e.id} · ${e.timestamp}\n\n${body}\n${"agentId" in e && e.kind !== "launch" ? `\nhistory://${e.agentId}\n` : ""}`,
		);
	};
}

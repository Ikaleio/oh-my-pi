import { truncateLineBytes } from "../tools/streaming-output";
import {
	address,
	observationAddress,
	type Launch,
	type Observation,
	type ResearchEntry,
	type ResearchProject,
} from "./journal";
import type { Study } from "./roles";

/** Section budgets keep a noisy peer, a long correction or a flood of signals from
 * displacing the objective, dependencies or the only contrary observation. */
class Section {
	readonly rows: string[] = [];
	readonly overflow: string[] = [];
	constructor(private remaining: number) {}

	add(row: string, fallback?: string): boolean {
		const bytes = Buffer.byteLength(row) + 1;
		if (bytes <= this.remaining) {
			this.remaining -= bytes;
			this.rows.push(row);
			return true;
		}
		if (fallback) this.overflow.push(fallback);
		return false;
	}

	/** A critical value is complete or explicitly deferred, never an apparent partial permission. */
	exact(row: string, reference = row): void {
		this.add(row, reference);
	}
}

function excerpt(value: string, limit: number): string {
	return truncateLineBytes(value, limit).text.replace(/\s+/g, " ").trim();
}

function instructions(p: ResearchProject, independent: boolean): Section {
	const s = new Section(independent ? 4600 : 6000);
	const original = p.entries[0];
	s.exact(`Original question (${original.id}): ${p.original}`, `Original question: ${address(original)}`);
	if (p.revisionRecord)
		s.exact(
			`Current objective (${p.revisionRecord.id}): ${p.goal}`,
			`Current objective: ${address(p.revisionRecord)}`,
		);
	// Prefer complete, newest guidance. Once one item overflows, don't skip it to show older permissions.
	let full = false;
	for (let i = p.hints.length - 1; i >= 0; i--) {
		const e = p.hints[i];
		if (e.kind !== "hint") continue;
		if (full || !s.add(`${e.id} hint (newest first): ${e.text}`)) {
			full = true;
			s.overflow.push(`Earlier guidance: ${address(e)}`);
		}
	}
	if (!independent && p.handoffRecord) {
		const ref = address(p.handoffRecord);
		if (!s.add(`${p.handoffRecord.id} Main handoff (not verbatim): ${p.handoff} ${ref}`)) {
			s.exact(`Read Main handoff for constraints: ${ref}`);
		}
	}
	return s;
}

function roster(p: ResearchProject, budget: number): Section {
	const s = new Section(budget);
	const studies: { launch: Launch; study: Study }[] = [];
	for (const launch of p.active.values()) {
		const study = p.study(launch);
		if (!study) {
			if (launch.role !== "research-leader") s.exact(`${launch.agentId}: ${launch.role}`);
			continue;
		}
		studies.push({ launch, study });
		s.exact(
			`${launch.agentId} ${study.build ? "build" : (study.probe?.stage ?? study.role)} writes: ${JSON.stringify(study.writes)} · ${address(p.get(launch.source)!)} #${launch.index}`,
		);
	}
	for (const { launch, study } of studies) {
		if (!s.add(`${launch.agentId}: ${excerpt(study.intent, 240)}`)) break;
	}
	return s;
}

function changeRow(e: ResearchEntry): string | undefined {
	switch (e.kind) {
		case "report":
			return `${e.id} ${e.agentId} ${e.report.status}${e.report.receipt ? ` · check ${e.report.receipt.passed ? "passed" : "failed"}: ${excerpt(e.report.receipt.artifact, 120)}` : ""}: ${excerpt(e.report.summary, 510)} ${address(e)} history://${e.agentId}`;
		case "signal":
			return `${e.id} signal ${e.agentId}: ${excerpt(e.summary, 400)} ${address(e)}`;
		case "failure":
			return `${e.id} ${e.agentId} failed: ${excerpt(e.reason, 460)} ${address(e)}`;
		case "review":
			return `${e.id} ${e.mode}: ${e.review.verdict} ${address(e)}`;
		case "decision":
			return e.decision.action === "finish" ? `Pending proposal: ${address(e)}` : undefined;
	}
}

function decisions(p: ResearchProject, correction?: string): Section[] {
	const delivery = new Section(1050);
	const previous = p.lastDecision?.decision.delivery;
	if (p.deliveryCheckpoint) {
		delivery.exact(
			`Goal check: ${p.knowledgeOnly} findings without a supported delivery change. Compare expected information gain and cost with delivering now.`,
		);
	}
	if (previous) {
		delivery.exact(`Best or baseline (not approval): ${excerpt(p.best!, 205)} · Gap: ${excerpt(previous.gap, 195)}`);
		if (previous.kind !== "none" && !p.goalAdvances.has(p.lastDecision!.id)) {
			delivery.exact("Previous impact not credited: check fresh evidence, receipt and milestone identity.");
		}
		delivery.exact(
			previous.next === "survey"
				? `Previous survey value: ${excerpt(previous.value, 230)}`
				: `Previous ${previous.next} choice: pass → ${excerpt(previous.onPass, 115)}; fail → ${excerpt(previous.onFail, 115)}`,
		);
	}
	const last = p.lastDelivery?.decision.delivery;
	if (last) delivery.exact(`Last goal change: ${excerpt(last.change, 170)} · ${address(p.get(last.source.trim())!)}`);
	const workspace = new Section(2250);
	workspace.exact(`Consecutive rounds without a supported knowledge change: ${p.dryRounds}.`);
	if (p.needsTest) workspace.exact("Progress check: survey, test, build, change route or state the blocker.");
	if (correction) workspace.exact(correction);
	if (p.lastDecision) {
		const ref = address(p.lastDecision);
		if (p.lastDecision.skippedLeads)
			workspace.exact(`Skipped lead annotations: ${p.lastDecision.skippedLeads}. Decision applied.`);
		workspace.exact(`Previous workspace ${ref}:\n${p.lastDecision.decision.state}`, `Previous workspace: ${ref}`);
	}
	const progress = p.lastAdvance?.decision.progress;
	if (progress) workspace.exact(`Last supported change (${progress.source}): ${excerpt(progress.change, 300)}`);

	const contrary = p.contrary.at(-1);
	if (contrary) workspace.exact(`Last contrary evidence: ${observationAddress(contrary)}`);

	const leads = new Section(p.leads.size ? 750 : 0);
	for (const [id, lead] of p.leads) {
		const ref = address(p.get(id)!);
		const status = lead.revisit ? `revisit: ${excerpt(lead.revisit, 120)}` : "unassessed";
		leads.exact(`Lead ${id} (${status}): ${excerpt(lead.observation, 200)} ${ref}`, `Lead ${id} (${status}): ${ref}`);
	}
	const changes = new Section(p.leads.size ? 2450 : 3200);
	for (let i = p.entries.length - 1; i > p.cursor; i--) {
		const e = p.entries[i];
		if (e.kind === "resume") {
			changes.exact(`Interrupted, not evidence: ${p.interrupted.map(w => w.agentId).join(", ") || "none"}`);
			continue;
		}
		const row = changeRow(e);
		if (!row) continue;
		changes.exact(row, `${e.kind} ${address(e)}`);
		if (e.kind === "failure" && p.launches.get(e.agentId)?.role === "research-leader") {
			changes.exact("The failed proposal was not applied. Correct it without cancelling useful work.");
		}
		if (e.kind === "report" && e.report.probe)
			changes.add(
				`Proposed ${e.report.probe.stage}, not a result: ${excerpt(e.report.probe.test, 280)} ${address(e)}`,
			);
	}
	const objections = new Section(1700);
	for (let i = p.objections.length - 1; i >= 0; i--) {
		const e = p.objections[i];
		const { reason, delay, required } = e.review;
		const label = `Objection ${e.id} ${address(e)}`;
		const row = `${label}: ${excerpt(reason, 360)}${delay ? `; deferred: ${excerpt(delay, 200)}` : ""}; required: ${excerpt(required, 240)}`;
		if (!objections.add(row)) objections.exact(label);
	}
	return [delivery, leads, changes, workspace, objections, roster(p, 1900)];
}

function observationRow(e: Observation): string {
	const text = e.kind === "signal" ? e.summary : e.report.observations;
	const status = e.kind === "signal" ? "signal" : e.report.status;
	return `${e.id} ${status}: ${excerpt(text, 550)} ${observationAddress(e)}`;
}

function studyContext(p: ResearchProject, study: Study): Section[] {
	const independent = study.role === "research-hypothesizer";
	const parents = new Section(independent ? 1900 : 2600);
	const seen = new Set<string>();
	for (const id of study.parents) {
		const e = p.get(id.trim())!;
		if (seen.has(e.id)) continue;
		seen.add(e.id);
		if (independent) {
			// Only expose primary observations, never the other agent's proposed mechanism.
			if (e.kind === "report" && p.launches.get(e.agentId)?.role === "researcher") {
				parents.exact(observationRow(e), observationAddress(e));
			}
		} else {
			const ref = `Parent ${e.id}: ${address(e)}`;
			if (e.kind !== "report" || !parents.add(`${ref} ${excerpt(e.report.summary, 340)} history://${e.agentId}`))
				parents.exact(ref);
		}
	}
	const facts = new Section(independent ? 5150 : 1600);
	const latest = p.observations.at(-1);
	if (latest) facts.exact(`Raw evidence trail (newest first): ${observationAddress(latest)}`);
	// Reserve an independent slice for disconfirming results, even if many signals arrived since.
	const contrary = p.contrary;
	for (let i = contrary.length - 1; i >= Math.max(0, contrary.length - (independent ? 3 : 1)); i--) {
		const e = contrary[i];
		if (!seen.has(e.id) && facts.add(observationRow(e))) seen.add(e.id);
	}
	const recent = independent ? p.observations : p.signals;
	for (let i = recent.length - 1; i >= 0; i--) {
		const e = recent[i];
		if (seen.has(e.id)) continue;
		if (!facts.add(observationRow(e))) break;
	}
	return independent ? [parents, facts] : [parents, roster(p, 1450), facts];
}

/** The live assignment, probe and exclusive write scope are separate from the history budget. */
export function taskBrief(p: ResearchProject, launch: Launch, study?: Study, correction?: string) {
	const sections = [
		instructions(p, study?.role === "research-hypothesizer"),
		...(study ? studyContext(p, study) : decisions(p, correction)),
	];
	const rows = sections.flatMap(s => s.rows);
	const overflow = sections.flatMap(s => s.overflow);
	if (overflow.length)
		rows.unshift(
			`REQUIRED before acting or deciding: read ${address(launch)} for ${overflow.length} omitted constraints, dependencies or records. Missing text grants no permission.`,
		);
	return { text: rows.join("\n"), appendix: overflow.length ? overflow.join("\n") : undefined };
}

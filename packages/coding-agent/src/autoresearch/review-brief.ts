import { truncateLineBytes } from "../tools/streaming-output";
import {
	address,
	type Launch,
	type ResearchEntry,
	type ResearchProject,
	type ReviewMode,
	reviewWindow,
} from "./journal";

// Bound the history, not the claim being adjudicated. Limits here are UTF-8 bytes, not tokens.
const HISTORY_BYTES = 12 * 1024;

function preview(text: string, bytes: number): string {
	return truncateLineBytes(text, bytes).text.replace(/\s+/g, " ").trim();
}

function evidenceRow(p: ResearchProject, e: ResearchEntry): string {
	const ref = `${e.id} ${address(e)}`;
	switch (e.kind) {
		case "report": {
			const launch = p.launches.get(e.agentId)!;
			const study = p.study(launch);
			const stage = study?.probe?.stage ?? (study?.build ? "build" : launch.role);
			const locator = e.report.evidence[0];
			const lead = e.report.surprise ? ` · unexpected: ${preview(e.report.surprise, 175)}` : "";
			return `${ref} history://${e.agentId} ${stage} ${e.report.status}${e.report.receipt ? ` check=${e.report.receipt.passed} ${preview(e.report.receipt.artifact, 120)}` : ""}: ${preview(e.report.summary, 370)}${lead}${locator ? ` · ${preview(locator, 125)}` : ""}`;
		}
		case "signal":
			return `${ref} history://${e.agentId} signal: ${preview(e.summary, 300)} · ${preview(e.evidence[0], 125)}`;
		case "failure":
			return `${ref} failure, not a finding (${e.agentId}): ${preview(e.reason, 140)}`;
		default:
			return `${e.kind} ${ref}`;
	}
}

/** Fresh, independent review. Older evidence remains reachable without replaying the whole project. */
export function reviewBrief(p: ResearchProject, launch: Launch, mode: ReviewMode): string {
	const { start, end, source } = reviewWindow(p, launch);
	const rows: string[] = [];
	let remaining = HISTORY_BYTES;
	function add(row: string, reserve = 0): boolean {
		const size = Buffer.byteLength(row) + 1;
		if (size + reserve > remaining) return false;
		remaining -= size;
		rows.push(row);
		return true;
	}
	add(`Review ${mode} · ${source.id} · through ${source.through} · ${p.dryRounds} rounds without supported progress.`);
	add(`Window index (including omitted items, with links to earlier windows): ${address(launch)}`);
	add(`Original question ${address(p.entries[0])}: ${truncateLineBytes(p.original, 1500).text}`);
	const delivery = source.decision.delivery;
	if (delivery) {
		// Expose the decision fork for auditing, never the Leader's workspace or defense.
		if (p.deliveryCheckpoint)
			add(
				`Goal check: ${p.knowledgeOnly} knowledge advances without delivery. Independently assess the value of further work.`,
			);
		add(
			`Reported baseline (unverified): ${preview(p.best ?? delivery.best, 230)}. Remaining gap: ${preview(delivery.gap, 215)}`,
		);
		add(
			delivery.next === "survey"
				? `Proposed survey value: ${preview(delivery.value, 310)}`
				: `Proposed ${delivery.next} decision: pass → ${preview(delivery.onPass, 155)}; fail → ${preview(delivery.onFail, 155)}`,
		);
		const last = p.lastDelivery?.decision.delivery;
		if (last)
			add(
				`Last claimed milestone to audit: ${preview(last.milestone, 115)} · ${address(p.get(last.source.trim())!)}`,
			);
	}
	if (p.revisionRecord) add(`Current revision ${address(p.revisionRecord)}: ${truncateLineBytes(p.goal, 1500).text}`);
	if (p.handoffRecord)
		add(`Initial constraints and source locations (Main handoff, not proof): ${address(p.handoffRecord)}`);
	for (const e of p.hints.slice(-3)) {
		if (e.kind === "hint") add(`Guidance ${address(e)}: ${preview(e.text, 360)}`);
	}
	if (p.objections.length) {
		add(`Prior objections to check after independent assessment (${p.objections.length}, latest first):`);
		for (const e of p.objections.slice(-3).reverse()) add(address(e));
	}

	// Show dispositions, not the Leader's defense. Earlier windows may contain the observation.
	for (const lead of source.decision.leads ?? []) {
		if (!add(`Lead ${lead.action}: ${address(p.get(lead.source.trim())!)}`, 4800)) break;
	}
	for (const [id, lead] of p.leads) {
		if (
			!add(
				`Lead ${lead.revisit ? "deferred" : "open"}: ${address(p.get(id)!)} ${preview(lead.observation, 145)}`,
				4800,
			)
		)
			break;
	}
	const cited = new Set<string>();
	if (mode === "claim") {
		add(`Cited records (${source.decision.evidence.length}; complete list in window index):`);
		for (const raw of source.decision.evidence) {
			const id = raw.trim();
			if (cited.has(id)) continue;
			if (!add(evidenceRow(p, p.get(id)!), 3400)) break;
			cited.add(id);
		}
	}

	// Keep room for new observations even when there are many queued studies or old citations.
	for (const task of p.active.values()) {
		const study = p.study(task);
		if (!study) continue;
		const probe = study.probe;
		if (
			!add(
				`In flight ${task.agentId} (${probe?.stage ?? (study.build ? "build" : study.role)}): ${preview(probe?.stage === "survey" ? probe.coverage : (study.build?.acceptance ?? probe?.test ?? study.intent), 240)}`,
				2800,
			)
		)
			break;
	}
	let omitted = 0;
	const actions: string[] = [];
	for (let i = end; i >= start; i--) {
		const e = p.entries[i];
		if (e.kind === "decision" && actions.length < 6) actions.push(e.decision.action);
		if (e.kind !== "report" && e.kind !== "signal" && e.kind !== "failure") continue;
		if (cited.has(e.id)) continue;
		if (remaining < 400 || !add(evidenceRow(p, e), 320)) omitted++;
	}
	add(
		`Recent actions (newest first): ${source.decision.action}${actions.length ? `, ${actions.join(", ")}` : ""}. Additional evidence rows in index: ${omitted}.`,
	);
	if (mode === "claim") rows.push(`Exact claim under review (${source.id}):\n${source.decision.text}`);
	return rows.join("\n");
}

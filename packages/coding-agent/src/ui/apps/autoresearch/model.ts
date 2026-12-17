import type { TspSpan } from "@oh-my-pi/pi-wire";
import { address, type Proposal, type ResearchProject } from "../../../autoresearch/journal";
import { sanitizeDisplayLine } from "../../../extensibility/inventory/display-text";

/** Live getters onto the root's current branch. Expansion belongs to the UI, not the journal. */
export interface AutoresearchDashboardRuntime {
	readonly project?: ResearchProject;
	readonly error?: string;
	dashboardExpanded: boolean;
}

export function shouldShowDashboard(runtime: AutoresearchDashboardRuntime): boolean {
	return !!runtime.project || !!runtime.error;
}

export function dashboardTitle(runtime: AutoresearchDashboardRuntime): TspSpan[] {
	const title = sanitizeDisplayLine(runtime.project?.goal ?? "");
	return title ? [{ t: title }, { s: "muted", t: " · Autoresearch" }] : [{ t: "Autoresearch" }];
}

function field(label: string, value: string, tone = "muted"): TspSpan[] {
	return [{ s: tone, t: `${label}: ` }, { t: sanitizeDisplayLine(value) }];
}

function summary(project: ResearchProject): TspSpan[] {
	let round = project.round;
	let reviewing = false;
	for (const { role } of project.active.values()) {
		if (role === "research-leader") round++;
		if (role === "research-reviewer") reviewing = true;
	}
	const status = reviewing ? "reviewing" : project.status;
	const tone = status === "accepted" ? "success" : status === "running" ? "accent" : "warning";
	const line: TspSpan[] = [
		{ s: "accent", t: "autoresearch " },
		{ s: tone, t: status },
	];
	const last = project.lastReview;
	if (last) {
		const verdict = last.review.verdict;
		line.push({ s: verdict === "accepted" ? "muted" : "warning", t: ` · ${verdict} (${last.mode})` });
	}
	if (project.deliveryCheckpoint && !project.ended) line.push({ s: "warning", t: " · goal check" });
	if (project.needsTest && !project.ended) line.push({ s: "warning", t: " · test or pivot" });
	line.push({ s: "muted", t: ` · Leader #${round} · ${project.active.size} in flight` });
	return line;
}

/** Launch indices are flat within each decision, including its already settled groups. */
function activeRows(project: ResearchProject, rows: TspSpan[][]): void {
	if (!project.active.size) return;
	const batches = new Map<string, Map<number, string>>();
	for (const { agentId, role, source, index } of project.active.values()) {
		if (index !== undefined) {
			let members = batches.get(source);
			if (!members) {
				members = new Map();
				batches.set(source, members);
			}
			members.set(index, agentId);
			continue;
		}
		const intent =
			role === "research-leader"
				? "Decide next action"
				: role === "research-reviewer"
					? `Review ${source}`
					: `Independent hypotheses · ${project.goal}`;
		rows.push(field(sanitizeDisplayLine(agentId), intent, "accent"));
	}
	for (const [source, members] of batches) {
		const { decision } = project.get(source) as Proposal;
		let index = 0;
		for (const [number, group] of decision.groups.entries()) {
			let first = true;
			for (const study of group.work) {
				const agentId = members.get(index++);
				if (!agentId) continue;
				if (first) {
					rows.push(field(`Wait ${group.wake ?? "any"}`, `group ${number + 1} · ${source}`, "accent"));
					first = false;
				}
				rows.push(field(sanitizeDisplayLine(agentId), study.intent, "accent"));
				if (study.build) rows.push(field("Build", study.build.target), field("Check", study.build.acceptance));
				if (study.probe) rows.push(field(study.probe.stage, study.probe.test));
				if (study.probe?.stage === "survey") rows.push(field("Coverage", study.probe.coverage));
				if (study.writes.length) rows.push(field("  Writes", study.writes.join(", ")));
			}
		}
	}
}

function evidenceRows(rows: TspSpan[][], evidence: readonly string[]): void {
	if (!evidence.length) rows.push(field("Evidence", "none", "warning"));
	for (const citation of evidence) rows.push(field("Evidence", citation));
}

/** Only events with an actual Markdown projection get a local address. */
function journalRows(project: ResearchProject, rows: TspSpan[][]): void {
	let round = project.round;
	const interrupted = project.interrupted.length ? new Set(project.interrupted) : undefined;
	for (let i = project.entries.length - 1; i >= 0; i--) {
		const entry = project.entries[i];
		switch (entry.kind) {
			case "decision": {
				const decision = entry.decision;
				rows.push(field(`Leader #${round--}`, `${decision.action} · ${entry.id}`, "accent"));
				rows.push(field(decision.action === "finish" ? "Proposed claim" : "Decision", decision.text));
				rows.push(field("State", decision.state));
				if (decision.progress?.change) rows.push(field("Reported change", decision.progress.change));
				for (const lead of decision.leads ?? [])
					rows.push(field(`Lead ${lead.action} (${lead.source})`, lead.reason));
				const d = decision.delivery;
				if (d) {
					rows.push(field("Best reported", d.best), field("Gap", d.gap));
					if (d.kind !== "none") {
						const credited = project.goalAdvances.has(entry.id);
						rows.push(
							field(
								credited ? "Goal change" : "Uncredited",
								`${d.milestone}: ${d.change} · ${d.source}`,
								credited ? "accent" : "warning",
							),
						);
					}
					rows.push(
						field(`Next (${d.next})`, d.next === "survey" ? d.value : `pass: ${d.onPass} · fail: ${d.onFail}`),
					);
				}
				if (decision.evidence.length) evidenceRows(rows, decision.evidence);
				break;
			}
			case "report": {
				const report = entry.report;
				rows.push(
					field(`Report (${report.status})`, report.summary, report.status === "blocked" ? "warning" : "accent"),
				);
				rows.push(field("Observed", report.observations), field("Interpretation", report.interpretation));
				if (report.surprise) rows.push(field("Unexpected", report.surprise, "accent"));
				if (report.receipt)
					rows.push(
						field(
							report.receipt.passed ? "Check passed" : "Check failed",
							`${report.receipt.artifact}: ${report.receipt.check}`,
						),
					);
				evidenceRows(rows, report.evidence);
				break;
			}
			case "review": {
				const review = entry.review;
				rows.push(
					field(
						`${review.verdict} (${entry.mode})`,
						`decision ${entry.source}`,
						review.verdict === "accepted" ? "success" : "warning",
					),
				);
				rows.push(field("Reason", review.reason));
				if (review.delay) rows.push(field("Deferred test", review.delay, "warning"));
				if (review.required) rows.push(field("Required", review.required, "warning"));
				evidenceRows(rows, review.evidence);
				break;
			}
			case "signal":
				rows.push(field("Signal", entry.summary, "warning"));
				evidenceRows(rows, entry.evidence);
				break;
			case "failure":
				rows.push(field("Failure", entry.reason, "error"));
				break;
			case "launch":
				if (interrupted?.has(entry)) rows.push(field("Interrupted", `${entry.role} · ${entry.agentId}`, "warning"));
				continue;
			case "start":
				rows.push(field("Original question", entry.original, "accent"));
				break;
			case "handoff":
			case "revise":
			case "hint":
				rows.push(
					field(
						entry.kind === "handoff" ? "Handoff" : entry.kind === "revise" ? "Revised goal" : "Hint",
						entry.text,
					),
				);
				break;
			case "pause":
				rows.push(field("Paused", entry.reason, "warning"));
				continue;
			case "resume":
				rows.push([{ s: "accent", t: "Resumed" }]);
				continue;
			case "end":
				rows.push(field(entry.status, entry.text, entry.status === "accepted" ? "success" : "warning"));
				break;
			case "clear":
				continue;
		}
		if ("agentId" in entry) rows.push([{ s: "dim", t: `history://${sanitizeDisplayLine(entry.agentId)}` }]);
		if (entry.kind !== "signal" && entry.kind !== "failure") rows.push([{ s: "dim", t: address(entry) }]);
	}
}

/** One span row per scroll step, shared by the native tree and terminal painter. */
export function dashboardRows(
	runtime: AutoresearchDashboardRuntime,
	face: "collapsed" | "expanded" | "sheet",
): TspSpan[][] {
	const { project, error } = runtime;
	const rows: TspSpan[][] = [];
	if (error) rows.push([{ s: "error", t: sanitizeDisplayLine(error) }]);
	if (!project || (error && face === "collapsed")) return rows;
	const line = summary(project);
	rows.push(line);
	if (face === "collapsed") {
		line.push({ t: ` · ${sanitizeDisplayLine(project.goal)}` });
		return rows;
	}
	rows.push(field("Goal", project.goal, "accent"));
	if (project.lastDecision?.decision.delivery) {
		if (project.deliveryCheckpoint && !project.ended)
			rows.push(field("Goal check", `${project.knowledgeOnly} findings without a goal change`, "warning"));
		rows.push(
			field("Best / baseline", project.best!),
			field("Remaining gap", project.lastDecision.decision.delivery.gap),
		);
		const last = project.lastDelivery?.decision.delivery;
		if (last) rows.push(field("Last goal change", `${last.change} · ${last.source}`));
	}
	if (project.reason && (face === "expanded" || (project.latest.kind !== "pause" && !project.ended))) {
		rows.push(field(project.ended ? "Outcome" : "Paused", project.reason, project.ended ? "accent" : "warning"));
	}
	const objection = project.objections.at(-1)?.review;
	if (objection) {
		rows.push(field("Last objection", objection.reason, "warning"));
		if (objection.required) rows.push(field("Required", objection.required, "warning"));
	}
	if (project.interrupted.length) {
		rows.push(field("Interrupted", project.interrupted.map(w => w.agentId).join(", "), "warning"));
	}
	activeRows(project, rows);
	if (face === "sheet") journalRows(project, rows);
	return rows;
}

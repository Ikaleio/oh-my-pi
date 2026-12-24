import { expect, test } from "bun:test";
import { createRoot, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { type ResearchEvent, ResearchProject } from "../../../../src/autoresearch/journal";
import {
	AutoresearchSheet,
	type AutoresearchDashboardRuntime,
	AutoresearchWidget,
} from "../../../../src/ui/apps/autoresearch";
import { paintAppRows } from "../harness";

const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));

function research() {
	const project = new ResearchProject("lines");
	const runtime: AutoresearchDashboardRuntime = { project, dashboardExpanded: false };
	function record(id: string, event: ResearchEvent) {
		project.apply({ ...event, id, timestamp: "2026-01-01T00:00:00Z", project: project.id });
	}
	record("question", { kind: "start", original: "Remove stripes\nwithout blurring 细线" });
	function dispatch() {
		record("brief", { kind: "handoff", text: "Preserve fine lines" });
		record("plan", { kind: "launch", agentId: "planner", role: "research-leader", source: "brief" });
		record("batch", {
			kind: "decision",
			agentId: "planner",
			through: "brief",
			decision: {
				action: "dispatch",
				state: "Check artifacts",
				text: "Compare two splits",
				evidence: [],
				cancel: [],
				groups: [
					{
						wake: "all",
						work: [
							{ role: "researcher", intent: "Measure residuals", writes: ["results/a"], parents: [] },
							{ role: "researcher", intent: "Inspect holdout", writes: ["results/b"], parents: [] },
						],
					},
					{ work: [{ role: "research-hypothesizer", intent: "Find a counterexample", writes: [], parents: [] }] },
				],
			},
		});
		record("a", { kind: "launch", agentId: "alpha", role: "researcher", source: "batch", index: 0 });
		record("b", { kind: "launch", agentId: "beta", role: "researcher", source: "batch", index: 1 });
		record("c", { kind: "launch", agentId: "gamma", role: "research-hypothesizer", source: "batch", index: 2 });
		record("result", {
			kind: "report",
			agentId: "alpha",
			report: {
				status: "completed",
				summary: "Residual increased",
				observations: "0.397 → 0.401",
				interpretation: "No reduction",
				evidence: ["results/a/table.tsv:7", "fig. 2"],
			},
		});
	}
	function review() {
		record("missing", { kind: "failure", agentId: "beta", reason: "Missing holdout data" });
		record("idea", {
			kind: "report",
			agentId: "gamma",
			report: {
				status: "blocked",
				summary: "No independent split",
				observations: "",
				interpretation: "",
				evidence: [],
			},
		});
		record("assess", { kind: "launch", agentId: "second", role: "research-leader", source: "idea" });
		record("proposal", {
			kind: "decision",
			agentId: "second",
			through: "idea",
			decision: {
				action: "finish",
				state: "Baseline",
				text: "Generalizes",
				groups: [],
				cancel: [],
				evidence: ["result"],
			},
		});
		record("check", { kind: "launch", agentId: "critic", role: "research-reviewer", source: "proposal" });
	}
	function object() {
		record("verdict", {
			kind: "review",
			agentId: "critic",
			mode: "claim",
			source: "proposal",
			review: {
				verdict: "insufficient",
				reason: "Training leakage",
				required: "Fresh holdout",
				evidence: ["fig. 2"],
			},
		});
	}
	return { runtime, record, dispatch, review, object };
}

test("the widget distinguishes pending groups, review, objections and unresolved work", () => {
	const { runtime, dispatch, review, object, record } = research();
	const widget = (width = 120) => paintAppRows(() => AutoresearchWidget({ runtime }), env, width);
	expect(widget()[0]).toContain("briefing");
	dispatch();
	const collapsed = widget();
	expect(collapsed).toHaveLength(1);
	expect(collapsed[0]).toContain("Remove stripes without blurring 细线");
	expect(collapsed[0]).toContain("Leader #1");
	expect(collapsed[0]).toContain("2 in flight");
	runtime.dashboardExpanded = true;
	const work = widget().join("\n");
	expect(work).toContain("Wait all: group 1");
	expect(work).toContain("beta: Inspect holdout");
	expect(work).toContain("results/b");
	expect(work).not.toContain("results/a");
	expect(work).toContain("Wait any: group 2");
	expect(work).toContain("gamma: Find a counterexample");
	review();
	expect(widget()[0]).toContain("reviewing");
	object();
	expect(widget()[0]).toContain("insufficient (claim)");
	record("end", { kind: "end", status: "unresolved", text: "Could not verify generalization" });
	const narrow = widget(40);
	expect(narrow.every(row => visibleWidth(row) <= 40)).toBe(true);
	expect(narrow[0]).toContain("unresolved");
	expect(narrow.join("\n")).toContain("Last objection: Training leakage");
	expect(narrow.join("\n")).toContain("Required: Fresh holdout");
});

test("the sheet shows proposals as proposals, newest first, with evidence and plain journal addresses", () => {
	const { runtime, dispatch, review, object } = research();
	dispatch();
	review();
	object();
	const view = () => AutoresearchSheet({ runtime, terminalRows: 60, onClose: () => {} });
	const rows = paintAppRows(view, env, 100);
	expect(rows.at(-1)).toContain("Up/Down j/k PgUp PgDn g Shift+G Esc");
	const text = rows.join("\n");
	expect(text).toContain("Reason: Training leakage");
	expect(text).toContain("history://critic");
	expect(text).toContain("local://research/lines/verdict.md");
	expect(text).toContain("Proposed claim: Generalizes");
	expect(text).toContain("Evidence: none");
	expect(text).toContain("Failure: Missing holdout data");
	expect(text).toContain("Observed: 0.397 → 0.401");
	expect(text).toContain("Evidence: results/a/table.tsv:7");
	expect(text).toContain("history://alpha");
	expect(text).toContain("local://research/lines/result.md");
	expect(text).toContain("Decision: Compare two splits");
	expect(text.indexOf("history://critic")).toBeLessThan(text.indexOf("Proposed claim"));
	expect(text.indexOf("Proposed claim")).toBeLessThan(text.indexOf("history://alpha"));
	expect(text.indexOf("history://alpha")).toBeLessThan(text.indexOf("Decision: Compare two splits"));
});

test("a mounted sheet tracks journal changes and scrolls to the original question without stopping research", () => {
	const { runtime: source, dispatch, record } = research();
	let current = source.project;
	const runtime: AutoresearchDashboardRuntime = {
		get project() {
			return current;
		},
		dashboardExpanded: false,
	};
	dispatch();
	createRoot(dispose => {
		try {
			const revision = signal(0);
			let closed = false;
			const [sheet] = resolveChildren(() =>
				AutoresearchSheet({
					runtime,
					revision,
					terminalRows: 10,
					onClose: () => {
						closed = true;
					},
				}),
			)();
			const screen = () => paintAppRows(() => sheet, env, 48);
			const press = (raw: string) => {
				const key = decodeKey(raw, { kitty: false, backspaceIsCtrl: false });
				expect(bubbleKey([sheet!], key!)).toBe(true);
			};
			expect(screen()[1]).toContain("running");
			press("j");
			expect(screen()[1]).toContain("Goal:");
			press("k");
			expect(screen()[1]).toContain("running");
			press("G");
			expect(screen().at(-2)).toContain("local://research/lines/question.md");
			press("g");
			record("revise", { kind: "revise", text: "Inspect scan artifacts" });
			revision.update(n => n + 1);
			const updated = screen();
			expect(updated[0]).toContain("Inspect scan artifacts");
			expect(updated.join("\n")).toContain("Interrupted");
			expect(updated.every(row => visibleWidth(row) <= 48)).toBe(true);
			current = new ResearchProject("other");
			current.apply({
				project: current.id,
				kind: "start",
				id: "start",
				timestamp: "2026-01-02T00:00:00Z",
				original: "Another topic",
			});
			revision.update(n => n + 1);
			const switched = screen().join("\n");
			expect(switched).toContain("Another topic");
			expect(switched).not.toContain("scan artifacts");
			expect(switched).not.toContain("research/lines");
			press("\x1b");
			expect(closed).toBe(true);
			expect(source.project?.status).toBe("running");
			expect(current.status).toBe("briefing");
		} finally {
			dispose();
		}
	});
});

test("an idle branch paints nothing, but a damaged branch stays visible", () => {
	const widget = (error?: string) => AutoresearchWidget({ runtime: { dashboardExpanded: false, error } });
	expect(widget()).toBeNull();
	expect(paintAppRows(() => widget("Invalid autoresearch record"), env, 60)[0]).toContain(
		"Invalid autoresearch record",
	);
});

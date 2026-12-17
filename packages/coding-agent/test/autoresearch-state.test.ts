import { describe, expect, it } from "bun:test";
import { createAutoresearchExtension } from "@oh-my-pi/pi-coding-agent/autoresearch";
import {
	type ExtensionActions,
	type ExtensionCommandContext,
	loadExtensionFromFactory,
	type SessionEvent,
	type SessionModeState,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { address, replayResearch, type ResearchEvent } from "../src/autoresearch/journal";
import { ExtensionRuntime } from "../src/extensibility/extensions/loader";
import { createNoOpUIContext } from "../src/extensibility/extensions/noop-ui-context";
import { noopContextActions, noopExtensionActions } from "./helpers/sdk-bare-session";
import { quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-research-state-", "test/autoresearch-state", { jobs: true });
const unavailable = "Research action unavailable in current state.";
const cwd = () => workspace.join("home", "work");
const saved = () => SessionManager.create(cwd(), workspace.join("artifacts"));
const reopen = (file: string) => SessionManager.open(file, undefined, undefined, { throwIfMissing: true });

/** Real extension and persisted journal. Hold the dispatch barrier so control tests never start a model. */
async function research(journal = saved()) {
	const settled = Promise.withResolvers<void>();
	const requests: string[] = [];
	const notices: string[] = [];
	const tools = ["read", "task"];
	const session: ToolSession = {
		cwd: journal.getCwd(),
		hasUI: true,
		settings: quietWorkerSettings(),
		sessionManager: journal,
		asyncJobManager: workspace.manager,
		getSessionFile: () => journal.getSessionFile() ?? null,
		getSessionId: () => journal.getSessionId(),
		getArtifactsDir: () => journal.getArtifactsDir(),
		getAgentId: () => "Main",
		getSessionSpawns: () => "*",
		isToolActive: name => tools.includes(name),
	};
	const actions: ExtensionActions = {
		...noopExtensionActions(),
		getActiveTools: () => [...tools],
		setActiveTools: async names => {
			tools.splice(0, tools.length, ...names);
		},
		sendUserMessage: async content => {
			if (typeof content !== "string") throw new Error("Expected a text briefing");
			requests.push(content);
		},
	};
	const extension = await loadExtensionFromFactory(
		createAutoresearchExtension(session, () => settled.promise),
		session.cwd,
		new EventBus(),
		Object.assign(new ExtensionRuntime(), actions),
	);
	const modes: SessionModeState = {
		plan: { status: "inactive" },
		vibe: { status: "inactive" },
		precise: { status: "inactive" },
		goal: { status: "inactive" },
		loop: { status: "inactive" },
	};
	const ui = createNoOpUIContext(() => false);
	let visible = false;
	let sheets = 0;
	ui.notify = message => {
		notices.push(message);
	};
	ui.setWidget = (key, content) => {
		if (key === "autoresearch") visible = content !== undefined;
	};
	ui.custom = async () => {
		sheets++;
		return undefined as never;
	};
	const ctx = {
		...noopContextActions(),
		ui,
		cwd: session.cwd,
		mode: "tui",
		hasUI: true,
		sessionManager: journal,
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		sessionModes: { getState: () => modes },
	} as unknown as ExtensionCommandContext;
	async function emit(event: SessionEvent) {
		for (const handler of extension.handlers.get(event.type) ?? []) await handler(event, ctx);
	}
	const command = extension.commands.get("autoresearch")!;
	const tool = extension.tools.get("research_control")!.definition;
	await emit({ type: "session_start" });
	return {
		journal,
		session,
		command,
		modes,
		tools,
		requests,
		notices,
		emit,
		get visible() {
			return visible;
		},
		get sheets() {
			return sheets;
		},
		get project() {
			return replayResearch(journal.getBranch());
		},
		invoke: (args = "", overrides?: Partial<ExtensionCommandContext>) =>
			command.handler(args, { ...ctx, ...overrides }),
		control(action: "handoff" | "hint" | "revise" | "stop", text?: string, caller = ctx.agent) {
			return tool.execute("control", { action, text }, undefined, undefined, { ...ctx, agent: caller });
		},
		async [Symbol.asyncDispose]() {
			await emit({ type: "session_shutdown" });
			settled.resolve();
			await journal.close();
		},
	};
}

describe("autoresearch commands and Main control", () => {
	it("keeps an idle invocation inert and admits only a terminal Main with session modes", async () => {
		await using h = await research();
		await h.invoke();
		expect(h.notices.pop()).toContain("Usage: /autoresearch");
		expect(
			h.command
				.getArgumentCompletions?.("")
				?.map(item => item.value)
				.sort(),
		).toEqual(["clear", "off", "resume"]);
		const invalid: Partial<ExtensionCommandContext>[] = [
			{ mode: "print" },
			{ mode: "rpc" },
			{ mode: "json" },
			{ hasUI: false },
			{ sessionModes: undefined },
			{ agent: { kind: "sub", id: "Child", name: "task", depth: 1 } },
		];
		for (const context of invalid) {
			await expect(h.invoke("a question", context)).rejects.toThrow(
				"Autoresearch requires an interactive OMP session.",
			);
		}
		await h.invoke("off");
		expect(h.visible).toBe(false);
		expect(h.tools).toEqual(["read", "task"]);
		expect(h.requests).toEqual([]);
		expect(h.journal.getLeafId()).toBeNull();
	});

	it("refuses unsaved sessions, disabled task, missing job management or missing ownership", async () => {
		await using unsaved = await research(SessionManager.inMemory(cwd()));
		await unsaved.invoke("a question");
		expect(unsaved.notices.pop()).toBe("Autoresearch requires a saved session.");
		expect(unsaved.project).toBeUndefined();
		await using h = await research();
		h.tools.pop();
		await h.invoke("no task");
		expect(h.notices.pop()).toBe("Autoresearch requires task support.");
		h.tools.push("task");
		h.session.asyncJobManager = undefined;
		await h.invoke("no jobs");
		expect(h.notices.pop()).toBe("Autoresearch requires task support.");
		h.session.asyncJobManager = workspace.manager;
		h.session.getAgentId = () => null;
		await h.invoke("no owner");
		expect(h.notices.pop()).toBe("Autoresearch requires task support.");
		expect(h.requests).toEqual([]);
		expect(h.project).toBeUndefined();
	});

	it("checks competing modes on start and again on resume without displacing them", async () => {
		await using h = await research();
		for (const name of ["plan", "vibe", "goal", "loop"] as const) {
			h.modes[name].status = "active";
			await h.invoke("new project");
			expect(h.notices.pop()).toBe(`Exit ${name} mode first.`);
			expect(h.modes[name].status).toBe("active");
			h.modes[name].status = "inactive";
		}
		expect(h.project).toBeUndefined();
		await h.invoke("first project");
		await h.invoke("off");
		const paused = h.journal.getLeafId();
		for (const name of ["goal", "loop"] as const) {
			h.modes[name].status = "paused";
			await h.invoke("resume");
			expect(h.notices.pop()).toBe(`Exit ${name} mode first.`);
			h.modes[name].status = "inactive";
		}
		expect(h.journal.getLeafId()).toBe(paused);
		const resuming = h.invoke("resume");
		h.modes.plan.status = "active";
		await resuming;
		expect(h.notices.pop()).toBe("Exit plan mode first.");
		expect(h.tools).not.toContain("research_control");
		expect(h.requests).toHaveLength(1);
		expect(h.session.research?.active).toBe(false);
	});

	it("reserves the project before awaiting startup, records one handoff and keeps hints distinct from revisions", async () => {
		await using h = await research();
		const original = "/check  a stripe\nwithout erasing fine lines";
		const opening = h.invoke(original);
		await h.invoke("do not replace it");
		await opening;
		expect(h.notices.pop()).toContain("/autoresearch resume");
		expect(h.requests).toEqual([expect.stringContaining(original)]);
		expect(h.requests[0]).not.toStartWith("/");
		expect(h.tools).toEqual(["read", "task", "research_control"]);
		await h.invoke();
		expect(h.sheets).toBe(1);
		await expect(h.control("handoff", " \n")).rejects.toThrow(unavailable);
		await expect(h.control("hint", "too early")).rejects.toThrow(unavailable);
		await expect(
			h.control("handoff", "wrong owner", { kind: "sub", id: "Child", name: "task", depth: 1 }),
		).rejects.toThrow(unavailable);
		await h.control("handoff", "Evidence: local://source.md");
		await expect(h.control("handoff", "duplicate")).rejects.toThrow(unavailable);
		await expect(h.control("revise")).rejects.toThrow(unavailable);
		await h.control("hint", "also check the control image");
		expect(h.project?.goal).toBe(original);
		await h.control("revise", "只研究暗纹");
		await h.control("stop");
		await h.invoke("off");
		await expect(h.control("hint", "too late")).rejects.toThrow(unavailable);
		expect(h.tools).toEqual(["read", "task"]);
		expect(h.project).toMatchObject({ original, goal: "只研究暗纹", status: "paused" });
		expect(h.project?.entries.map(e => e.kind)).toEqual(["start", "handoff", "hint", "revise", "pause"]);
		await h.invoke("another topic");
		expect(h.notices.pop()).toContain("/autoresearch clear");
		await h.invoke("resume");
		expect(h.session.research?.active).toBe(true);
		expect(h.requests).toHaveLength(1);
		await h.invoke("clear");
		expect(h.project).toBeUndefined();
		expect(h.visible).toBe(false);
		expect(h.tools).toEqual(["read", "task"]);
	});
});

describe("autoresearch session journal", () => {
	it("reopens an interrupted briefing paused, requests only an explicit resume, and isolates another session in the same cwd", async () => {
		let file: string;
		{
			await using h = await research();
			await h.invoke("where do the stripes come from?");
			file = h.journal.getSessionFile()!;
		}
		await using other = await research();
		expect(other.visible).toBe(false);
		expect(other.project).toBeUndefined();
		await using h = await research(await reopen(file));
		expect(h.project?.status).toBe("paused");
		expect(h.visible).toBe(true);
		expect(h.session.research?.active).toBe(false);
		expect(h.requests).toEqual([]);
		await h.invoke("resume");
		expect(h.requests).toEqual([expect.stringContaining("where do the stripes come from?")]);
		await h.control("handoff", "Start from the raw measurements.");
		h.session.research!.detach();
		await h.emit({ type: "session_clear" });
		expect(h.project?.latest).toMatchObject({ kind: "pause", reason: expect.stringContaining("resume") });
		expect(h.session.research?.active).toBe(false);
		await expect(h.control("stop")).rejects.toThrow(unavailable);
		expect(h.tools).not.toContain("research_control");
	});

	it("ignores old controls, follows the selected branch and rejects a late control before the tree hook", async () => {
		const journal = saved();
		const before = journal.appendCustomEntry("autoresearch-control", { mode: "on", goal: "legacy" });
		await using h = await research(journal);
		expect(h.visible).toBe(false);
		await h.invoke("branch A");
		const a = journal.getLeafId()!;
		journal.branch(before);
		await expect(h.control("handoff", "from A")).rejects.toThrow(unavailable);
		expect(journal.getLeafId()).toBe(before);
		h.session.research!.detach();
		await h.emit({ type: "session_tree", oldLeafId: a, newLeafId: before });
		expect(h.visible).toBe(false);
		expect(h.tools).not.toContain("research_control");
		await h.invoke("branch B");
		const b = journal.getLeafId()!;
		journal.branch(a);
		h.session.research!.detach();
		await h.emit({ type: "session_tree", oldLeafId: b, newLeafId: a });
		expect(h.visible).toBe(true);
		expect(h.project).toMatchObject({ original: "branch A", status: "paused" });
		expect(h.requests).toHaveLength(2);
		await h.invoke("resume");
		expect(h.requests.at(-1)).toContain("branch A");
		expect(h.requests.at(-1)).not.toContain("branch B");
	});

	it("keeps a damaged active record read-only instead of executing, replacing or clearing it", async () => {
		const journal = saved();
		await journal.ensureOnDisk();
		journal.appendCustomEntry("research-event", { kind: "start", project: "42", original: "a real question" });
		const invalid = journal.appendCustomEntry("research-event", { kind: "handoff", project: "42", text: 42 });
		await journal.close();
		await using h = await research(await reopen(journal.getSessionFile()!));
		expect(h.notices.pop()).toBe("Invalid autoresearch record");
		for (const args of ["resume", "replacement", "clear"]) {
			await h.invoke(args);
			expect(h.notices.pop()).toBe("Invalid autoresearch record");
		}
		expect(h.journal.getLeafId()).toBe(invalid);
		expect(h.tools).not.toContain("research_control");
		expect(h.requests).toEqual([]);
	});

	it("replays the decision snapshot, late report, unresolved objection and interrupted jobs; repairs missing evidence projections", async () => {
		const journal = saved();
		await journal.ensureOnDisk();
		const append = (event: ResearchEvent) => journal.appendCustomEntry("research-event", { ...event, project: "42" });
		append({ kind: "start", original: "Compare stripe suppression" });
		const handoff = append({ kind: "handoff", text: "Preserve fine lines" });
		append({ kind: "launch", role: "research-leader", agentId: "L1", source: handoff });
		const decision = append({
			kind: "decision",
			agentId: "L1",
			through: handoff,
			decision: {
				action: "dispatch",
				state: "Measure independently",
				text: "Different substrates",
				evidence: [],
				cancel: [],
				groups: [
					{
						work: ["paper", "canvas", "silk"].map(intent => ({
							role: "researcher" as const,
							intent,
							parents: [],
							writes: [],
						})),
					},
				],
			},
		});
		for (const [index, agentId] of ["A", "B", "C"].entries()) {
			append({ kind: "launch", role: "researcher", source: decision, agentId, index });
		}
		const report = (agentId: string, observations: string) =>
			append({
				kind: "report",
				agentId,
				report: {
					status: "completed",
					summary: "Measured",
					observations,
					interpretation: "No reduction",
					evidence: ["Table 2"],
				},
			});
		const through = report("A", "Fine lines intact");
		append({ kind: "launch", role: "research-leader", agentId: "L2", source: through });
		const late = report("B", "Residual increased to 0.401");
		const source = append({
			kind: "decision",
			agentId: "L2",
			through,
			decision: {
				action: "review",
				state: "One result",
				text: "Assess scope",
				evidence: [through],
				cancel: [],
				groups: [],
			},
		});
		append({ kind: "launch", role: "research-reviewer", agentId: "R", source });
		append({
			kind: "review",
			agentId: "R",
			source,
			mode: "direction",
			review: { verdict: "insufficient", reason: "No blind set", evidence: ["Table 2"], required: "New data" },
		});
		await journal.close();
		await using h = await research(await reopen(journal.getSessionFile()!));
		const p = h.project!;
		expect(p.status).toBe("paused");
		expect(p.entries[p.cursor].id).toBe(through);
		expect(
			p.entries
				.slice(p.cursor + 1)
				.filter(e => e.kind === "report")
				.map(e => e.id),
		).toEqual([late]);
		expect(p.resultRounds).toBe(1);
		expect(p.reviewed).toBe(1);
		expect(p.objections.map(e => e.review.reason)).toEqual(["No blind set"]);
		expect(p.interrupted.map(e => e.agentId)).toEqual(["C"]);
		expect(p.active.size).toBe(0);
		const projection = resolveLocalUrlToPath(address(p.get(late)!), h.journal);
		expect(await Bun.file(projection).exists()).toBe(false);
		await h.invoke("resume");
		expect(h.requests).toEqual([]);
		expect(h.project?.latest.kind).toBe("resume");
		const markdown = await Bun.file(projection).text();
		expect(markdown).toContain("Residual increased to 0.401");
		expect(markdown).toContain("history://B");
		expect(markdown).toContain("Table 2");
	});
});

it("never changes Git HEAD, branch, index or user bytes on start, off, obsolete clear flags, clear or reopen", async () => {
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], {
			cwd: cwd(),
			env: { PATH: process.env.PATH, HOME: workspace.join("home"), GIT_CONFIG_NOSYSTEM: "1" },
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString();
	};
	const tracked = workspace.join("home", "work", "tracked");
	const untracked = workspace.join("home", "work", "not added.bin");
	git("init", "-q", "-b", "main");
	await Bun.write(tracked, "base\n");
	git("add", "tracked");
	git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
	await Bun.write(tracked, "staged\n");
	git("add", "tracked");
	await Bun.write(tracked, "unsaved work\n");
	await Bun.write(untracked, new Uint8Array([0, 1, 2, 255]));
	const snapshot = async () => ({
		branch: git("symbolic-ref", "HEAD"),
		head: git("rev-parse", "HEAD"),
		index: git("ls-files", "--stage", "-z"),
		tracked: await Bun.file(tracked).bytes(),
		untracked: await Bun.file(untracked).bytes(),
	});
	const before = await snapshot();
	let file: string;
	let projection: string;
	{
		await using h = await research();
		await h.invoke("analyze stripes");
		file = h.journal.getSessionFile()!;
		projection = resolveLocalUrlToPath(address(h.project!.entries[0]), h.journal);
		expect(await snapshot()).toEqual(before);
		const leaf = h.journal.getLeafId();
		for (const args of ["clear --reset-tree", "clear old-project"]) {
			await h.invoke(args);
			expect(h.notices.pop()).toBe("Use /autoresearch clear without flags.");
			expect(h.journal.getLeafId()).toBe(leaf);
			expect(h.session.research?.active).toBe(true);
		}
		await h.invoke("off");
		expect(await snapshot()).toEqual(before);
	}
	{
		await using h = await research(await reopen(file));
		expect(h.project?.status).toBe("paused");
		await h.invoke("clear");
		expect(h.visible).toBe(false);
		expect(await snapshot()).toEqual(before);
	}
	await using h = await research(await reopen(file));
	expect(h.project).toBeUndefined();
	expect(h.journal.getLeafEntry()).toMatchObject({ customType: "research-event", data: { kind: "clear" } });
	expect(await Bun.file(projection).text()).toContain("analyze stripes");
	expect(await snapshot()).toEqual(before);
});

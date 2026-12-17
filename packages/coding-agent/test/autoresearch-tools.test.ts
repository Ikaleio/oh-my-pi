import { afterEach, beforeAll, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { scheduler } from "node:timers/promises";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type ResearchEntry, replayResearch } from "../src/autoresearch/journal";
import type { Decision, Report, Review, Study } from "../src/autoresearch/roles";
import { initTheme } from "../src/ui/theme/service";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createModeTerminal } from "./helpers/mode-terminal";
import { bareSessionOptions } from "./helpers/sdk-bare-session";
import { quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-research-", "test/autoresearch-tools", { irc: true, jobs: true });
beforeAll(() => initTheme());
afterEach(() => resetSettingsForTest());

const question = "研究明暗条纹，沿用之前的约束";
const constraint = "还要保住原画细线";
const observation = "细线损伤未增加，但亮纹残留 0.397 → 0.401，展示图参与过训练";
const claim = "去纹可泛化";
const insufficient = "The training images cannot establish generalization.";
const handoff = `User: ${constraint}\nExisting data: samples.csv, rows 3–9.\nMain interpretation: compare residuals.`;
const timeout = 25_000;

function tool(name: string, args: Record<string, unknown>): MockResponse {
	return { content: [{ type: "toolCall", name, arguments: args }] };
}

const control = (action: string, text: string) => tool("research_control", { action, text });
const submit = (data: unknown) => tool("yield", { type: "result", data });
const study = (intent: string, parents: string[] = [], writes: string[] = []): Study => ({
	role: "researcher",
	intent,
	writes,
	parents,
});
const comparison = {
	best: "Reference image set",
	gap: "Independent stripe reduction without line damage",
	kind: "none",
	milestone: "",
	change: "",
	source: "",
	next: "explore",
	onPass: "Validate the selected treatment independently",
	onFail: "Discard the treatment",
} satisfies Decision["delivery"];
function decision(action: Decision["action"], extra: Partial<Decision> = {}): Decision {
	return {
		state: "Check residuals against the baseline",
		progress: { kind: "none", change: "", source: "", ready: false },
		delivery: comparison,
		action,
		groups: [],
		cancel: [],
		text: "Compare splits",
		evidence: [],
		...extra,
	};
}
const dispatch = (...work: Study[]) => decision("dispatch", { groups: [{ wake: "all", work }] });
const finish = (text: string, ...evidence: string[]) => decision("finish", { text, evidence });
const report = (summary: string): Report => ({
	status: "completed",
	summary,
	observations: summary,
	interpretation: "Development only",
	evidence: ["samples.csv:3-9"],
});
const review = (verdict: Review["verdict"], reason = "Scope and supporting observations match"): Review => ({
	verdict,
	reason,
	evidence: ["samples.csv:3-9"],
	required: verdict === "accepted" ? "" : "Check an independent split",
});

/** Poll only a concrete observable condition. Real file writes, rendering and child sessions keep their clocks. */
async function until(ready: () => boolean, what: string): Promise<void> {
	const deadline = performance.now() + 7_000;
	while (!ready()) {
		if (performance.now() > deadline) throw new Error(`Timed out awaiting ${what}`);
		await scheduler.yield();
	}
}

/** Drive only research's one-shot coalescer, not other 250 ms alarms (e.g. the terminal spinner). */
function researchClock() {
	const schedule = globalThis.setTimeout;
	const cancel = globalThis.clearTimeout;
	const alarms = new Map<NodeJS.Timeout, () => void>();
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((
		fn: (...args: unknown[]) => void,
		ms?: number,
		...args: unknown[]
	) => {
		if (ms !== 250 || !/[/\\]autoresearch[/\\]runtime\./.test(new Error().stack ?? ""))
			return schedule(fn, ms, ...args);
		const handle = schedule(fn, 2 ** 30, ...args).unref();
		alarms.set(handle, () => {
			cancel(handle);
			alarms.delete(handle);
			fn(...args);
		});
		return handle;
	}) as typeof globalThis.setTimeout);
	vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: NodeJS.Timeout) => {
		if (handle) alarms.delete(handle);
		cancel(handle);
	}) as typeof globalThis.clearTimeout);
	return {
		get pending() {
			return alarms.size;
		},
		async tick() {
			await until(() => alarms.size > 0, "a research wake");
			expect(alarms.size).toBe(1);
			alarms.values().next().value!();
		},
	};
}

type ModelId = "main" | "worker" | "check";
interface Request {
	model: ModelId;
	system: string;
	input: string;
	tools: string[];
	signal?: AbortSignal;
	reply(response: MockResponse): void;
	result(data: Decision | Report | Review | string): void;
}

/** Every actual child provider request stops at a promise. An aborted call can still finish late. */
function scriptedProvider() {
	const inbox: Request[] = [];
	const outstanding = new Set<Request>();
	const script = { nextMain: undefined as MockResponse | "hold" | undefined, closed: false };
	function model(id: ModelId) {
		return createMockModel({
			id,
			handler(context, options) {
				const tools = context.tools?.map(t => t.name) ?? [];
				if (!tools.length) return { content: ["Task label"] };
				if (script.closed) return { stopReason: "aborted" };
				if (!tools.includes("yield")) {
					const response = script.nextMain;
					script.nextMain = undefined;
					if (response !== "hold") return response ?? { content: ["Acknowledged."] };
				}
				const last = context.messages.at(-1);
				if (last?.role === "toolResult" && last.toolName === "yield") {
					// Exhaust the native correction budget on a malformed structured response.
					return last.isError ? submit({ action: "dispatch" }) : { content: ["Done."] };
				}
				const response = Promise.withResolvers<MockResponse>();
				const request: Request = {
					model: id,
					tools,
					system: context.systemPrompt?.join("\n") ?? "",
					input: JSON.stringify(context.messages),
					signal: options?.signal,
					reply: response.resolve,
					result: data => response.resolve(submit(data)),
				};
				inbox.push(request);
				outstanding.add(request);
				return response.promise.finally(() => outstanding.delete(request));
			},
		});
	}
	const main = model("main");
	const worker = model("worker");
	const check = model("check");
	return {
		main,
		worker,
		check,
		script,
		mainTurns: () => main.calls.filter(call => call.context.tools?.some(t => t.name === "task")),
		async take(id: ModelId, intent = ""): Promise<Request> {
			const match = (req: Request) => req.model === id && req.system.includes(intent);
			await until(() => inbox.some(match), `mock/${id} ${intent}`);
			return inbox.splice(inbox.findIndex(match), 1)[0]!;
		},
		close() {
			script.closed = true;
			for (const request of outstanding) request.reply({ stopReason: "aborted" });
		},
	};
}

async function open(overrides: Record<string, unknown> = {}) {
	const cwd = workspace.join("home", "work");
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd });
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("mock", "test-key");
	const registry = new ModelRegistry(auth, workspace.join("models.yml"));
	const provider = scriptedProvider();
	const catalog = [provider.main, provider.worker, provider.check];
	vi.spyOn(registry, "getAvailable").mockReturnValue(catalog);
	vi.spyOn(registry, "getAll").mockReturnValue(catalog);
	vi.spyOn(registry, "getProviderModels").mockImplementation(name => (name === "mock" ? catalog : []));
	vi.spyOn(registry, "getAvailableForProviders").mockImplementation(names => (names.has("mock") ? catalog : []));
	vi.spyOn(registry, "find").mockImplementation((name, id) => catalog.find(m => m.provider === name && m.id === id));
	const settings = quietWorkerSettings({
		"models.offline": true,
		modelRoles: { default: "mock/main", task: "mock/worker", advisor: "mock/check", tiny: "mock/main" },
		"task.workerThreads": 0, // The custom mock API and its promise barriers live in this process.
		"task.completionProbe": false,
		"task.structured": true,
		"task.batch": false,
		"goal.enabled": true,
		"goal.continuationModes": [],
		"plan.enabled": true,
		"todo.enabled": false,
		"autolearn.enabled": false,
		"tui.motion": "none",
		"composer.predictions": false,
		...overrides,
	});
	let modes: ExtensionContext["sessionModes"];
	const switchPolicy = { refuse: false };
	const manager = SessionManager.create(cwd, workspace.join("artifacts"));
	const { session } = await createAgentSession({
		...bareSessionOptions(),
		cwd,
		agentDir: workspace.join("home", ".omp", "agent"),
		authStorage: auth,
		modelRegistry: registry,
		model: provider.main,
		settings,
		sessionManager: manager,
		enableIrc: true,
		cacheWarming: "off",
		rules: [],
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		extensions: [
			api => {
				api.on("session_start", (_event, ctx) => {
					modes = ctx.sessionModes;
				});
				api.on("session_before_switch", () => (switchPolicy.refuse ? { cancel: true } : undefined));
			},
		],
	});
	const terminal = createModeTerminal({ columns: 116, rows: 38, settings });
	const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
	let closing: Promise<void> | undefined;
	function shutdown() {
		if (!closing) {
			mode.stop();
			closing = session.dispose();
		}
		return closing;
	}
	async function dispose() {
		try {
			const stopped = shutdown();
			provider.close();
			await stopped;
		} finally {
			terminal.dispose();
			auth.close();
		}
	}
	try {
		await mode.init({ suppressWelcomeIntro: true });
		await mode.renderInitialMessages();
		if (!modes || !session.asyncJobManager) throw new Error("Missing TUI modes or root job manager");
	} catch (error) {
		await dispose();
		throw error;
	}
	const clock = researchClock();
	function entries<K extends ResearchEntry["kind"]>(kind: K, source = manager) {
		const events: (ResearchEntry & { kind: K })[] = [];
		for (const e of source.getBranch()) {
			if (e.type !== "custom" || e.customType !== "research-event") continue;
			const data = e.data as ResearchEntry;
			if (data.kind === kind)
				events.push({ ...data, id: e.id, timestamp: e.timestamp } as ResearchEntry & { kind: K });
		}
		return events;
	}
	async function event<K extends ResearchEntry["kind"]>(kind: K, count = 1) {
		await until(() => entries(kind).length >= count, `research ${kind} #${count}`);
		return entries(kind)[count - 1]!;
	}
	const messages = (type: string) =>
		manager.getBranch().filter(e => e.type === "custom_message" && e.customType === type);
	async function turn(text: string, response: MockResponse | "hold" = { content: ["Here is the current status."] }) {
		provider.script.nextMain = response;
		await session.prompt(text);
		// An extension's sendUserMessage runs as a separate turn *after* the command.
		await until(() => provider.script.nextMain === undefined, `Main turn for ${text}`);
		await session.waitForIdle();
	}
	async function start() {
		await turn(`/autoresearch ${question}`, control("handoff", handoff));
		expect(entries("handoff").map(e => e.text)).toEqual([handoff]);
	}
	async function leader() {
		await clock.tick();
		return provider.take("main");
	}
	return {
		[Symbol.asyncDispose]: dispose,
		cwd,
		session,
		manager,
		mode,
		modes,
		terminal,
		switchPolicy,
		jobs: session.asyncJobManager,
		clock,
		...provider,
		entries,
		event,
		messages,
		turn,
		start,
		leader,
		shutdown,
	};
}

it.each(["report", "failure"] as const)(
	"isolates Leaders and coalesces all/any work and early evidence with a concurrent %s",
	async outcome => {
		await using h = await open();
		const unrelated = crypto.randomUUID();
		const privateReason = crypto.randomUUID();
		await h.turn(`Unrelated conversation ${unrelated}`);
		await h.turn(constraint);
		await h.start();
		const rootCalls = h.mainTurns().length;
		const briefing = h.mainTurns().find(call => call.context.tools?.some(t => t.name === "research_control"));
		const input = JSON.stringify(briefing?.context.messages);
		expect(input).toContain(question);
		expect(input).toContain(constraint);
		expect(h.entries("start")[0]?.original).toBe(question);
		const brief = h.entries("handoff")[0]!;
		const address = `local://research/${brief.project}/${brief.id}.md`;
		const file = resolveLocalUrlToPath(address, {
			getArtifactsDir: () => h.manager.getArtifactsDir(),
			getSessionId: () => h.manager.getSessionId(),
		});
		expect(await Bun.file(file).text()).toContain(constraint);
		const files = await fs.readdir(h.cwd);
		expect(files).not.toContain(".git");
		expect(files).not.toContain("autoresearch.sh");
		const home = await fs.readdir(workspace.join("home"), { recursive: true });
		expect(home.some(path => /autoresearch.*\.(sqlite3?|db)$/.test(path))).toBe(false);
		for (const old of ["init_experiment", "run_experiment", "log_experiment", "update_notes"]) {
			expect(h.session.getAllToolNames()).not.toContain(old);
		}
		const first = await h.leader();
		for (const value of [question, constraint, address]) expect(first.input).toContain(value);
		expect(first.input).not.toContain(unrelated);
		for (const tool of ["task", "write", "bash", "research_control", "research_signal"])
			expect(first.tools).not.toContain(tool);
		first.result(
			decision("dispatch", {
				text: privateReason,
				groups: [
					{ wake: "all", work: [study("measure-A", [], ["outputs/A"]), study("measure-B", [], ["outputs/B"])] },
					{ wake: "any", work: [study("audit-C")] },
				],
			}),
		);
		const [a, b, c] = await Promise.all([
			h.take("worker", "measure-A"),
			h.take("worker", "measure-B"),
			h.take("worker", "audit-C"),
		]);
		const workers = h.entries("launch").filter(e => e.role === "researcher");
		const cId = workers[2]!.agentId;
		expect(h.jobs).not.toBe(workspace.manager);
		for (const w of workers) {
			expect(h.jobs.getJob(w.agentId)).toMatchObject({ status: "running", ownerId: "Main", agentId: w.agentId });
			expect(h.jobs.isDeliverySuppressed(w.agentId)).toBe(true);
			expect(c.input).toContain(w.agentId);
		}
		expect(c.input).toContain("outputs/A");
		expect(c.input).toContain("outputs/B");
		expect(c.tools).toContain("research_signal");
		expect(c.tools).not.toContain("task");
		a.reply(tool("write", { path: `agent://${cId}`, content: "Keep outputs/A read-only; inspect split IDs." }));
		const afterSend = await h.take("worker", "measure-A");
		expect(afterSend.input).toContain(`Delivered to ${cId}`);
		afterSend.result(report("A: baseline"));
		await h.event("report");
		expect(h.clock.pending).toBe(0); // A alone cannot release the all group.
		c.reply(tool("research_signal", { summary: "Missing source", evidence: [" "] }));
		const retry = await h.take("worker", "audit-C");
		expect(h.entries("signal")).toHaveLength(0);
		expect(h.clock.pending).toBe(0);
		h.script.nextMain = "hold";
		retry.reply(tool("research_signal", { summary: "Training overlap", evidence: ["split.csv:9"] }));
		const ongoing = await h.take("worker", "audit-C");
		const signal = await h.event("signal");
		expect(signal).toMatchObject({ agentId: cId, evidence: ["split.csv:9"] });
		const aside = await h.take("main");
		expect(aside.input).toContain(constraint);
		expect(aside.input).toContain("split.csv:9");
		const remark = "展示图也是训练图，难怪看起来这么好。";
		if (outcome === "report") {
			h.script.nextMain = { content: [remark] };
			aside.reply({ content: [], stopReason: "stop" });
			await h.terminal.waitFor(rows => rows.some(row => row.includes(remark)));
			expect(h.terminal.screen().join("\n")).not.toContain("research-finding");
		} else aside.reply({ content: ["NO_UPDATE"] });
		const second = await h.leader();
		expect(second.input).toContain("Training overlap");
		expect(second.input).not.toContain(privateReason);
		expect(second.input).not.toContain(unrelated);
		expect(h.jobs.getJob(cId)?.status).toBe("running");
		if (outcome === "report") b.result(report("B: bright residual"));
		else b.reply({ throw: "instrument disconnected" });
		ongoing.result(report("C: split audited"));
		await h.event("report", outcome === "report" ? 3 : 2);
		if (outcome === "failure") expect((await h.event("failure")).agentId).toBe(workers[1]!.agentId);
		await h.clock.tick(); // Even an expired coalescing window cannot overlap the current Leader.
		expect(h.entries("launch").filter(e => e.role === "research-leader")).toHaveLength(2);
		second.result(decision("wait"));
		const third = await h.take("main");
		expect(h.entries("decision")[1]!.through).toBe(signal.id);
		expect(third.input).toContain("C: split audited");
		expect(third.input).toContain(outcome === "report" ? "B: bright residual" : workers[1]!.agentId);
		expect(third.input).not.toContain("A: baseline");
		expect(h.entries("launch").filter(e => e.role === "research-leader")).toHaveLength(3);
		expect(h.clock.pending).toBe(0);
		third.result(decision("ask", { text: "Which independent split may we use?" }));
		await until(() => h.messages("research-notice").length === 1, "one blocking question");
		expect(h.mainTurns()).toHaveLength(rootCalls + (outcome === "report" ? 2 : 1));
		expect(h.messages("async-result")).toHaveLength(0);
		for (const w of workers) expect(h.jobs.isJobResultConsumed(w.agentId)).toBe(true);
		expect(h.session.isResearchActive).toBe(false);
		if (outcome === "report") {
			await h.turn("你刚才说的展示图是怎么回事？");
			const foreground = h.mainTurns().at(-1)!;
			const file = h.session.sessionFile!;
			await h.session.newSession();
			expect(await h.session.switchSession(file, { keepModel: true })).toBe(true);
			await h.session.runEphemeralTurn({ promptText: "Which observations did you already share?" });
			const restored = h.mainTurns().at(-1)!;
			expect(restored).not.toBe(foreground);
			for (const call of [foreground, restored]) {
				const copies = call.context.messages.filter(m => JSON.stringify(m.content).includes(remark));
				expect(copies.map(m => m.role)).toEqual(["assistant"]);
			}
		} else expect(h.messages("research-finding")).toHaveLength(0);
	},
	timeout,
);

it(
	"wakes on the first any result and lets the Leader retire an obsolete sibling without counting its late report",
	async () => {
		await using h = await open();
		await h.start();
		(await h.leader()).result(
			decision("dispatch", {
				groups: [{ wake: "any", work: [study("screen-fast"), study("screen-expensive")] }],
			}),
		);
		const fast = await h.take("worker", "screen-fast");
		const held = await h.take("worker", "screen-expensive");
		const slowId = h.entries("launch").find(e => e.index === 1)!.agentId;
		fast.result(report("input already contaminated"));
		const reconsider = await h.leader();
		expect(reconsider.input).toContain("input already contaminated");
		expect(reconsider.input).toContain(slowId);
		reconsider.result(decision("wait", { cancel: [slowId] }));
		await until(() => !!held.signal?.aborted, "Leader cancellation");
		held.result(report("obsolete result"));
		const next = await h.leader();
		expect(h.jobs.getJob(slowId)?.status).toBe("cancelled");
		expect((await h.event("failure")).agentId).toBe(slowId);
		expect(next.input).not.toContain("obsolete result");
		expect(h.entries("report")).toHaveLength(1);
		next.result(decision("ask"));
		await h.event("pause");
	},
	timeout,
);

it(
	"queues at root capacity and releases all after a failed worker, honoring the task model override",
	async () => {
		await using h = await open({ "async.maxJobs": 1, "task.agentModelOverrides": { researcher: "mock/check" } });
		await h.start();
		(await h.leader()).result(dispatch(study("first-run"), study("second-run")));
		const first = await h.take("check", "first-run");
		const [a, b] = h.entries("launch").filter(e => e.role === "researcher");
		expect(h.jobs.atCapacity).toBe(true);
		expect(h.jobs.getJob(b!.agentId)).toBeUndefined();
		first.reply({ throw: "missing instrument" });
		const second = await h.take("check", "second-run");
		expect((await h.event("failure")).agentId).toBe(a!.agentId);
		expect(h.clock.pending).toBe(0);
		second.result(report("second observation"));
		const next = await h.leader();
		expect(next.input).toContain(a!.agentId);
		expect(next.input).toContain("second observation");
		expect(h.entries("report").map(e => e.agentId)).toEqual([b!.agentId]);
		next.result(decision("ask"));
		await h.event("pause");
	},
	timeout,
);

it(
	"shares a single permit with an ordinary task; off cancels a queued Leader and not that task",
	async () => {
		await using h = await open({ "task.maxConcurrency": 1 });
		await h.start();
		await h.turn(
			"Do this separately",
			tool("task", {
				agent: "task",
				name: "Ordinary",
				task: "Check ordinary formatting",
				solutionSpace: "Report only",
				outputSchema: {},
			}),
		);
		const ordinary = await h.take("worker");
		expect(ordinary.input).toContain("Check ordinary formatting");
		await h.clock.tick();
		const old = await h.event("launch");
		await until(() => !!h.jobs.getJob(old.agentId), "queued Leader");
		expect(h.jobs.getJob(old.agentId)?.queued).toBe(true);
		await h.session.prompt("/autoresearch off");
		expect(h.jobs.getJob(old.agentId)?.status).toBe("cancelled");
		expect(h.jobs.getJob("Ordinary")?.status).toBe("running");
		await h.session.prompt("/autoresearch resume");
		await h.clock.tick();
		const resumed = await h.event("launch", 2);
		expect(resumed.agentId).not.toBe(old.agentId);
		await until(() => !!h.jobs.getJob(resumed.agentId), "next permit waiter");
		expect(h.jobs.getJob(resumed.agentId)?.queued).toBe(true);
		ordinary.result("Formatting checked");
		const elected = await h.take("main");
		expect(h.jobs.getJob(resumed.agentId)?.queued).toBe(false);
		elected.result(decision("ask"));
		await h.event("pause", 2);
		expect(h.entries("decision").map(e => e.agentId)).toEqual([resumed.agentId]);
	},
	timeout,
);

it(
	"keeps status chat inert, carries a hint alongside live work and invalidates an old claim on revision",
	async () => {
		await using h = await open();
		await h.start();
		(await h.leader()).result(dispatch(study("pending field sample")));
		const worker = await h.take("worker");
		await h.turn("What is the current evidence?");
		expect(h.clock.pending).toBe(0);
		expect(h.entries("hint")).toHaveLength(0);
		expect(h.mainTurns().at(-1)!.context.systemPrompt?.join("\n")).toContain("pending field sample");
		await h.turn("Also check split B", control("hint", "Check split B"));
		const rejected = await h.leader();
		rejected.result(finish(claim, h.entries("start")[0]!.id));
		const correction = await h.leader();
		expect(correction.input).toContain("not evidence for a final claim");
		expect(correction.input).toContain(claim);
		expect(correction.input).toContain(h.entries("start")[0]!.id);
		expect(h.entries("end")).toHaveLength(0);
		expect(h.entries("review")).toHaveLength(0);
		correction.result(decision("wait", { evidence: ["invented"] }));
		await h.event("failure", 2);
		expect(h.entries("pause")).toHaveLength(0);
		expect(h.clock.pending).toBe(0);
		expect(worker.signal?.aborted).toBe(false);
		await h.turn("Keep the current study running", control("hint", "Keep it running"));
		const follow = await h.leader();
		expect(follow.input).toContain("Check split B");
		expect(follow.input).toContain(question);
		expect(worker.signal?.aborted).toBe(false);
		const references = [
			h.entries("start")[0]!.id,
			h.entries("handoff")[0]!.id,
			h.entries("decision")[0]!.id,
			h.entries("hint")[0]!.id,
		];
		follow.result(decision("wait", { evidence: references }));
		expect((await h.event("decision", 2)).decision.evidence).toEqual(references);
		expect(worker.signal?.aborted).toBe(false);
		expect(h.entries("pause")).toHaveLength(0);
		worker.result(report(observation));
		const evidence = await h.event("report");
		(await h.leader()).result(finish(claim, evidence.id));
		const stale = await h.take("check");
		const revised = "只研究细线损伤";
		const revision = h.turn(revised, control("revise", revised));
		await until(() => !!stale.signal?.aborted, "revoked claim review");
		stale.result(review("accepted"));
		await revision;
		const current = await h.leader();
		expect(current.input).toContain(revised);
		expect(current.input).toContain(question);
		expect(h.entries("revise")[0]?.text).toBe(revised);
		expect(h.entries("review")).toHaveLength(0);
		expect(h.entries("end")).toHaveLength(0);
		current.result(decision("ask"));
		await h.event("pause");
	},
	timeout,
);

it(
	"reviews after five decisions consuming results, not five reports, without blocking another experiment",
	async () => {
		await using h = await open();
		await h.start();
		const defense = crypto.randomUUID();
		(await h.leader()).result(dispatch(study("baseline-control-A"), study("replicate-results-B")));
		(await h.take("worker", "baseline-control-A")).result(report(observation));
		(await h.take("worker", "replicate-results-B")).result(report("replication"));
		for (let round = 1; round <= 5; round++) {
			const leader = await h.leader();
			const intent = `held-out-${round}`;
			const source = h.entries("report").at(-1)!;
			leader.result({
				...dispatch(study(intent)),
				state: defense,
				text: defense,
				progress: { kind: "finding", change: source.report.summary, source: source.id, ready: false },
				delivery: {
					best: "Reference image set",
					gap: "Validate on a fresh split",
					next: "verify",
					kind: round === 3 ? "eliminate" : "none",
					milestone: round === 3 ? "retire-leaky-split" : "",
					change: round === 3 ? "Excluded the contaminated split from acceptance" : "",
					source: round === 3 ? source.id : "",
					onPass: "Submit the narrow result",
					onFail: "Reject the candidate",
				},
			});
			const worker = await h.take("worker", intent);
			if (round < 5) {
				expect(h.entries("launch").some(e => e.role === "research-reviewer")).toBe(false);
				worker.result(report(`sample ${round}`));
				continue;
			}
			const direction = await h.take("check");
			expect(direction.input).toContain(observation);
			expect(direction.input).toContain("retire-leaky-split");
			expect(direction.input).toContain("Validate on a fresh split");
			expect(direction.input).toContain("Reject the candidate");
			expect(direction.input).not.toContain(defense);
			expect(direction.input).not.toContain("Main interpretation");
			expect(direction.tools).not.toContain("write");
			direction.result(review("rejected", insufficient));
			const correction = await h.leader();
			expect(correction.input).toContain(insufficient);
			expect(h.entries("review")[0]?.mode).toBe("direction");
			expect(worker.signal?.aborted).toBe(false);
			correction.result(decision("wait"));
			await h.event("decision", 7);
			worker.result(report("blind observations: lower residuals"));
		}
		const planning = await h.leader();
		const last = h.entries("report").at(-1)!;
		const prototype = {
			...study("implement the candidate", [last.id], ["outputs/pilot"]),
			build: { target: "usable stripe filter", acceptance: "check thin line fixture" },
		};
		planning.result({
			...dispatch(prototype),
			progress: { kind: "finding", change: last.report.summary, source: last.id, ready: false },
			delivery: { ...comparison, next: "build" },
		});
		const builder = await h.take("worker", "implement the candidate");
		expect(builder.system).toContain("check thin line fixture");
		const checkpoint = await h.take("check");
		expect(checkpoint.input).toContain("Goal check: 3");
		expect(checkpoint.input).toContain("retire-leaky-split");
		expect(builder.signal?.aborted).toBe(false);
		checkpoint.result(review("accepted", "Testing the candidate can change the delivery decision"));
		await h.event("review", 2);
		expect(h.clock.pending).toBe(0);
		builder.result({
			...report("Filter runs"),
			receipt: { artifact: "outputs/pilot", check: "thin line fixture passed", passed: true },
		});
		const next = await h.leader();
		const receipt = h.entries("report").at(-1)!;
		expect(next.input).toContain("outputs/pilot");
		next.result({
			...finish("Residuals improved on the independent split only.", last.id, receipt.id),
			delivery: {
				...comparison,
				best: "outputs/pilot",
				kind: "prototype",
				milestone: "filter-runs",
				source: receipt.id,
				change: "Filter runs on a thin line fixture",
				next: "submit",
			},
		});
		const final = await h.take("check");
		const projection = replayResearch(h.manager.getBranch())!;
		expect(projection.knowledgeOnly).toBe(0);
		expect(projection.best).toBe("outputs/pilot");
		expect(projection.lastAdvance?.decision.progress?.source).toBe(last.id);
		expect(projection.lastDelivery?.decision.delivery?.source).toBe(receipt.id);
		expect(final.input).toContain(last.id);
		final.result(review("accepted"));
		expect((await h.event("end")).status).toBe("accepted");
		const reviews = h.entries("review");
		expect(reviews.map(e => e.mode)).toEqual(["direction", "direction", "claim"]);
		expect(new Set(reviews.map(e => e.agentId)).size).toBe(3);
		expect(h.clock.pending).toBe(0);
	},
	timeout,
);

it.each(["duplicate", "new evidence", "narrower claim"] as const)(
	"requires a fresh, accepted claim review: %s",
	async path => {
		await using h = await open();
		await h.start();
		(await h.leader()).result(dispatch(study("training audit")));
		(await h.take("worker")).result(report(observation));
		const original = await h.event("report");
		const brief = h.entries("handoff")[0]!;
		const proposal = await h.leader();
		expect(proposal.input).toContain(observation);
		proposal.result(finish(claim, original.id, brief.id));
		const reviewer = await h.take("check");
		expect(reviewer.input).toContain(claim);
		expect(reviewer.input).toContain(`history://${original.agentId}`);
		expect(reviewer.input).toContain(`local://research/${original.project}/${original.id}.md`);
		reviewer.result(review(path === "narrower claim" ? "qualified" : "insufficient", insufficient));
		const objection = await h.event("review");
		expect(h.entries("end")).toHaveLength(0);
		expect(h.messages("research-notice")).toHaveLength(0);
		const reconsider = await h.leader();
		expect(reconsider.input).toContain(insufficient);
		if (path === "duplicate") {
			reconsider.result(finish(`  ${claim}  `, brief.id, original.id, brief.id));
			const end = await h.event("end");
			expect(end.status).toBe("unresolved");
			expect(end.text).toContain(insufficient);
			expect(end.text).not.toContain(claim);
			expect(h.entries("launch").filter(e => e.role === "research-reviewer")).toHaveLength(1);
		} else {
			let text = claim;
			if (path === "new evidence") {
				reconsider.result(dispatch(study("independent validation", [original.id, objection.id])));
				const validation = await h.take("worker");
				expect(validation.input).toContain(objection.id);
				validation.result(report("Independent sample: 0.397 → 0.350"));
				const fresh = await h.event("report", 2);
				(await h.leader()).result(finish(text, original.id, brief.id, fresh.id));
			} else {
				text = "展示图亮纹残留未改善";
				reconsider.result(finish(text, original.id, brief.id));
			}
			if (path === "new evidence") {
				(await h.take("check")).reply({ throw: "review service interrupted" });
				await h.event("failure");
				expect(h.entries("pause")).toHaveLength(0);
				expect(h.entries("review")).toHaveLength(1);
			}
			const freshReview = await h.take("check");
			expect(freshReview.input).toContain(text);
			expect(h.entries("end")).toHaveLength(0);
			freshReview.result(review("accepted"));
			expect(await h.event("end")).toMatchObject({ status: "accepted", text });
			const accepted = h.entries("review")[1]!;
			expect(accepted.agentId).not.toBe(objection.agentId);
			expect(accepted.source).toBe(h.entries("decision").at(-1)!.id);
		}
		await until(() => h.messages("research-notice").length === 1, "single final notice");
		expect(h.session.isResearchActive).toBe(false);
		expect(h.clock.pending).toBe(0);
	},
	timeout,
);

it(
	"allows one independent divergence, not a perpetual stall loop or a second copy of the Leader's hypothesis",
	async () => {
		await using h = await open();
		await h.start();
		const privateHypothesis = crypto.randomUUID();
		(await h.leader()).result(decision("stalled", { state: privateHypothesis }));
		const alternative = await h.take("worker");
		expect(alternative.input).toContain(question);
		expect(alternative.input).not.toContain(privateHypothesis);
		expect(alternative.tools).not.toContain("research_signal");
		alternative.result({ ...report("No independent holdout"), status: "blocked" });
		(await h.leader()).result(decision("stalled", { text: "Need independent images" }));
		const end = await h.event("end");
		expect(end.status).toBe("unresolved");
		expect(end.text).toContain("No independent holdout");
		expect(h.entries("launch").filter(e => e.role === "research-hypothesizer")).toHaveLength(1);
		expect(h.clock.pending).toBe(0);
	},
	timeout,
);

it.each(["malformed", "unknown parent", "cost"] as const)(
	"allows a bounded correction without partial dispatch, never retrying a cost refusal: %s",
	async cause => {
		await using h = await open({ "session.maxCost": 1 });
		await h.start();
		if (cause === "cost") {
			h.session.costGate.record(1);
			await h.clock.tick();
		} else {
			const reject = (candidate: Request) => {
				if (cause === "malformed")
					candidate.reply(submit({ action: "dispatch", groups: [{ work: [study("not valid")] }] }));
				else candidate.result(dispatch(study("would be valid"), study("invalid parent", ["not-a-record"])));
			};
			reject(await h.leader());
			const failure = await h.event("failure");
			expect(h.entries("pause")).toHaveLength(0);
			const correction = await h.leader();
			expect(correction.input).toContain(failure.agentId);
			if (cause === "unknown parent") expect(correction.input).toContain("not-a-record");
			reject(correction);
		}
		const pause = await h.event("pause");
		if (cause === "cost") {
			expect(pause.reason).toContain("Cost cap reached");
			expect(h.main.calls.some(c => c.context.tools?.some(t => t.name === "yield"))).toBe(false);
		}
		if (cause === "unknown parent") expect(pause.reason).toContain("not-a-record");
		expect(h.entries("launch").map(e => e.role)).toEqual(
			cause === "cost" ? ["research-leader"] : ["research-leader", "research-leader"],
		);
		expect(h.entries("decision")).toHaveLength(0);
		expect(h.entries("report")).toHaveLength(0);
		expect(h.clock.pending).toBe(0);
		expect(h.session.isResearchActive).toBe(false);
	},
	timeout,
);

it(
	"blocks goal and loop in both directions, including resume, without submitting the conflicting text",
	async () => {
		await using h = await open();
		expect(await h.modes.set({ mode: "goal", action: "enter", objective: "keep this goal" })).toMatchObject({
			ok: true,
		});
		await h.session.prompt(`/autoresearch ${question}`);
		expect(h.modes.getState().goal.status).toBe("active");
		expect(h.entries("start")).toHaveLength(0);
		expect(await h.modes.set({ mode: "goal", action: "drop" })).toMatchObject({ ok: true });
		await h.mode.handleLoopCommand();
		await h.session.prompt(`/autoresearch ${question}`);
		expect(h.modes.getState().loop.status).toBe("active");
		expect(h.entries("start")).toHaveLength(0);
		await h.mode.handleLoopCommand();
		expect(h.mainTurns()).toHaveLength(0);
		await h.start();
		const calls = h.mainTurns().length;
		expect(await h.mode.handleGoalModeCommand("set replace research")).toBe(false);
		expect(await h.mode.handleLoopCommand("repeat this")).toBeUndefined();
		expect(await h.mode.handlePlanModeCommand("plan this")).toBe(false);
		expect(await h.mode.handleVibeModeCommand("vibe this")).toBe(false);
		expect(await h.modes.set({ mode: "goal", action: "enter", objective: "replace research" })).toMatchObject({
			ok: false,
			code: "conflict",
		});
		expect(await h.modes.set({ mode: "loop", action: "enter" })).toMatchObject({ ok: false, code: "conflict" });
		expect(h.session.isResearchActive).toBe(true);
		await h.session.prompt("/autoresearch off");
		await h.mode.handleLoopCommand();
		await h.session.prompt("/autoresearch resume");
		expect(h.entries("resume")).toHaveLength(0);
		expect(h.modes.getState().loop.status).toBe("active");
		expect(h.mainTurns()).toHaveLength(calls);
		expect(h.clock.pending).toBe(0);
	},
	timeout,
);

it(
	"keeps a worker through a foreground abort and rejected switch; shows live details and restores the draft",
	async () => {
		await using h = await open();
		await h.turn("Before the project");
		const before = h.manager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant")!;
		await h.start();
		(await h.leader()).result(dispatch(study("PanelIntent", [], ["artifacts/panel"])));
		const work = await h.take("worker");
		const chat = h.turn("Tell me something unrelated", "hold");
		const foreground = await h.take("main");
		const interrupt = h.session.abort();
		await until(() => !!foreground.signal?.aborted, "foreground interrupt");
		foreground.reply({ stopReason: "aborted" });
		await Promise.all([chat, interrupt]);
		h.switchPolicy.refuse = true;
		expect(await h.session.newSession()).toBe(false);
		expect(work.signal?.aborted).toBe(false);
		expect(h.session.isResearchActive).toBe(true);
		h.mode.composer.setText("unsent draft");
		h.terminal.press("ctrl+x");
		await h.terminal.waitFor(rows => rows.some(row => row.includes("PanelIntent")));
		h.terminal.press("ctrl+shift+x");
		await h.terminal.waitFor(() => h.mode.shell.overlays.open());
		work.result(report("LedgerUpdate"));
		await h.terminal.waitFor(rows => rows.some(row => row.includes("LedgerUpdate")));
		expect(h.terminal.screen().join("\n")).toContain("LedgerUpdate");
		h.terminal.press("q");
		await h.terminal.waitFor(() => !h.mode.shell.overlays.open());
		expect(h.mode.composer.text()).toBe("unsent draft");
		h.terminal.press("ctrl+shift+x");
		await h.terminal.waitFor(() => h.mode.shell.overlays.open());
		h.terminal.press("escape");
		await h.terminal.waitFor(() => !h.mode.shell.overlays.open());
		expect(h.mode.composer.text()).toBe("unsent draft");
		expect(h.session.isResearchActive).toBe(true);
		await h.session.navigateTree(before.id, { summarize: false });
		expect(h.entries("start")).toHaveLength(0);
		expect(h.session.isResearchActive).toBe(false);
		expect(h.clock.pending).toBe(0);
	},
	timeout,
);

it(
	"holds a blocking question until Main finishes and never starts a notice turn",
	async () => {
		await using h = await open();
		await h.start();
		const leader = await h.leader();
		const chat = h.turn("Unrelated chat", "hold");
		const replying = await h.take("main");
		const calls = h.mainTurns().length;
		leader.result(decision("ask", { text: "Authorize independent sampling?" }));
		await h.event("pause");
		await h.manager.flush();
		expect(h.messages("research-notice")).toHaveLength(0);
		expect(replying.signal?.aborted).toBe(false);
		replying.reply({ content: ["Unrelated answer"] });
		await chat;
		await until(() => h.messages("research-notice").length === 1, "deferred question");
		expect(JSON.stringify(h.messages("research-notice"))).toContain("Authorize independent sampling?");
		expect(h.mainTurns()).toHaveLength(calls);
	},
	timeout,
);

for (const boundary of ["off", "switch", "close"] as const) {
	it.each(["briefing", "study", "claim"] as const)(
		`${boundary} retires %s without accepting a late result or restarting implicitly`,
		async phase => {
			await using h = await open();
			let held: Request | undefined;
			if (phase === "briefing") {
				await h.turn(`/autoresearch ${question}`, { content: ["Which split?"] });
				expect(h.entries("handoff")).toHaveLength(0);
				expect(h.clock.pending).toBe(0);
			} else {
				await h.start();
				const leader = await h.leader();
				if (phase === "study") {
					leader.result(dispatch(study("interrupted experiment")));
					held = await h.take("worker");
				} else {
					leader.result(finish(claim, h.entries("handoff")[0]!.id));
					held = await h.take("check");
				}
			}
			const file = h.session.sessionFile!;
			const prior = h.entries("launch").map(e => e.agentId);
			const stopped =
				boundary === "off"
					? h.session.prompt("/autoresearch off")
					: boundary === "switch"
						? h.session.newSession()
						: h.shutdown();
			if (held) {
				await until(() => !!held?.signal?.aborted, `cancel ${phase} on ${boundary}`);
				held.result(phase === "claim" ? review("accepted") : report("late report"));
			}
			await stopped;
			expect(h.session.isResearchActive).toBe(false);
			expect(h.clock.pending).toBe(0);
			if (boundary === "switch") {
				expect(h.entries("start")).toHaveLength(0);
				expect(h.messages("research-notice")).toHaveLength(0);
				expect(await h.session.switchSession(file, { keepModel: true })).toBe(true);
				expect(h.session.isResearchActive).toBe(false);
			}
			// A disposed manager releases its in-memory index. Inspect what a reopen actually sees.
			const journal = boundary === "close" ? await SessionManager.open(file) : h.manager;
			try {
				expect(h.entries("start", journal)[0]?.original).toBe(question);
				expect(h.entries("report", journal)).toHaveLength(0);
				expect(h.entries("review", journal)).toHaveLength(0);
				expect(h.entries("failure", journal)).toHaveLength(0);
				expect(h.entries("end", journal)).toHaveLength(0);
				expect(h.entries("launch", journal).map(e => e.agentId)).toEqual(prior);
			} finally {
				if (boundary === "close") await journal.close();
			}
			expect(h.clock.pending).toBe(0);
			if (boundary === "close") return;
			expect(h.session.getActiveToolNames()).not.toContain("research_control");
			const calls = h.mainTurns().length;
			if (phase === "briefing") await h.turn("/autoresearch resume", control("handoff", handoff));
			else await h.session.prompt("/autoresearch resume");
			const fresh = await h.leader();
			expect(h.entries("handoff")).toHaveLength(1);
			expect(h.entries("resume")).toHaveLength(1);
			expect(prior).not.toContain(h.entries("launch").at(-1)!.agentId);
			if (held) {
				expect(fresh.input).toContain(prior.at(-1)!);
				expect(h.mainTurns()).toHaveLength(calls);
			}
			fresh.result(decision("ask", { text: "May I open a new study?" }));
			await h.event("pause", boundary === "off" ? 2 : 1);
			expect(h.entries("launch")).toHaveLength(prior.length + 1);
		},
		timeout,
	);
}

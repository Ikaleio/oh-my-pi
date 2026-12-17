import { type } from "@oh-my-pi/omptype";
import type { ExtensionContext, ExtensionFactory } from "../extensibility/extensions";
import type { ToolSession } from "../tools/registry";
import type { AutoresearchDashboardRuntime } from "../ui/apps/autoresearch/model";
import { createDashboardController } from "./dashboard";
import { createFindingChannel } from "./findings";
import { address } from "./journal";
import { coordinator, handoff } from "./roles";
import { ResearchRuntime } from "./runtime";

const control = "research_control";
const usage = "Usage: /autoresearch <question> | off | resume | clear";
const commands = [
	{ label: "off", value: "off", description: "Pause research and cancel its jobs" },
	{ label: "resume", value: "resume", description: "Resume the paused project with a fresh Leader" },
	{ label: "clear", value: "clear", description: "Close the project, preserving records and files" },
];
const parameters = type({ action: '"handoff" | "hint" | "revise" | "stop"', "text?": "string" });

export function createAutoresearchExtension(session: ToolSession, settled: () => Promise<void>): ExtensionFactory {
	return api => {
		const dashboard = createDashboardController();
		let context: ExtensionContext | undefined;
		let pending: { generation: number; text: string } | undefined;
		let tools = Promise.resolve();
		let mainTurn: number | undefined;
		const findings = createFindingChannel(api, session, settled, () => context);
		const runtime: ResearchRuntime = new ResearchRuntime(session, {
			settled,
			changed() {
				redraw();
				findings.update(runtime.active ? runtime.project : undefined);
				if (!runtime.active && context?.hasUI)
					void syncTools().catch(error => context?.ui.notify(String(error), "error"));
			},
			invalidate() {
				findings.clear();
				pending = undefined;
				mainTurn = undefined;
				view.dashboardExpanded = false;
				if (context) dashboard.clear(context);
				dashboard.requestRender();
			},
			notice(text) {
				pending = { text, generation: runtime.generation };
				void deliver();
			},
		});
		session.research = runtime;
		const view: AutoresearchDashboardRuntime = {
			get project() {
				return runtime.project;
			},
			get error() {
				return runtime.error;
			},
			dashboardExpanded: false,
		};
		function redraw(): void {
			if (!context) return;
			dashboard.updateWidget(context, view);
			dashboard.requestRender();
		}
		async function deliver(): Promise<void> {
			const notice = pending;
			if (!notice) return;
			await settled();
			if (pending !== notice || runtime.generation !== notice.generation || !context?.isIdle()) return;
			pending = undefined;
			api.sendMessage(
				{ customType: "research-notice", content: notice.text, display: true },
				{ triggerTurn: false },
			);
		}
		// A slow tool refresh from a previous branch must not remove a new lease's tool.
		function syncTools(): Promise<void> {
			const generation = runtime.generation;
			const update = tools.then(async () => {
				if (generation !== runtime.generation || session.isDisposed?.()) return;
				const names = api.getActiveTools();
				if (names.includes(control) === runtime.active) return;
				await api.setActiveTools(runtime.active ? [...names, control] : names.filter(name => name !== control));
			});
			tools = update.catch(() => undefined);
			return update;
		}
		function assertAvailable(ctx: ExtensionContext): void {
			if (!session.getSessionFile() || !session.sessionManager)
				throw new Error("Autoresearch requires a saved session.");
			if (!session.asyncJobManager || !session.getAgentId?.() || !api.getActiveTools().includes("task")) {
				throw new Error("Autoresearch requires task support.");
			}
			for (const [name, mode] of Object.entries(ctx.sessionModes!.getState())) {
				if (mode.status !== "inactive") throw new Error(`Exit ${name} mode first.`);
			}
			session.costGate?.admit();
		}
		api.registerCommand("autoresearch", {
			description: "Research a question, inspect progress, pause, resume or clear the project.",
			getArgumentCompletions(prefix) {
				const results = commands.filter(item => item.value.startsWith(prefix.toLowerCase()));
				return results.length ? results : null;
			},
			async handler(args, ctx) {
				if (ctx.agent.kind !== "main" || ctx.mode !== "tui" || !ctx.hasUI || !ctx.sessionModes) {
					throw new Error("Autoresearch requires an interactive OMP session.");
				}
				context = ctx;
				const command = args.trim();
				if (/^clear\s/i.test(command)) return ctx.ui.notify("Use /autoresearch clear without flags.", "warning");
				if (runtime.error) return ctx.ui.notify(runtime.error, "error");
				if (!command) {
					if (!runtime.project) return ctx.ui.notify(usage, "info");
					return dashboard.showOverlay(ctx, view);
				}
				try {
					if (command === "off" || command === "clear") {
						if (command === "clear") await runtime.clear();
						else await runtime.pause("Paused by user");
						await tools;
						return;
					}
					assertAvailable(ctx);
					const activate = async () => {
						const generation = runtime.generation;
						assertAvailable(ctx);
						await syncTools();
						if (generation !== runtime.generation || !runtime.active) return;
						assertAvailable(ctx);
						if (runtime.project?.status === "briefing")
							await api.sendUserMessage(handoff(runtime.project.original));
					};
					if (command === "resume") await runtime.resume(activate);
					else await runtime.start(args, activate);
				} catch (error) {
					if (context === ctx) ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
				}
			},
		});
		api.registerTool({
			name: control,
			label: "Research control",
			description:
				"Hand off relevant context once; pass explicit user guidance, an exact revised question, or a stop request. Do not use for status questions.",
			defaultInactive: true,
			loadMode: "essential",
			parameters,
			async execute(_id, params, signal, _update, ctx) {
				if (
					signal?.aborted ||
					ctx.agent.kind !== "main" ||
					ctx.sessionManager.getSessionId() !== session.getSessionId?.() ||
					(mainTurn !== undefined && mainTurn !== runtime.generation)
				) {
					throw new Error("Research action unavailable in current state.");
				}
				await runtime.control(params.action, params.text);
				await tools;
				return { content: [{ type: "text", text: `Research ${params.action} recorded.` }], details: undefined };
			},
		});
		api.on("before_agent_start", (event, ctx) => {
			const p = runtime.project;
			if (!runtime.active || !p || ctx.agent.kind !== "main" || !p.entries.length) return;
			mainTurn = runtime.generation;
			const workspace = `${p.status}: ${address(p.lastDecision ?? p.entries[0])}`;
			const active = Array.from(
				p.active.values(),
				w => `${w.agentId} ${w.role}: ${p.study(w)?.intent ?? w.source}`,
			).join("\n");
			return { systemPrompt: [...(event.systemPrompt ?? []), coordinator(p.goal, workspace, active || "None")] };
		});
		api.on("agent_end", () => {
			if (pending) setImmediate(() => void deliver());
		});
		api.registerShortcut("ctrl+x", {
			description: "Toggle research dashboard",
			handler(ctx) {
				if (!runtime.project) return;
				context = ctx;
				view.dashboardExpanded = !view.dashboardExpanded;
				redraw();
			},
		});
		api.registerShortcut("ctrl+shift+x", {
			description: "Inspect research history",
			handler: ctx => dashboard.showOverlay(ctx, view),
		});
		async function restore(ctx: ExtensionContext): Promise<void> {
			if (!ctx.hasUI || ctx.mode !== "tui" || ctx.agent.kind !== "main") return;
			context = ctx;
			runtime.restore();
			if (runtime.error) ctx.ui.notify(runtime.error, "error");
			await tools;
		}
		api.on("session_start", (_event, ctx) => restore(ctx));
		api.on("session_switch", (_event, ctx) => restore(ctx));
		api.on("session_branch", (_event, ctx) => restore(ctx));
		api.on("session_tree", (_event, ctx) => restore(ctx));
		api.on("session_clear", async (_event, ctx) => {
			const restored = restore(ctx);
			await Promise.all([restored, runtime.contextCleared()]);
		});
		api.on("session_shutdown", () => {
			runtime.detach();
			context = undefined;
		});
	};
}

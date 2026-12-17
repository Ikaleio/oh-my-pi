import { describe, expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createNoOpUIContext } from "../src/extensibility/extensions/noop-ui-context";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions, noopContextActions, noopExtensionActions } from "./helpers/sdk-bare-session";
import { quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-research-prompt-", "test/autoresearch-before-agent-start", { jobs: true });

async function withRoot(restricted: boolean, run: (session: AgentSession) => Promise<void>) {
	const cwd = workspace.join("home", "work");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("mock", "test-key");
	const model = createMockModel({
		handler: () => {
			throw new Error("Unexpected model request");
		},
	});
	try {
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: workspace.join("home", ".omp", "agent"),
			sessionManager: SessionManager.create(cwd, workspace.join("artifacts")),
			asyncJobManager: workspace.manager,
			settings: quietWorkerSettings(),
			modelRegistry: new ModelRegistry(auth),
			model,
			cacheWarming: "off",
			rules: [],
			hasUI: true,
			toolNames: ["read", "task"],
			restrictToolNames: restricted,
		});
		try {
			await run(session);
			expect(model.calls).toHaveLength(0);
		} finally {
			await session.dispose();
		}
	} finally {
		auth.close();
	}
}

describe("autoresearch before_agent_start", () => {
	it("appends one coordinator block without flattening the upstream prompt, even when absent (#3665)", async () => {
		await withRoot(false, async session => {
			const runner = session.extensionRunner!;
			runner.initialize(
				{
					...noopExtensionActions(),
					getActiveTools: () => session.getEnabledToolNames(),
					setActiveTools: names => session.setActiveToolsByName(names),
				},
				{
					...noopContextActions(),
					sessionModes: {
						getState: () => ({
							plan: { status: "inactive" },
							vibe: { status: "inactive" },
							precise: { status: "inactive" },
							goal: { status: "inactive" },
							loop: { status: "inactive" },
						}),
						set: async () => {
							throw new Error("Research must not switch other modes");
						},
					},
				},
				undefined,
				createNoOpUIContext(() => false),
				"tui",
			);
			await runner.emit({ type: "session_start" });
			const command = runner.getCommand("autoresearch")!;
			// Older hosts can omit systemPrompt despite the current event type.
			const render = async (blocks?: string[]) =>
				(await runner.emitBeforeAgentStart("progress?", undefined, blocks as string[]))?.systemPrompt;
			const upstream = ["cached base policy", "user-specific constraints"];
			expect(await render(upstream)).toBeUndefined();
			expect(session.getEnabledToolNames()).not.toContain("research_control");
			const objective = "Explain the stripe artifacts without blurring fine lines";
			await command.handler(objective, runner.createCommandContext());
			expect(session.isResearchActive).toBe(true);
			expect(session.getEnabledToolNames()).toContain("research_control");
			const standalone = await render();
			expect(standalone).toEqual([expect.stringContaining(objective)]);
			expect(standalone![0]).toContain("research_control");
			expect(standalone![0]).toContain("local://research/");
			expect(await render(upstream)).toEqual(["cached base policy", "user-specific constraints", standalone![0]]);
			expect(upstream).toEqual(["cached base policy", "user-specific constraints"]);
			await command.handler("off", runner.createCommandContext());
			expect(await render(upstream)).toBeUndefined();
			expect(session.getEnabledToolNames()).not.toContain("research_control");
		});
	});

	it("does not expose the command, control tool or coordinator to restricted sessions", async () => {
		await withRoot(true, async session => {
			expect(session.extensionRunner?.getCommand("autoresearch")).toBeUndefined();
			expect(session.getAllToolNames()).not.toContain("research_control");
			expect(
				(await session.extensionRunner?.emitBeforeAgentStart("status", undefined, ["base"]))?.systemPrompt,
			).toBeUndefined();
		});
	});
});

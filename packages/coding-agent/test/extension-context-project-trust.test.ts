import { describe, expect, it } from "bun:test";
import { Settings } from "../src/config/settings";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import { trustProjects } from "./helpers/project-trust";

describe("ExtensionContext project trust compatibility", () => {
	it("reports project-local inputs as trusted in both the event and command contexts", () => {
		const runner = new ExtensionRunner(
			[],
			{} as never,
			"/project",
			{ getCwd: () => "/project" } as never,
			{} as never,
			undefined,
			Settings.isolated(trustProjects("/project")),
		);
		expect(runner.createContext().isProjectTrusted()).toBe(true);
		expect(runner.createCommandContext().isProjectTrusted()).toBe(true);
	});
});

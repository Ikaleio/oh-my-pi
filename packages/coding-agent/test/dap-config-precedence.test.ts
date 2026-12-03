import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAdapterConfigs } from "@oh-my-pi/pi-coding-agent/dap/config";
import type { DapAdapterConfig } from "@oh-my-pi/pi-coding-agent/dap/types";
import { bindTrustedProjects } from "./helpers/project-trust";

const ADAPTER = "omp-precedence-probe";

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("DAP config layering", () => {
	test("a cwd file overrides the project config dir field by field", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-dap-precedence-"));
		await Bun.write(
			path.join(tempDir, ".omp", "dap.yaml"),
			`${ADAPTER}:\n  command: project-cmd\n  args: [from-project]\n`,
		);
		await Bun.write(path.join(tempDir, "dap.json"), JSON.stringify({ [ADAPTER]: { command: "cwd-cmd" } }));

		const releaseTrust = bindTrustedProjects(tempDir);
		let adapter: DapAdapterConfig | undefined;
		try {
			adapter = getAdapterConfigs(tempDir)[ADAPTER];
		} finally {
			releaseTrust();
		}

		expect(adapter?.command).toBe("cwd-cmd");
		expect(adapter?.args).toEqual(["from-project"]);
	});
});

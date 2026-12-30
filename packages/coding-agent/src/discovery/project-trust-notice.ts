/**
 * Startup notice for an untrusted project (`workspace.trustedProjects`, see `config/project-trust.ts`)
 * whose own omp config discovery skipped: its `.omp/` directory, project-level MCP servers, and cwd `lsp.*` / `dap.*`.
 */
import * as os from "node:os";
import * as path from "node:path";
import {
	CONFIG_DIR_NAME,
	isProjectTrusted as projectInputsEnabled,
	MAIN_CONFIG_FILENAMES,
	normalizePathForComparison,
	pathIsWithinLexical,
} from "@oh-my-pi/pi-utils";
import { loadCapability } from "../capability";
import { findRepoRoot, readDirEntries } from "../capability/fs";
import { type MCPServer, mcpCapability } from "../capability/mcp";
import type { LoadContext } from "../capability/types";
import { isProjectTrusted } from "../config/project-trust";
import type { Settings } from "../config/settings";
import { cfgMcpEnableProjectConfig } from "../mcp/settings";
import { configFileNames } from "../utils/config-file-sources";
import { shortenPath } from "../utils/render-utils";
import { getProjectAncestorDirs } from "./builtin";

/** `.omp/` entries omp writes itself (plan autosave, `/ratchet` state); alone they are not project config. */
const STATE_ENTRIES: Record<string, true> = { plans: true, ratchet: true };

/** Nearest project `.omp/` (cwd up to the repo root) holding anything besides omp's own state. */
async function findProjectConfigDir(ctx: LoadContext): Promise<string | undefined> {
	for await (const { dir } of getProjectAncestorDirs(ctx)) {
		const configDir = path.join(dir, CONFIG_DIR_NAME);
		const entries = await readDirEntries(configDir);
		if (entries.some(entry => STATE_ENTRIES[entry.name] !== true)) return configDir;
	}
	return undefined;
}

/**
 * One-line warning naming what the untrusted project at `cwd` would have loaded and the setting
 * that trusts it; `undefined` when the project is trusted or has nothing to skip.
 */
export async function describeSkippedProjectConfig(cwd: string, settings: Settings): Promise<string | undefined> {
	// Explicit distrust forbids probing the checkout and can't be lifted by editing the allowlist.
	if (!projectInputsEnabled() || isProjectTrusted(cwd, settings)) return undefined;
	const repoRoot = await findRepoRoot(cwd);
	const home = os.homedir();
	// Probe as if trusted to name what the gate kept out; nothing here reaches the session.
	const configDir = await findProjectConfigDir({ cwd, home, repoRoot, projectTrusted: true });
	const mcpSources: string[] = [];
	if (cfgMcpEnableProjectConfig.get(settings)) {
		const { all } = await loadCapability<MCPServer>(mcpCapability.id, { cwd, projectTrusted: true });
		for (const server of all) {
			const source = server._source.path;
			if (server._source.level !== "project" || mcpSources.includes(source)) continue;
			if (configDir && pathIsWithinLexical(configDir, source)) continue;
			mcpSources.push(source);
		}
	}
	// Cwd `lsp.*` / `dap.*` (see `configFileSources`); in the home directory those are user config.
	const rootFiles: string[] = [];
	if (normalizePathForComparison(cwd) !== normalizePathForComparison(home)) {
		for (const name of ["lsp", "dap"].flatMap(configFileNames)) {
			const file = path.join(cwd, name);
			if (await Bun.file(file).exists()) rootFiles.push(file);
		}
	}
	if (!configDir && mcpSources.length === 0 && rootFiles.length === 0) return undefined;

	const skipped: string[] = [];
	if (configDir) skipped.push(`project config in ${shortenPath(configDir)}`);
	if (mcpSources.length > 0) skipped.push(`MCP servers from ${mcpSources.map(p => shortenPath(p)).join(", ")}`);
	if (rootFiles.length > 0) skipped.push(`LSP/DAP config ${rootFiles.map(p => shortenPath(p)).join(", ")}`);
	const root = shortenPath(repoRoot ?? path.resolve(cwd));
	const configPath = shortenPath(path.join(settings.getAgentDir(), MAIN_CONFIG_FILENAMES[0]));
	return `Untrusted project: skipped ${skipped.join(" and ")}. To load them, add ${JSON.stringify(root)} to workspace.trustedProjects in ${configPath}.`;
}

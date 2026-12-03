import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { boundSettings } from "../capability";
import { getConfigDirPaths } from "../config";
import { isProjectTrusted } from "../config/project-trust";
import { type ClaudePluginRoot, getPreloadedPluginRoots } from "../discovery/helpers";

/** Turns raw file content (from `filePath`) into a config, or `null` to skip the file. */
export type ConfigFileAdapter<T> = (content: string, filePath: string) => T | null;

/** One entry of a config stack; `read` yields `null` for unreadable or rejected files. */
export interface ConfigFileSource<T> {
	read(): T | null;
}

/**
 * Read one JSON/YAML config file through `adapt`. Reading, parsing and rejecting
 * all happen inside one guard so an unreadable, malformed, or irrelevant file is
 * skipped instead of thrown. `adapt` receives the raw content because the YAML/JSON
 * split lives with the config files that consume this walk, not here.
 */
export function readConfigFile<T>(filePath: string, adapt: ConfigFileAdapter<T>): T | null {
	try {
		const content = fs.readFileSync(filePath, "utf-8");
		return adapt(content, filePath);
	} catch {
		return null;
	}
}

export interface ConfigFileSourcesOptions<T> {
	/** Extra source emitted right after each plugin root's config files (e.g. its marketplace catalog). */
	pluginRootSource?: (root: ClaudePluginRoot) => ConfigFileSource<T>;
}

/** The file names a config base covers: `"lsp"` → `lsp.json`, `.lsp.json`, `lsp.yaml`, `.lsp.yaml`, `lsp.yml`, `.lsp.yml`. */
export function configFileNames(base: string): string[] {
	return [`${base}.json`, `.${base}.json`, `${base}.yaml`, `.${base}.yaml`, `${base}.yml`, `.${base}.yml`];
}

/**
 * Config sources for base name `base` (see {@link configFileNames}) in priority order: cwd files and project config
 * dirs (trusted projects only, see `workspace.trustedProjects`), user config dirs, plugin roots (plus
 * {@link ConfigFileSourcesOptions.pluginRootSource} per root), then home-directory files. Lowest priority comes last,
 * so callers merge over a reversed list.
 */
export function configFileSources<T>(
	base: string,
	cwd: string,
	adapt: ConfigFileAdapter<T>,
	options: ConfigFileSourcesOptions<T> = {},
): ConfigFileSource<T>[] {
	const filenames = configFileNames(base);
	const sources: ConfigFileSource<T>[] = [];
	const addDir = (dir: string): void => {
		for (const filename of filenames) {
			sources.push({ read: () => readConfigFile(path.join(dir, filename), adapt) });
		}
	};

	// An untrusted project's own config is not read: neither cwd `lsp.json`/`dap.json`-style files, which can name
	// commands to launch, nor its `.omp/`.
	const project = isProjectTrusted(cwd, boundSettings());
	if (project) addDir(cwd);
	for (const dir of getConfigDirPaths("", { user: false, project, cwd })) addDir(dir);

	for (const dir of getConfigDirPaths("", { user: true, project: false })) addDir(dir);

	for (const root of getPreloadedPluginRoots()) {
		addDir(root.path);
		const extra = options.pluginRootSource?.(root);
		if (extra) sources.push(extra);
	}

	addDir(os.homedir());

	return sources;
}

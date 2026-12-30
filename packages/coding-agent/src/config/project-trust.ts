/**
 * Project trust (`workspace.trustedProjects`). Repository-provided omp config — the project's
 * `.omp/` directory and project-level MCP servers from any source — loads only in a project the
 * user listed in their own config. The list is read from the operator layers (global config,
 * `--config` overlays, runtime overrides; see {@link Settings.grantAuthority}), never from a
 * project layer, so a repository cannot trust itself. `--untrusted-project` takes precedence
 * over the list and disables even project inputs that don't require an allowlisted directory.
 */
import * as path from "node:path";
import {
	expandTilde,
	isProjectTrusted as projectInputsEnabled,
	normalizePathForComparison,
	pathIsWithinLexical,
} from "@oh-my-pi/pi-utils";
import { cfgWorkspaceTrustedProjects } from "../session/context-settings";
import { operatorValue } from "./registry";
import type { Settings } from "./settings";

const NO_ROOTS: readonly string[] = [];

/** Symlinks resolved through the deepest existing ancestor, so a path compares the same before and after it exists. */
const COMPARE_OPTIONS = { throughMissing: true } as const;

/**
 * Comparable trusted roots of a `workspace.trustedProjects` value: `~` expanded and symlinks
 * resolved. Non-string and relative entries are ignored.
 */
export function trustedProjectRoots(entries: unknown): readonly string[] {
	if (!Array.isArray(entries) || entries.length === 0) return NO_ROOTS;
	const roots: string[] = [];
	for (const entry of entries) {
		if (typeof entry !== "string") continue;
		const expanded = expandTilde(entry.trim());
		if (expanded && path.isAbsolute(expanded)) roots.push(normalizePathForComparison(expanded, COMPARE_OPTIONS));
	}
	return roots;
}

/** `workspace.trustedProjects` from the operator layers only, as {@link trustedProjectRoots}. */
export const cfgTrustedProjectRoots = operatorValue(cfgWorkspaceTrustedProjects).map(trustedProjectRoots);

/** Whether `cwd` is one of `roots` (from {@link trustedProjectRoots}) or lies below one. */
export function isTrustedProjectDir(cwd: string, roots: readonly string[]): boolean {
	if (roots.length === 0) return false;
	const candidate = normalizePathForComparison(cwd, COMPARE_OPTIONS);
	return roots.some(root => pathIsWithinLexical(root, candidate));
}

/**
 * Whether the project at `cwd` may load its own omp config under `settings`. Without settings
 * (nothing bound, e.g. a bare SDK load) every project is untrusted.
 */
export function isProjectTrusted(cwd: string, settings: Settings | undefined): boolean {
	return (
		projectInputsEnabled() && settings !== undefined && isTrustedProjectDir(cwd, cfgTrustedProjectRoots.get(settings))
	);
}

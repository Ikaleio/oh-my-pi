import { getAgentDir } from "./dirs";

/** Inherited by child processes, so a nested omp or a worker cannot regain trust. */
const UNTRUSTED_PROJECT_ENV = "OMP_UNTRUSTED_PROJECT";

/**
 * Process-wide gate for project inputs (`--untrusted-project`). False excludes all project
 * inputs; true still leaves native config and server definitions subject to the coding
 * agent's `workspace.trustedProjects` policy.
 */
export function isProjectTrusted(): boolean {
	return process.env[UNTRUSTED_PROJECT_ENV] !== "1";
}

/**
 * What relative paths in user-level configuration resolve against: `cwd`, or the agent
 * directory in an untrusted project, whose files such a path would otherwise name.
 */
export function configBaseDir(cwd: string): string {
	return isProjectTrusted() ? cwd : getAgentDir();
}

/** Withdraw trust for this process and its children; nothing grants it back. */
export function distrustProject(): void {
	process.env[UNTRUSTED_PROJECT_ENV] = "1";
}

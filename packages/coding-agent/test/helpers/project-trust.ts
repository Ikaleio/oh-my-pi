import { initializeWithSettings } from "@oh-my-pi/pi-coding-agent/discovery";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

/**
 * Runtime-override entry trusting `dirs` (`workspace.trustedProjects`), so their project `.omp/`
 * config and project MCP servers load. Spread into `Settings.isolated()` or `overrides`.
 */
export function trustProjects(...dirs: string[]): { "workspace.trustedProjects": string[] } {
	return { "workspace.trustedProjects": dirs };
}

/**
 * Binds settings trusting `dirs` to capability discovery, for loads that run outside a session
 * (nothing else bound). Returns the release; a session binding its own settings takes over.
 */
export function bindTrustedProjects(...dirs: string[]): () => void {
	return initializeWithSettings(Settings.isolated(trustProjects(...dirs)));
}

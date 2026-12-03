/**
 * Approval for the per-call `model` selector on task items, eval `agent()` and
 * `workpool()`.
 *
 * A model-facing selector may only pick a chat model the operator already
 * names: a configured chat role's value, the selected agent's own frontmatter
 * model (only when that agent is bundled or user-level), or the parent's live
 * model. Glob values route roles as usual but never grant. Grants come from
 * {@link Settings.grantAuthority}, which
 * leaves out project settings: a repository's files are writable by the agent,
 * so they and subagent-injected settings can only narrow the result (allowlist,
 * disabled agents). Catalog membership, credentials, built-in role defaults,
 * project agent frontmatter, other agents' frontmatter and saved transcripts
 * grant nothing. `task.perCallModelAllow`, when set, narrows the result to the
 * exact models it lists.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { AgentSource } from "./task-details";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "../config/model-selector";
import type { ModelRegistry } from "../config/model-registry";
import {
	findOpenRouterRouteVariant,
	formatModelString,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	type ModelMatchPreferences,
	normalizeModelPatternList,
	resolveExplicitModelRole,
	resolveModelOverride,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { isKindRole } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { cfgTaskDisabledAgents, cfgTaskPerCallModelAllow } from "./settings";

/** A per-call model request could not be dispatched or restored. */
export class PerCallModelError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PerCallModelError";
	}
}

/** The per-call model is not an available chat model, so no grant applies. */
export class PerCallModelUnavailableError extends PerCallModelError {
	constructor(message: string) {
		super(message);
		this.name = "PerCallModelUnavailableError";
	}
}

/**
 * Inputs that grant per-call models; nothing here is persisted as a grant. `settings` is read live,
 * so configuration changes apply to the next request: its grant authority grants, while its own
 * merged view (project and subagent-injected layers included) can only narrow. Spawn snapshots the
 * agent, parent model and match preferences; cold revival snapshots the agent and preferences but
 * reads the live parent on each request.
 */
export interface PerCallModelGrants {
	settings: Settings;
	agentName: string;
	agentSource?: AgentSource;
	/** The selected agent's frontmatter `model`. */
	agentModel?: string | string[];
	/** The selected agent is no longer discovered (cold revival): its frontmatter grants nothing. */
	agentRemoved?: boolean;
	/** The parent's model at spawn, or its live model on each cold-revival request, including any `@upstream` pin. */
	parentModelPattern?: string;
	/** Spawn-time selector preferences; unrelated later model usage cannot change a grant. */
	matchPreferences?: ModelMatchPreferences;
}

type ApprovalRegistry = Pick<ModelRegistry, "getAll" | "getAvailable">;

/**
 * The one model an exact entry names: a literal catalog id wins over a `:level`
 * split, and an `@upstream` pin stays part of the identity. Undefined when the
 * entry is not an exact selector in the full catalog, including unavailable models.
 */
function exactIdentity(entry: string, catalog: Model<Api>[]): string | undefined {
	const model = resolveModelOverride([entry], { getAvailable: () => catalog }, undefined, { exactOnly: true }).model;
	return model ? formatModelStringWithRouting(model) : undefined;
}

/** A parent only grants a route that an exact selector can represent without discarding routing policy. */
export function parentModelGrantPattern(model: Model<Api>): string | undefined {
	const selector = formatModelStringWithRouting(model);
	const compat = model.compat;
	if (!compat || typeof compat !== "object") return selector;
	for (const key of ["openRouterRouting", "vercelGatewayRouting"] as const) {
		const routing: unknown = (compat as Readonly<Record<string, unknown>>)[key];
		if (routing === undefined) continue;
		if (
			!routing ||
			typeof routing !== "object" ||
			Object.keys(routing).length !== 1 ||
			!("only" in routing) ||
			!Array.isArray(routing.only) ||
			routing.only.length !== 1 ||
			typeof routing.only[0] !== "string" ||
			!routing.only[0] ||
			selector !== `${formatModelString(model)}@${routing.only[0]}`
		) {
			return undefined;
		}
	}
	return selector;
}

/** Operator-owned grant selectors, with bare role values resolved to exact selectors when a registry is supplied. */
export interface PerCallModelAdvertisement {
	roles: { role: string; patterns: string[] }[];
	allowlist: string[];
	/** The allowlist comes from the operator's layers and approves exactly the models it lists. */
	allowlistGrants: boolean;
	/**
	 * True when the caller's live model cannot be written as one selector, or a non-empty allowlist does not list it,
	 * so the own-model clause would name a model dispatch refuses.
	 */
	parentModelWithheld: boolean;
}

/**
 * Operator-configured selectors that grant a per-call model. Role aliases are
 * skipped rather than expanded: a configured role's value is a grant of its
 * own, and an unconfigured role would only route through built-in defaults.
 */
function modelGrantPatterns(source: string | string[] | undefined, settings: Settings): string[] {
	const patterns = new Set<string>();
	for (const pattern of normalizeModelPatternList(source)) {
		const bare = pattern.toLowerCase();
		if (bare === "default" || bare === "inherit" || resolveExplicitModelRole(pattern, settings)) continue;
		patterns.add(pattern);
	}
	return [...patterns];
}

function configuredRoleGrantPatterns(settings: Settings): PerCallModelAdvertisement["roles"] {
	return Object.entries(settings.getModelRoles()).flatMap(([role, value]) => {
		if (isKindRole(role)) return [];
		const patterns = modelGrantPatterns(value, settings);
		return patterns.length > 0 ? [{ role, patterns }] : [];
	});
}

/**
 * The allowlist compares canonical identities literally, except entries with `*`/`?`, which match as
 * `Bun.Glob` patterns (e.g. `ikaleio/*`); it never resolves or case-folds entries.
 */
function allowlistAdmitsIdentity(allow: string[], identity: string): boolean {
	return (
		allow.length === 0 ||
		allow.some(entry => {
			const trimmed = entry.trim();
			return /[*?]/.test(trimmed) ? new Bun.Glob(trimmed).match(identity) : trimmed === identity;
		})
	);
}

/**
 * The operator's allowlist and the live one, which includes project and subagent-injected layers.
 * A model must satisfy both, so a project list can narrow the operator's but never replace it.
 */
function perCallAllowlists(settings: Settings): [operator: string[], live: string[]] {
	return [cfgTaskPerCallModelAllow.get(settings.grantAuthority()), cfgTaskPerCallModelAllow.get(settings)];
}

function allowlistsAdmitIdentity(allowlists: string[][], identity: string): boolean {
	return allowlists.every(allow => allowlistAdmitsIdentity(allow, identity));
}

/** A non-exact role value resolves by the same preferences for approval and advertisement. */
function resolveGrantPattern(
	pattern: string,
	chat: Model<Api>[],
	catalog: Model<Api>[],
	matchPreferences?: ModelMatchPreferences,
) {
	const knownLiteralId = catalog.some(candidate => candidate.id === pattern);
	const candidates = knownLiteralId ? chat.filter(candidate => candidate.id === pattern) : chat;
	return resolveModelRoleValue(pattern, candidates, { matchPreferences });
}

/**
 * Inputs a cached approval result was computed from: the operator view, the live settings
 * revision, and the catalog snapshot (absent when the computation never read the catalog).
 */
interface ApprovalCacheKey {
	authority: Settings;
	revision: number;
	catalog?: Model<Api>[];
}

function isCurrent(cached: ApprovalCacheKey | undefined, settings: Settings, registry?: ApprovalRegistry): boolean {
	return (
		cached !== undefined &&
		cached.authority === settings.grantAuthority() &&
		cached.revision === settings.revision &&
		(cached.catalog === undefined || cached.catalog === registry?.getAll())
	);
}

type AdvertisedGrants = Omit<PerCallModelAdvertisement, "parentModelWithheld"> & { allowlists: string[][] };

/**
 * Whether startup prompt metadata must resolve a bare operator-granted model, or expand an operator
 * allowlist glob, against the catalog.
 */
export function modelGrantAdvertisementNeedsCatalog(settings: Settings): boolean {
	const authority = settings.grantAuthority();
	return (
		cfgTaskPerCallModelAllow.get(authority).some(entry => /[*?]/.test(entry)) ||
		configuredRoleGrantPatterns(authority).some(({ patterns }) =>
			patterns.some(pattern => !/[*?]/.test(pattern) && !pattern.includes("/")),
		)
	);
}

const advertisementCache = new WeakMap<Settings, ApprovalCacheKey & AdvertisedGrants>();

/**
 * Each granting role value as a selector a caller can send; globs never grant, so they are skipped.
 * Provider-qualified values are shown as written (compared to the allowlists
 * without a `:level`), so rendering never composes the full catalog; a bare value needs the registry
 * to name its provider.
 */
function advertisedGrants(
	settings: Settings,
	registry: ApprovalRegistry | undefined,
): ApprovalCacheKey & AdvertisedGrants {
	const authority = settings.grantAuthority();
	const allowlists = perCallAllowlists(settings);
	const [operatorAllow, liveAllow] = allowlists;
	let models: { chat: Model<Api>[]; catalog: Model<Api>[]; preferences: ModelMatchPreferences } | undefined;
	const advertise = (pattern: string): string | undefined => {
		if (/[*?]/.test(pattern)) return undefined;
		if (pattern.includes("/")) {
			const base = splitThinkingSuffix(pattern, -1, MAX_THINKING_SUFFIX_OPTIONS).base;
			return allowlistsAdmitIdentity(allowlists, base) || allowlistsAdmitIdentity(allowlists, pattern)
				? pattern
				: undefined;
		}
		if (!registry) return undefined;
		models ??= {
			chat: registry.getAvailable("chat"),
			catalog: registry.getAll(),
			preferences: getModelMatchPreferences(authority),
		};
		const resolved = resolveGrantPattern(pattern, models.chat, models.catalog, models.preferences);
		if (!resolved.model) return undefined;
		const identity = formatModelStringWithRouting(resolved.model);
		if (!allowlistsAdmitIdentity(allowlists, identity)) return undefined;
		return resolved.explicitThinkingLevel && resolved.thinkingLevel
			? `${identity}:${resolved.thinkingLevel}`
			: identity;
	};
	const roles = configuredRoleGrantPatterns(authority).flatMap(({ role, patterns }) => {
		const selectors = [...new Set(patterns.map(advertise).filter(selector => selector !== undefined))];
		return selectors.length > 0 ? [{ role, patterns: selectors }] : [];
	});
	const allowEntries = [...new Set((operatorAllow.length > 0 ? operatorAllow : liveAllow).map(entry => entry.trim()))];
	// A glob is no selector a caller can send, so it is listed as the available chat models it matches.
	const allowlist = allowEntries.flatMap(entry => {
		if (!/[*?]/.test(entry) || !registry) return [entry];
		models ??= {
			chat: registry.getAvailable("chat"),
			catalog: registry.getAll(),
			preferences: getModelMatchPreferences(authority),
		};
		const glob = new Bun.Glob(entry);
		return models.chat.map(formatModelStringWithRouting).filter(identity => glob.match(identity));
	});
	return {
		authority,
		revision: settings.revision,
		catalog: models?.catalog,
		roles,
		allowlist: [...new Set(allowlist)].filter(entry => allowlistsAdmitIdentity(allowlists, entry)),
		allowlistGrants: operatorAllow.length > 0,
		allowlists,
	};
}

/**
 * Prompt data: only operator-owned settings grant; they and the live (project or subagent-injected)
 * settings narrow the advertised selectors. Reused until the settings or catalog change.
 */
export function getPerCallModelAdvertisement(
	settings: Settings,
	parentModel?: Model<Api>,
	registry?: ApprovalRegistry,
): PerCallModelAdvertisement {
	let grants = advertisementCache.get(settings);
	if (!grants || !isCurrent(grants, settings, registry)) {
		grants = advertisedGrants(settings, registry);
		advertisementCache.set(settings, grants);
	}
	const parentPattern = parentModel && parentModelGrantPattern(parentModel);
	return {
		roles: grants.roles,
		allowlist: grants.allowlist,
		allowlistGrants: grants.allowlistGrants,
		// Same literal comparison dispatch applies to the allowlist.
		parentModelWithheld:
			parentModel !== undefined &&
			(parentPattern === undefined || !allowlistsAdmitIdentity(grants.allowlists, parentPattern)),
	};
}

function perCallModelGrantPatterns(grants: PerCallModelGrants): string[] {
	const settings = grants.settings.grantAuthority();
	const { agentName } = grants;
	// Live settings can disable an agent the operator left enabled, never the reverse.
	const trustedAgent =
		(grants.agentSource === "bundled" || grants.agentSource === "user") &&
		!grants.agentRemoved &&
		!cfgTaskDisabledAgents.get(settings).includes(agentName) &&
		!cfgTaskDisabledAgents.get(grants.settings).includes(agentName);
	return [
		...new Set([
			...configuredRoleGrantPatterns(settings).flatMap(({ patterns }) => patterns),
			...modelGrantPatterns(trustedAgent ? grants.agentModel : undefined, settings),
			...modelGrantPatterns(grants.parentModelPattern, settings),
		]),
	];
}

/** Whether the configuration grants this model; the caller has already checked chat availability. */
function computeGranted(
	target: string,
	grants: PerCallModelGrants,
	chat: Model<Api>[],
	catalog: Model<Api>[],
): boolean {
	const allowlists = perCallAllowlists(grants.settings);
	if (!allowlistsAdmitIdentity(allowlists, target)) return false;
	// The operator's own allowlist grants what it names (e.g. `ikaleio/*` opens a whole gateway);
	// project and subagent-injected lists can still only narrow it, as checked above.
	if (allowlists[0].length > 0) return true;
	return perCallModelGrantPatterns(grants).some(pattern => {
		// Full-catalog literals win even when unavailable, so :low and [1m] never broaden a grant.
		const exact = exactIdentity(pattern, catalog);
		if (exact !== undefined) return exact === target;
		// A glob routes the role but never grants: the operator must name each per-call model.
		if (/[*?]/.test(pattern)) return false;
		const resolved = resolveGrantPattern(pattern, chat, catalog, grants.matchPreferences).model;
		return resolved !== undefined && formatModelStringWithRouting(resolved) === target;
	});
}

/**
 * Decisions per grants object for models found available, reused until the settings (including
 * disabled providers) or the catalog change. Like the spawn-time match preferences, a fuzzy role
 * value keeps its resolution meanwhile; a credential removed later fails the request itself.
 */
const decisionCache = new WeakMap<
	PerCallModelGrants,
	ApprovalCacheKey & { catalog: Model<Api>[]; decisions: Map<string, boolean> }
>();

/** Throw {@link PerCallModelError} unless `model` is an available chat model the configuration approves. */
export function assertPerCallModelApproved(
	model: Model<Api>,
	grants: PerCallModelGrants,
	registry: ApprovalRegistry,
): void {
	const target = formatModelStringWithRouting(model);
	let cache = decisionCache.get(grants);
	if (!cache || !isCurrent(cache, grants.settings, registry)) {
		cache = {
			authority: grants.settings.grantAuthority(),
			revision: grants.settings.revision,
			catalog: registry.getAll(),
			decisions: new Map(),
		};
		decisionCache.set(grants, cache);
	}
	let granted = cache.decisions.get(target);
	if (granted === undefined) {
		const chat = registry.getAvailable("chat");
		// Unavailability is never cached: a login can make the model available without a settings change.
		if (
			!chat.some(candidate => candidate.provider === model.provider && candidate.id === model.id) &&
			!findOpenRouterRouteVariant(formatModelString(model), chat)
		) {
			throw new PerCallModelUnavailableError(`Per-call model ${target} is not an available chat model.`);
		}
		granted = computeGranted(target, grants, chat, cache.catalog);
		cache.decisions.set(target, granted);
	}
	if (granted) return;
	const [operatorAllow, liveAllow] = perCallAllowlists(grants.settings);
	const allowGuidance =
		operatorAllow.length > 0
			? " Only models task.perCallModelAllow matches are approved."
			: liveAllow.length > 0
				? " It must also be listed in task.perCallModelAllow."
				: "";
	throw new PerCallModelError(
		`Per-call model ${target} is not approved for agent "${grants.agentName}": use a model named by a chat role configured outside project settings, the selected agent's own frontmatter (bundled or user-level agents only), or the parent's model.${allowGuidance} Catalog or credentials alone do not approve a model.`,
	);
}

/**
 * Expand a bare `model-id[:level]` per-call selector to the exact selector of the one approved,
 * available chat model carrying that id. A literal id wins over a `:level` split, as in
 * {@link exactIdentity}. No carrier, an unapproved one, or several approved ones throw instead
 * of picking, so a bare id never routes a spawn to a model the caller could not have named exactly.
 */
export function resolveBarePerCallModel(
	selector: string,
	grants: PerCallModelGrants,
	registry: ApprovalRegistry,
): string {
	const chat = registry.getAvailable("chat");
	const carriers = (id: string) => chat.filter(model => model.id.toLowerCase() === id.toLowerCase());
	let id = selector;
	let level: string | undefined;
	let candidates = carriers(id);
	if (candidates.length === 0) {
		const split = splitThinkingSuffix(selector, -1, MAX_THINKING_SUFFIX_OPTIONS);
		if (split.level) {
			id = split.base;
			level = split.level;
			candidates = carriers(id);
		}
	}
	if (candidates.length === 0) {
		throw new PerCallModelUnavailableError(
			`No available chat model has id ${JSON.stringify(id)}. Use an exact provider/model-id selector.`,
		);
	}
	const approved: Model<Api>[] = [];
	let refusal: PerCallModelError | undefined;
	for (const model of candidates) {
		try {
			assertPerCallModelApproved(model, grants, registry);
			approved.push(model);
		} catch (error) {
			if (!(error instanceof PerCallModelError)) throw error;
			refusal ??= error;
		}
	}
	if (refusal && approved.length === 0) throw refusal;
	const choices = approved.map(formatModelStringWithRouting);
	if (choices.length > 1) {
		throw new PerCallModelError(
			`Model id ${JSON.stringify(id)} is served by ${choices.length} approved models; use one exact selector: ${choices.join(", ")}.`,
		);
	}
	return level ? `${choices[0]}:${level}` : choices[0];
}

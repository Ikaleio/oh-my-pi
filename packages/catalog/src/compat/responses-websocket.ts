import type { Model } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

/**
 * Gate standard Responses on the endpoint capability and the caller's opt-in.
 * A gateway can declare support without inheriting another provider's rules.
 */
export function resolveResponsesWebSocketPreference(model: Model, requestPreference?: boolean): boolean {
	if (model.api !== "openai-responses") return false;
	if (requestPreference === false || model.preferWebsockets === false) return false;
	if (requestPreference !== true && model.preferWebsockets !== true) return false;
	const support = model.compat && "supportsWebsockets" in model.compat ? model.compat.supportsWebsockets : undefined;
	return (support ?? resolveCatalogPolicy(model).supportsWebsockets) === true;
}

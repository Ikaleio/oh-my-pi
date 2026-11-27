import { classifyModel } from "../compat/taxonomy";

export type Dialect =
	| "glm"
	| "hermes"
	| "kimi"
	| "xml"
	| "anthropic"
	| "deepseek"
	| "harmony"
	| "qwen3"
	| "gemini"
	| "gemma"
	| "minimax";

export const FALLBACK_DIALECT: Dialect = "xml";

/**
 * Reasoning idioms a model can leak into its visible text channel:
 * - `none`: reasoning only ever arrives structured (Claude thinking blocks, OpenAI reasoning items), so a
 *   literal `<think>` or thinking fence in visible text is content the model wrote;
 * - `fence`: reasoning arrives as structured thought parts, but the model can leak its ` ```thinking ` fence
 *   (Gemini); it never emits `<think>`-style tags;
 * - `all`: inline-reasoning chat templates (DeepSeek, Qwen, GLM, Kimi, MiniMax, Gemma, gpt-oss) and unknown models.
 */
export type LeakedReasoningIdioms = "none" | "fence" | "all";

/**
 * Which reasoning idioms a model class can leak into visible text. Leaking is a property of the model's chat
 * template, not of the endpoint serving it, so text-channel healers key on this rather than on the host: a
 * gateway relaying Claude, GPT, or Gemini passes their structured reasoning through unchanged.
 */
export function leakedReasoningIdioms(modelClass: string): LeakedReasoningIdioms {
	switch (modelClass) {
		case "anthropic":
		case "openai":
			return "none";
		case "gemini":
			return "fence";
		default:
			return "all";
	}
}

export function preferredDialect(modelId: string): Dialect {
	switch (classifyModel("", modelId, { lenient: true }).class) {
		case "anthropic":
			return "anthropic";
		case "glm":
			return "glm";
		case "gemini":
			return "gemini";
		case "gemma":
			return "gemma";
		case "kimi":
			return "kimi";
		case "qwen":
			return "qwen3";
		case "deepseek":
			return "deepseek";
		case "minimax":
			return "minimax";
		case "openai":
		case "gpt-oss":
			return "harmony";
		default:
			return FALLBACK_DIALECT;
	}
}

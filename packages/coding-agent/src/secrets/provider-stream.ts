import { type AssistantMessage, type AssistantMessageEvent, type ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	clearStreamingPartialJson,
	copyCursorExecResolved,
	getStreamingPartialJson,
	setStreamingPartialJson,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { parseReasoningDetailsSignature } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import {
	isRecord,
	parseStreamingJsonThrottled,
	STREAMING_JSON_PARSE_MIN_GROWTH,
	tryParseJson,
} from "@oh-my-pi/pi-utils";
import { CostCapError } from "../session/cost-gate";
import { obfuscateMessages, transformAssistantReplayText, transformNativeReplayText } from "./message-transform";
import type { JsonValue, SecretObfuscator } from "./obfuscator";
import { mapJsonStrings } from "./placeholder-scan";
import { JsonToolArgsStream } from "./tool-args-stream";
import { canonicalizeSecretWireReferences } from "./wire-aliases";

type Block = AssistantMessage["content"][number];
type DeltaEvent = Extract<AssistantMessageEvent, { delta: string }>;

const projectedStreams = new WeakSet<AssistantMessageEventStream>();

/** Mask a transport rejection without forwarding its potentially raw stack, body or cause. */
export function obfuscateProviderError(obfuscator: SecretObfuscator | undefined, error: unknown): unknown {
	// A local refusal never reached the provider; callers consume its typed budget data.
	if (!obfuscator?.obfuscates() || error instanceof CostCapError) return error;
	const message =
		typeof error === "string"
			? error
			: typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
				? error.message
				: "Provider stream failed";
	const projected = new Error(obfuscator.obfuscate(message));
	if (error instanceof Error) projected.name = obfuscator.obfuscate(error.name);
	const status = AIError.status(error);
	if (status !== undefined) Object.assign(projected, { status });
	return AIError.attach(projected, AIError.classify(error));
}

/** Redact provider content before it crosses into agent events, tools, or history. */
export function obfuscateProviderStream(
	obfuscator: SecretObfuscator | undefined,
	inner: AssistantMessageEventStream,
	canonicalize?: (text: string) => string,
): AssistantMessageEventStream {
	if (!obfuscator?.obfuscates() || projectedStreams.has(inner)) return inner;
	const out = new AssistantMessageEventStream();
	projectedStreams.add(out);
	out.forwardLocalWorkFrom(inner);
	const projector = new StreamProjector(obfuscator, out, canonicalize);
	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type === "done") {
					out.push({ ...event, message: projector.finish(event.message) });
					return;
				}
				if (event.type === "error") {
					out.push({ ...event, error: projector.finish(event.error) });
					return;
				}
				projector.push(event);
			}
			out.end(projector.finish(await inner.result()));
		} catch (error) {
			out.fail(obfuscator.withOutputRedaction(() => obfuscateProviderError(obfuscator, error)));
		} finally {
			out.forwardLocalWorkFrom(undefined);
		}
	})();
	return out;
}

/** An open text or thinking block: the redacted text already shown, and the raw text still held. */
interface OpenText {
	shown: string;
	held: string;
}

interface OpenTool extends OpenText {
	json: JsonToolArgsStream | undefined;
	args: Record<string, unknown>;
	parsedLen: number;
}

/**
 * A raw delta or growing partial can split a literal, a regex match (including
 * lookaround), or a JSON escape. Project text and decoded argument values up to
 * the last safe cut ({@link SecretObfuscator.streamablePrefixEnd}), then flush
 * any appendable remainder at the block end. Raw provider partials never escape.
 */
class StreamProjector {
	readonly #complete = new Map<number, Block>();
	readonly #pending = new Map<number, DeltaEvent["type"]>();
	readonly #open = new Map<number, OpenText>();
	readonly #tools = new Map<number, OpenTool>();
	#lastIndex = -1;

	constructor(
		readonly obfuscator: SecretObfuscator,
		readonly out: AssistantMessageEventStream,
		readonly canonicalize?: (text: string) => string,
	) {}

	push(event: Extract<AssistantMessageEvent, { partial: AssistantMessage }>): void {
		if (event.type === "start") {
			this.#complete.clear();
			this.#pending.clear();
			this.#open.clear();
			this.#tools.clear();
			this.#lastIndex = -1;
			this.out.push({ ...event, partial: this.#partial(event.partial) });
			return;
		}
		const { contentIndex, partial } = event;
		this.#lastIndex = Math.max(this.#lastIndex, contentIndex);
		const source = partial.content[contentIndex];
		switch (event.type) {
			case "text_delta":
			case "thinking_delta": {
				this.#pending.set(contentIndex, event.type);
				const delta = this.#release(contentIndex, event.delta);
				if (delta) this.out.push({ ...event, delta, partial: this.#partial(partial) });
				return;
			}
			case "toolcall_delta": {
				if (source?.type !== "toolCall" || this.#complete.has(contentIndex)) return;
				this.#pending.set(contentIndex, event.type);
				const delta = this.#releaseTool(contentIndex, source, event.delta);
				if (delta) this.out.push({ ...event, delta, partial: this.#partial(partial) });
				return;
			}
			case "text_start":
			case "thinking_start":
			case "toolcall_start":
				this.out.push({ ...event, partial: this.#partial(partial) });
				return;
			case "text_end": {
				const view = this.#completeBlock(partial, contentIndex, {
					...(source?.type === "text" ? source : undefined),
					type: "text",
					text: event.content,
				});
				const block = view.content[contentIndex] as Extract<Block, { type: "text" }>;
				this.out.push({ ...event, content: block.text, partial: view });
				return;
			}
			case "thinking_end": {
				const view = this.#completeBlock(partial, contentIndex, {
					...(source?.type === "thinking" ? source : undefined),
					type: "thinking",
					thinking: event.content,
				});
				const block = view.content[contentIndex] as Extract<Block, { type: "thinking" }>;
				this.out.push({ ...event, content: block.thinking, partial: view });
				return;
			}
			case "toolcall_end": {
				const view = this.#completeBlock(partial, contentIndex, { ...event.toolCall });
				this.#tools.delete(contentIndex);
				this.out.push({ ...event, toolCall: view.content[contentIndex] as ToolCall, partial: view });
				return;
			}
			case "image_end": {
				const view = this.#completeBlock(partial, contentIndex, event.content);
				this.out.push({ ...event, content: view.content[contentIndex] as typeof event.content, partial: view });
			}
		}
	}

	/** Add `delta` to an open block and return the redacted text that can be shown now. */
	#release(index: number, delta: string): string {
		let open = this.#open.get(index);
		if (open === undefined) this.#open.set(index, (open = { shown: "", held: "" }));
		const { shown, held } = this.obfuscator.withOutputRedaction(() => this.#redactPrefix(open.held + delta, false));
		open.held = held;
		open.shown += shown;
		return shown;
	}

	#redactPrefix = (text: string, complete: boolean): OpenText => {
		// String escapes may decode a surrogate pair across deltas. Don't
		// serialize the high half as a lone surrogate before its low half arrives.
		const last = text.charCodeAt(text.length - 1);
		const stable = !complete && last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
		const end = complete ? text.length : this.obfuscator.streamablePrefixEnd(stable);
		if (end === 0) return { shown: "", held: text };
		return { shown: maskReplayText(this.obfuscator, text.slice(0, end), this.canonicalize), held: text.slice(end) };
	};

	#releaseTool(index: number, call: ToolCall, delta: string): string {
		let tool = this.#tools.get(index);
		if (tool === undefined) {
			tool = {
				json: call.customWireName === undefined ? new JsonToolArgsStream() : undefined,
				shown: "",
				held: "",
				args: {},
				parsedLen: 0,
			};
			this.#tools.set(index, tool);
		}
		const open = tool;
		const shown = this.obfuscator.withOutputRedaction(() => {
			if (open.json) return open.json.push(delta, this.#redactPrefix);
			const prefix = this.#redactPrefix(open.held + delta, false);
			open.held = prefix.held;
			return prefix.shown;
		});
		if (!shown) return "";
		open.shown += shown;
		if (open.json) {
			const lastParsedLen = open.shown.length < STREAMING_JSON_PARSE_MIN_GROWTH ? 0 : open.parsedLen;
			const parsed = parseStreamingJsonThrottled(open.shown, lastParsedLen);
			if (parsed) {
				open.args = parsed.value;
				open.parsedLen = parsed.parsedLen;
			}
		} else open.args = { input: open.shown };
		return shown;
	}

	#partial(message: AssistantMessage): AssistantMessage {
		// Provider events can all reference the same mutable message, even if a
		// future block is already present by the time we read the start event.
		const content: Block[] = [];
		const count = Math.min(message.content.length, this.#lastIndex + 1);
		for (let index = 0; index < count; index++) {
			const completed = this.#complete.get(index);
			if (completed !== undefined) {
				content.push(completed);
				continue;
			}
			const block = message.content[index];
			switch (block.type) {
				case "text":
					content.push({ type: "text", text: "" });
					break;
				case "thinking":
					content.push({ type: "thinking", thinking: "", summary: block.summary, narration: block.narration });
					break;
				case "toolCall": {
					const call: ToolCall = {
						type: "toolCall",
						id: block.id,
						name: block.name,
						arguments: {},
						customWireName: block.customWireName,
						namespace: block.namespace,
					};
					copyCursorExecResolved(call, block);
					content.push(call);
					break;
				}
				default:
					content.push(block);
			}
		}
		const view = this.obfuscator.withOutputRedaction(() =>
			maskAssistantMessage(
				this.obfuscator,
				{ ...message, content, providerPayload: undefined, fallbackCreditHandle: undefined },
				this.canonicalize,
			),
		);
		// Open blocks were masked empty: overlay only the projections, which
		// are already redacted and must not be scanned again on every delta.
		const shown = view.content.map((block, index): Block => {
			if (this.#complete.has(index)) return block;
			if (block.type === "toolCall") {
				const tool = this.#tools.get(index);
				const call = { ...block, arguments: tool?.args ?? block.arguments };
				setStreamingPartialJson(call, tool?.shown ?? "");
				return call;
			}
			const text = this.#open.get(index)?.shown;
			if (!text) return block;
			if (block.type === "text") return { ...block, text };
			return block.type === "thinking" ? { ...block, thinking: text } : block;
		});
		return { ...view, content: shown };
	}

	#completeBlock(message: AssistantMessage, index: number, block: Block): AssistantMessage {
		this.#complete.set(index, block);
		const partial = this.#partial(message);
		const deltaType =
			this.#pending.get(index) ??
			(block.type === "text" ? "text_delta" : block.type === "thinking" ? "thinking_delta" : undefined);
		this.#pending.delete(index);
		if (deltaType !== undefined) this.#emitDelta(deltaType, index, partial, true);
		return partial;
	}

	#emitDelta(type: DeltaEvent["type"], contentIndex: number, partial: AssistantMessage, complete: boolean): void {
		const block = partial.content[contentIndex];
		// A block whose final text replaced what was shown has no delta; its end event carries the text.
		const unshown = (text: string): string => {
			const shown = this.#open.get(contentIndex)?.shown ?? "";
			return text.startsWith(shown) ? text.slice(shown.length) : "";
		};
		if (type === "text_delta" && block?.type === "text") {
			const delta = unshown(block.text);
			if (delta) this.out.push({ type, contentIndex, partial, delta });
		} else if (type === "thinking_delta" && block?.type === "thinking") {
			const delta = unshown(block.thinking);
			if (delta) this.out.push({ type, contentIndex, partial, delta });
		} else if (type === "toolcall_delta" && block?.type === "toolCall" && complete) {
			const shown = this.#tools.get(contentIndex)?.shown ?? "";
			const wire = block.customWireName === undefined ? JSON.stringify(block.arguments) : block.arguments.input;
			// Providers may replace streamed arguments with an authoritative value.
			// A delta cannot undo prior bytes; toolcall_end carries that replacement.
			if (typeof wire !== "string" || !wire.startsWith(shown) || wire.length === shown.length) return;
			const call = { ...block };
			setStreamingPartialJson(call, wire);
			const content = partial.content.slice();
			content[contentIndex] = call;
			this.out.push({ type, contentIndex, delta: wire.slice(shown.length), partial: { ...partial, content } });
		}
	}

	finish(message: AssistantMessage): AssistantMessage {
		const result = this.obfuscator.withOutputRedaction(() =>
			maskAssistantMessage(this.obfuscator, message, this.canonicalize),
		);
		for (const [index, type] of this.#pending) this.#emitDelta(type, index, result, false);
		return result;
	}
}

/** Mask assistant text as {@link maskAssistantMessage} masks a text or thinking block, for an obfuscator without regex entries. */
function maskReplayText(
	obfuscator: SecretObfuscator,
	text: string,
	canonicalize = (raw: string): string => canonicalizeSecretWireReferences(obfuscator, raw),
): string {
	return obfuscator.stripUnsafeFriendlyPlaceholderPrefixes(obfuscator.obfuscate(canonicalize(text)), new Set());
}

/** Mask a settled message without touching clean signed replay or encrypted bytes. */
export function maskAssistantMessage(
	obfuscator: SecretObfuscator | undefined,
	raw: AssistantMessage,
	canonicalize?: (text: string) => string,
): AssistantMessage {
	if (!obfuscator?.obfuscates()) return raw;
	// Gateway/proxy providers can omit terminal content; side turns already
	// tolerate that envelope and still report its usage and textual error.
	if (!Array.isArray(raw.content)) raw = { ...raw, content: [] };
	return obfuscator.batch(() => {
		const normalize = canonicalize ?? ((text: string) => canonicalizeSecretWireReferences(obfuscator, text));
		const content = transformAssistantReplayText(raw.content, normalize);
		const canonical = transformNativeReplayText(content === raw.content ? raw : { ...raw, content }, normalize);
		const message = obfuscateMessages(obfuscator, [canonical])[0] as AssistantMessage;
		const redact = (text: string): string => obfuscator.obfuscate(normalize(text));
		const redactData = <T>(value: T): T => mapJsonStrings(value as JsonValue, redact) as T;
		let result = message;
		for (let index = 0; index < message.content.length; index++) {
			const block = message.content[index];
			let projected = block;
			switch (block.type) {
				case "thinking": {
					const envelope = parseReasoningDetailsSignature(block.thinkingSignature);
					if (
						envelope?.reasoningDetails?.some(detail =>
							detail.type === "reasoning.text"
								? maskTextFields(detail, ["text"], redact) !== detail
								: detail.type === "reasoning.summary" && maskTextFields(detail, ["summary"], redact) !== detail,
						)
					) {
						projected = { ...block, thinkingSignature: envelope.field };
					}
					break;
				}
				case "toolCall": {
					let { providerMetadata } = block;
					if (providerMetadata !== undefined) {
						const actions = mapChanged(providerMetadata.actions, action =>
							action.type === "type" ? maskTextFields(action, ["text"], redact) : action,
						);
						const pendingSafetyChecks = mapChanged(providerMetadata.pendingSafetyChecks, check =>
							maskTextFields(check, ["message"], redact),
						);
						if (
							actions !== providerMetadata.actions ||
							pendingSafetyChecks !== providerMetadata.pendingSafetyChecks
						) {
							providerMetadata = { ...providerMetadata, actions, pendingSafetyChecks };
						}
					}
					const source = raw.content[index];
					// Owned-tool syntax can carry a JSON-escaped copy that a literal
					// scan cannot match. A rewritten call cannot reuse that syntax.
					const rawBlock =
						source?.type === "toolCall" && source.arguments !== block.arguments ? undefined : block.rawBlock;
					if (
						getStreamingPartialJson(block) !== undefined ||
						providerMetadata !== block.providerMetadata ||
						rawBlock !== block.rawBlock
					) {
						projected = { ...block, providerMetadata, rawBlock };
						clearStreamingPartialJson(projected);
					}
					break;
				}
				case "anthropicServerTool": {
					const native = block.block;
					if (native.type === "server_tool_use") {
						const input = redactData(native.input);
						if (input !== native.input) projected = { ...block, block: { ...native, input } };
					} else {
						const content = Array.isArray(native.content)
							? mapChanged(native.content, item => maskTextFields(item, ["text", "title", "url"], redact))
							: typeof native.content === "string"
								? redact(native.content)
								: maskTextFields(native.content, ["message"], redact);
						if (content !== native.content) projected = { ...block, block: { ...native, content } };
					}
					break;
				}
				case "image": {
					const url = block.url === undefined ? undefined : redact(block.url);
					const providerFile = maskTextFields(block.providerFile, ["uri"], redact);
					if (url !== block.url || providerFile !== block.providerFile)
						projected = { ...block, url, providerFile };
				}
			}
			if (projected !== block) {
				if (result === message) result = { ...message, content: message.content.slice() };
				result.content[index] = projected;
			}
		}
		let { providerPayload, fallbackCreditHandle, stopDetails } = result;
		// These payloads retain a byte-exact second copy of the output. If it
		// contains secrets, omit the native state and replay the projected blocks.
		const hasSecret = (value: unknown) => redactData(value) !== value;
		switch (providerPayload?.type) {
			case "cursorHistory":
				if (providerPayload.records.some(record => cursorRecordHasSecret(record, hasSecret))) {
					providerPayload = undefined;
				}
				break;
			case "geminiNativeContent":
				if (providerPayload.content.parts.some(part => geminiPartHasSecret(part, hasSecret))) {
					providerPayload = undefined;
				}
				break;
			case "anthropicCompaction":
				if (hasSecret(providerPayload.content)) providerPayload = undefined;
				break;
		}
		if (fallbackCreditHandle?.refusedContent !== undefined) {
			const refusedContent = maskAssistantMessage(
				obfuscator,
				{
					...raw,
					providerPayload: undefined,
					fallbackCreditHandle: undefined,
					content: fallbackCreditHandle.refusedContent,
				},
				canonicalize,
			).content;
			if (refusedContent !== fallbackCreditHandle.refusedContent) {
				fallbackCreditHandle = { ...fallbackCreditHandle, refusedContent };
			}
		}
		if (stopDetails) {
			const explanation = redactData(stopDetails.explanation);
			if (explanation !== stopDetails.explanation) stopDetails = { ...stopDetails, explanation };
		}
		const errorMessage = redactData(result.errorMessage);
		const errorClassificationMessage = redactData(result.errorClassificationMessage);
		const toolCallAbortMessages = redactData(result.toolCallAbortMessages);
		const inputTransformations =
			result.inputTransformations &&
			mapChanged(result.inputTransformations, change => maskTextFields(change, ["path", "reason"], redact));
		if (
			providerPayload === result.providerPayload &&
			fallbackCreditHandle === result.fallbackCreditHandle &&
			stopDetails === result.stopDetails &&
			errorMessage === result.errorMessage &&
			errorClassificationMessage === result.errorClassificationMessage &&
			toolCallAbortMessages === result.toolCallAbortMessages &&
			inputTransformations === result.inputTransformations
		) {
			return result;
		}
		return {
			...result,
			providerPayload,
			fallbackCreditHandle,
			stopDetails,
			errorMessage,
			errorClassificationMessage,
			toolCallAbortMessages,
			inputTransformations,
		};
	});
}

/** Read only documented textual fields; signatures, identifiers and opaque bytes are not redactable text. */
function maskTextFields<T>(value: T, keys: readonly string[], mask: (text: string) => string): T {
	if (!isRecord(value)) return value;
	let result: Record<string, unknown> | undefined;
	for (const key of keys) {
		const text = value[key];
		if (typeof text !== "string") continue;
		const projected = mask(text);
		if (projected === text) continue;
		(result ??= { ...value })[key] = projected;
	}
	return (result as T | undefined) ?? value;
}

function mapChanged<T>(items: T[], project: (item: T) => T): T[] {
	let result: T[] | undefined;
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		const next = project(item);
		if (next !== item) (result ??= items.slice())[index] = next;
	}
	return result ?? items;
}

function cursorRecordHasSecret(record: string, hasSecret: (value: unknown) => boolean): boolean {
	const parsed = tryParseJson(record);
	if (parsed === null) return hasSecret(record);
	if (!isRecord(parsed)) return typeof parsed === "string" && hasSecret(parsed);
	const { content } = parsed;
	if (typeof content === "string") return hasSecret(content);
	return (
		Array.isArray(content) &&
		content.some(part => {
			if (!isRecord(part)) return typeof part === "string" && hasSecret(part);
			switch (part.type) {
				case "text":
				case "reasoning":
					return hasSecret(part.text);
				case "tool-call":
					return hasSecret(part.args);
				case "tool-result":
					return hasSecret(part.result);
				default:
					return false;
			}
		})
	);
}

function geminiPartHasSecret(part: Record<string, unknown>, hasSecret: (value: unknown) => boolean): boolean {
	return (
		hasSecret(part.text) ||
		(isRecord(part.functionCall) && hasSecret(part.functionCall.args)) ||
		(isRecord(part.functionResponse) && hasSecret(part.functionResponse.response)) ||
		(isRecord(part.executableCode) && hasSecret(part.executableCode.code)) ||
		(isRecord(part.codeExecutionResult) && hasSecret(part.codeExecutionResult.output)) ||
		(isRecord(part.fileData) && hasSecret(part.fileData.fileUri))
	);
}

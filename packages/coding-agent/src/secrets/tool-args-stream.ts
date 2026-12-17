import { tryParseJson } from "@oh-my-pi/pi-utils";
import { isWhitespace } from "@oh-my-pi/pi-utils/json-lexer";

type Expect = "root" | "firstKey" | "key" | "colon" | "firstValue" | "value" | "separator" | "done" | "invalid";

// Only complete escapes belong to a decoded run. Keep a trailing split escape
// in wire form until its meaning is known, then redact the decoded text.
const STRING_RUN = /(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))+/y;
const ESCAPE_PREFIX = /^\\(?:u[\da-fA-F]{0,3})?$/;
const SCALAR = /[\da-zE+.-]+/y;

function encodeStringContent(text: string): string {
	return text ? JSON.stringify(text).slice(1, -1) : "";
}

/** Project a growing JSON object onto append-only, redacted JSON. Keys and
 * primitives retain their types. Only string values can be revealed mid-token;
 * malformed streams stop previewing and leave recovery to the final args. */
export class JsonToolArgsStream {
	readonly #containers: ("}" | "]")[] = [];
	#expect: Expect = "root";
	#string: "key" | "value" | undefined;
	#held = "";
	#cut = 0;
	#shown = "";
	#escape = "";
	#scalar = "";

	constructor(
		private readonly redact: (value: string) => string,
		private readonly cutAt: (value: string, from: number) => number,
	) {}

	/** Keep the decoded string's left context for lookbehind, but send only newly settled bytes. */
	#project(complete: boolean): string | undefined {
		const cut = complete ? this.#held.length : this.cutAt(this.#held, this.#cut);
		if (cut === this.#cut) return "";
		const shown = this.redact(this.#held.slice(0, cut));
		if (!shown.startsWith(this.#shown)) {
			this.#expect = "invalid";
			return undefined;
		}
		const delta = encodeStringContent(shown.slice(this.#shown.length));
		this.#shown = shown;
		this.#cut = cut;
		return delta;
	}

	push(delta: string): string {
		if (this.#expect === "invalid") return "";
		const input = this.#escape + delta;
		this.#escape = "";
		let out = "";
		for (let pos = 0; pos < input.length;) {
			if (this.#string !== undefined) {
				STRING_RUN.lastIndex = pos;
				const run = STRING_RUN.exec(input)?.[0];
				if (run) {
					this.#held += run.includes("\\") ? (JSON.parse(`"${run}"`) as string) : run;
					pos += run.length;
				}
				if (input[pos] === '"') {
					if (this.#string === "key") {
						out += JSON.stringify(this.#held);
						this.#expect = "colon";
					} else {
						const tail = this.#project(true);
						if (tail === undefined) break;
						out += `${tail}"`;
						this.#cut = 0;
						this.#shown = "";
						this.#expect = "separator";
					}
					this.#held = "";
					this.#string = undefined;
					pos++;
					continue;
				}
				if (pos < input.length && (input.length - pos > 5 || !ESCAPE_PREFIX.test(input.slice(pos)))) {
					this.#expect = "invalid";
					break;
				}
				this.#escape = input.slice(pos);
				if (this.#string === "value") {
					const tail = this.#project(false);
					if (tail !== undefined) out += tail;
				}
				break;
			}

			const value = this.#expect === "firstValue" || this.#expect === "value";
			if (value) {
				SCALAR.lastIndex = pos;
				const run = SCALAR.exec(input)?.[0];
				if (run) {
					this.#scalar += run;
					pos += run.length;
					if (pos === input.length) break;
				}
				if (this.#scalar) {
					const scalar = this.#scalar;
					this.#scalar = "";
					const parsed = tryParseJson(scalar);
					if (parsed === null && scalar !== "null") {
						this.#expect = "invalid";
						break;
					}
					out += JSON.stringify(parsed);
					this.#expect = "separator";
					continue;
				}
			}

			const token = input[pos]!;
			if (isWhitespace(input.charCodeAt(pos))) {
				pos++;
				continue;
			}
			const key = this.#expect === "firstKey" || this.#expect === "key";
			const close = this.#containers.at(-1);
			if (token === '"' && (key || value)) {
				this.#string = key ? "key" : "value";
				if (value) out += token;
				pos++;
				continue;
			}
			if ((token === "{" && (value || this.#expect === "root")) || (token === "[" && value)) {
				this.#containers.push(token === "{" ? "}" : "]");
				this.#expect = token === "{" ? "firstKey" : "firstValue";
			} else if (
				token === close &&
				(this.#expect === "firstKey" || this.#expect === "firstValue" || this.#expect === "separator")
			) {
				this.#containers.pop();
				this.#expect = this.#containers.length > 0 ? "separator" : "done";
			} else if (token === ":" && this.#expect === "colon") {
				this.#expect = "value";
			} else if (token === "," && this.#expect === "separator") {
				this.#expect = close === "}" ? "key" : "value";
			} else {
				this.#expect = "invalid";
				break;
			}
			out += token;
			pos++;
		}
		return out;
	}
}

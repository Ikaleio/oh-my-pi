/**
 * Fast, allocation-free whitespace helpers shared by outbound history replay
 * and live stream loop guards.
 */

/**
 * Whether a UTF-16 code unit is ECMAScript whitespace or line terminator
 * (exact match for `String.prototype.trimEnd()`).
 */
export function isWhitespaceCharCode(code: number): boolean {
	if (code <= 0x20) {
		return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09 || code === 0x0b || code === 0x0c;
	}
	if (code < 0xa0) return false;
	return (
		code === 0xa0 ||
		code === 0x1680 ||
		(code >= 0x2000 && code <= 0x200a) ||
		code === 0x2028 ||
		code === 0x2029 ||
		code === 0x202f ||
		code === 0x205f ||
		code === 0x3000 ||
		code === 0xfeff
	);
}

/**
 * Strip trailing whitespace with an O(1) fast path: strings that do not end in
 * whitespace return the original reference with zero allocation.
 */
export function trimTrailingWhitespace(text: string): string {
	const len = text.length;
	if (len === 0 || !isWhitespaceCharCode(text.charCodeAt(len - 1))) return text;
	return text.trimEnd();
}

/**
 * The secret every request to the browser relay presents: anything that reaches its loopback port could otherwise drive
 * the user's logged-in Chrome. One 256-bit token per user, in `token` beside the relay's discovery records (0600),
 * created by whichever omp needs it first, relay or client. `PI_BROWSER_RELAY_TOKEN` overrides the file for a client
 * that cannot read it (WSL reaching a Windows relay, another machine through a forwarded port).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEexist, isEnoent } from "@oh-my-pi/pi-utils";
import { getBrowserRelayInstallRegistryFile } from "@oh-my-pi/pi-utils/dirs";
import { writeFileAtomically } from "../../../utils/atomic-file";

/** Query parameter carrying the token where a client cannot set headers: websocket URLs, `webSocketDebuggerUrl`. */
export const RELAY_TOKEN_PARAM = "token";

const TOKEN_BYTES = 32;
const TOKEN_FORMAT = /^[0-9a-f]{64}$/;

/** This user's relay token file. */
function relayTokenFile(): string {
	return path.join(path.dirname(getBrowserRelayInstallRegistryFile()), "token");
}

async function readTokenFile(file: string): Promise<string | null> {
	let text: string;
	try {
		text = await Bun.file(file).text();
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	const token = text.trim();
	if (!TOKEN_FORMAT.test(token))
		throw new Error(`Invalid browser relay token in ${file}; delete the file to replace it.`);
	return token;
}

/** The relay token: `PI_BROWSER_RELAY_TOKEN`, else this user's token file, created on first use. */
export async function relayToken(): Promise<string> {
	const override = process.env.PI_BROWSER_RELAY_TOKEN?.trim();
	if (override) return override;
	const file = relayTokenFile();
	const existing = await readTokenFile(file);
	if (existing !== null) return existing;

	const token = Buffer.from(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES))).toString("hex");
	const staged = `${file}.${process.pid}.${crypto.randomUUID()}.new`;
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	try {
		await writeFileAtomically(staged, `${token}\n`);
		// Publish the complete file with link(), which unlike rename never replaces a token a racing omp published
		// first: every process settles on the same one.
		await fs.link(staged, file);
		return token;
	} catch (error) {
		if (!isEexist(error)) throw error;
	} finally {
		await fs.rm(staged, { force: true });
	}
	const winner = await readTokenFile(file);
	if (winner === null) throw new Error(`The browser relay token at ${file} vanished while it was being created.`);
	return winner;
}

/** `Authorization` header presenting `token` to the relay. */
export function relayAuthHeaders(token: string): { Authorization: string } {
	return { Authorization: `Bearer ${token}` };
}

/** The relay's CDP websocket at `authority` (`host:port`), carrying `token`. */
export function relayCdpEndpoint(authority: string, token: string): string {
	const url = new URL(`ws://${authority}/cdp`);
	url.searchParams.set(RELAY_TOKEN_PARAM, token);
	return url.href;
}

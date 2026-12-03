#!/usr/bin/env bun
/**
 * Build this checkout and install it as the user's `omp`.
 *
 *   bun scripts/install-local.ts [--dest <path>] [--skip-native] [--allow-dirty]
 *
 * Steps: frozen `bun install` → native addon from source (Cargo) → standalone binary →
 * smoke test → back up the installed binary to ~/.omp/omp-binary-backups → atomic install
 * (default ~/.local/bin/omp) → zsh completions → `browser-relay sync`, which rewrites the
 * relay's native-host launcher to the new path.
 *
 * Refuses a dirty working tree unless --allow-dirty: the build compiles whatever is on disk.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

const repoRoot = path.join(import.meta.dir, "..");
const home = os.homedir();
const argv = process.argv.slice(2);

const destIndex = argv.indexOf("--dest");
const dest = path.resolve(destIndex === -1 ? path.join(home, ".local", "bin", "omp") : argv[destIndex + 1]);
const target = `${process.platform}-${process.arch}`;
const built = path.join(repoRoot, "packages", "coding-agent", "binaries", `omp-${target}`);
const backupDir = path.join(home, ".omp", "omp-binary-backups");
const omz = process.env.ZSH ?? path.join(home, ".oh-my-zsh");
const zshCompletions = path.join(process.env.ZSH_CUSTOM ?? path.join(omz, "custom"), "completions");

$.cwd(repoRoot);

async function versionOf(binary: string): Promise<string | null> {
	const out = await $`${binary} --version`.quiet().nothrow();
	return out.exitCode === 0
		? out.stdout
				.toString()
				.trim()
				.replace(/^omp\//, "")
		: null;
}

const dirty = (await $`git status --porcelain`.text()).trim();
if (dirty && !argv.includes("--allow-dirty")) {
	console.error(`install-local: working tree is dirty; commit or stash first (or pass --allow-dirty):\n${dirty}`);
	process.exit(1);
}

await $`bun install --frozen-lockfile`;
if (!argv.includes("--skip-native")) await $`bun run build:native`;
await $`bun scripts/ci-release-build-binaries.ts --targets=${target}`;

const newVersion = await versionOf(built);
if (!newVersion) throw new Error(`install-local: ${built} does not run`);
await $`${built} --smoke-test`;

const oldVersion = await versionOf(dest);
if (oldVersion) {
	await fs.mkdir(backupDir, { recursive: true });
	const timestamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
	const backup = path.join(backupDir, `omp-${oldVersion}-${timestamp}`);
	await fs.copyFile(dest, backup);
	console.log(`install-local: backed up ${oldVersion} to ${backup}`);
}

await fs.mkdir(path.dirname(dest), { recursive: true });
const staged = `${dest}.new-${process.pid}`;
await fs.copyFile(built, staged);
await fs.chmod(staged, 0o755);
await fs.rename(staged, dest);
console.log(`install-local: installed omp ${newVersion} at ${dest}`);

// oh-my-zsh puts $ZSH_CUSTOM/completions on fpath whether or not it exists yet.
if (await fs.exists(omz)) {
	await fs.mkdir(zshCompletions, { recursive: true });
	await Bun.write(path.join(zshCompletions, "_omp"), await $`${dest} completions zsh`.text());
}
await $`${dest} browser-relay sync`.nothrow();

const onPath = Bun.which("omp");
if (onPath && path.resolve(onPath) !== dest) {
	console.warn(`install-local: \`omp\` on PATH resolves to ${onPath}, not ${dest}`);
}

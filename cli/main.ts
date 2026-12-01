/**
 * TEMPORARY MIGRATION BRIDGE (Deno -> Bun)
 *
 * Removable once every machine has upgraded from the old Deno-compiled `dot`.
 *
 * Background: existing machines still run an older Deno-compiled `dot` binary.
 * During `dot rebuild --latest`, that older binary pulls this tree and runs:
 *   deno compile --allow-all --output <repo>/Configs/scripts/.local/bin/dotfiles main.ts
 * and then executes `dot completion bash` (capturing stdout) and
 * `dot completion nushell`.
 *
 * With `cli/deno.json` set to `{"nodeModulesDir":"none"}`, this node:-only
 * entrypoint compiles cleanly under Deno 2.x whether `node_modules` is present
 * or absent. On first execution, the compiled bridge:
 * 1. Resolves its own executable path and locates `cli/`.
 * 2. Finds `bun` across known install locations and PATH.
 * 3. Runs `bun scripts/compile.ts --output <self relative to cli/> --stderr`
 *    (never its own absolute path, which Deno's node:child_process shim
 *    mangles) to atomically compile, smoke-test, and replace itself with the
 *    real Bun binary (keeping stdout completely clean for completion callers).
 * 4. Re-executes the new Bun binary with the original arguments, propagating
 *    stdio, signals, and exit code.
 */

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import {
	basename,
	delimiter,
	dirname,
	isAbsolute,
	join,
	relative,
} from "node:path";
import process from "node:process";

const LOOP_GUARD_ENV = "DOT_CLI_MIGRATION_IN_PROGRESS";
const RUNTIME_NAMES = new Set(["bun", "bun.exe", "deno", "deno.exe"]);

const SIGNAL_CODES: Record<string, number> = {
	SIGHUP: 1,
	SIGINT: 2,
	SIGQUIT: 3,
	SIGTERM: 15,
};

function fail(message: string, code = 1): never {
	process.stderr.write(`dot migration bridge: ${message}\n`);
	process.exit(code);
}

function isExecutableFile(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function isValidCliDir(dir: string): boolean {
	return existsSync(join(dir, "cli.ts")) &&
		existsSync(join(dir, "scripts", "compile.ts"));
}

function locateCliDir(selfPath: string): string | null {
	// Standard repo binary layout: <repo>/Configs/scripts/.local/bin/dotfiles
	const repoFromStandard = dirname(
		dirname(dirname(dirname(dirname(selfPath)))),
	);
	const candidates = [
		join(repoFromStandard, "cli"),
		dirname(selfPath),
		process.env.DOTFILES_DIR ? join(process.env.DOTFILES_DIR, "cli") : "",
	].filter((dir) => dir.length > 0);

	for (const candidate of candidates) {
		if (isValidCliDir(candidate)) return candidate;
	}
	return null;
}

/**
 * Oldest Bun that can read the repo's `lockfileVersion: 2` lockfile (Bun 1.4
 * introduced it). Kept in sync with MINIMUM_BUN_VERSION in lib/config.ts; this
 * bridge stays node:-only and standalone because Deno compiles it.
 */
const MINIMUM_BUN_VERSION = "1.4.0";
const BUN_VERSION_PROBE_TIMEOUT_MS = 2000;

interface BunCandidate {
	path: string;
	version: string;
}

interface BunSearchResult {
	binary: string | null;
	tooOld: BunCandidate[];
}

function parseBunVersion(
	output: string,
): [number, number, number] | null {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(
		output.trim(),
	);
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function supportsBunLockfile(version: string): boolean {
	const parsed = parseBunVersion(version);
	const minimum = parseBunVersion(MINIMUM_BUN_VERSION);
	if (!parsed || !minimum) return false;

	const [major, minor, patch] = parsed;
	const [minMajor, minMinor, minPatch] = minimum;
	if (major !== minMajor) return major > minMajor;
	if (minor !== minMinor) return minor > minMinor;
	return patch >= minPatch;
}

/** Run `<candidate> --version` with a timeout; null when it cannot answer. */
function probeBunVersion(candidate: string): Promise<string | null> {
	return new Promise((done) => {
		let output = "";
		let settled = false;

		const child = spawn(candidate, ["--version"], {
			stdio: ["ignore", "pipe", "ignore"],
			detached: true,
		});

		const finish = (version: string | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			done(version);
		};

		const timer = setTimeout(() => {
			// Kill the whole process group so wrapper scripts cannot keep the
			// probe alive through children.
			try {
				if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {
					// The probe already exited.
				}
			}
			finish(null);
		}, BUN_VERSION_PROBE_TIMEOUT_MS);

		child.stdout?.on("data", (chunk) => {
			output += String(chunk);
		});
		child.on("error", () => finish(null));
		child.on("close", (code) => {
			const version = output.trim().split("\n")[0]?.trim() ?? "";
			finish(code === 0 && version.length > 0 ? version : null);
		});
	});
}

async function findBunBinary(): Promise<BunSearchResult> {
	const home = process.env.HOME ?? "";
	const user = process.env.USER ?? "";
	const bunInstall = process.env.BUN_INSTALL ?? "";

	const candidates = [
		home ? join(home, ".nix-profile", "bin", "bun") : "",
		user ? `/etc/profiles/per-user/${user}/bin/bun` : "",
		home
			? join(
				home,
				".local",
				"state",
				"nix",
				"profiles",
				"home-manager",
				"home-path",
				"bin",
				"bun",
			)
			: "",
		"/run/current-system/sw/bin/bun",
		"/nix/var/nix/profiles/default/bin/bun",
		bunInstall ? join(bunInstall, "bin", "bun") : "",
		home ? join(home, ".bun", "bin", "bun") : "",
		"/opt/homebrew/bin/bun",
		"/usr/local/bin/bun",
		...(process.env.PATH ?? "")
			.split(delimiter)
			.filter(Boolean)
			.map((dir) => join(dir, "bun")),
	].filter((candidate) => candidate.length > 0);

	const tooOld: BunCandidate[] = [];
	for (const candidate of new Set(candidates)) {
		if (!isExecutableFile(candidate)) continue;

		const version = await probeBunVersion(candidate);
		if (!version) continue;
		if (supportsBunLockfile(version)) return { binary: candidate, tooOld };
		tooOld.push({ path: candidate, version });
	}

	return { binary: null, tooOld };
}

function describeBunSearch(result: BunSearchResult): string {
	const stale = result.tooOld.length > 0
		? `; too old: ${
			result.tooOld
				.map(({ path, version }) => `${path} (${version})`)
				.join(", ")
		}`
		: "";
	return `no Bun >= ${MINIMUM_BUN_VERSION} found${stale}. Install Bun ${MINIMUM_BUN_VERSION}+ (or run \`dot rebuild\`) and re-run.`;
}

async function main(): Promise<void> {
	if (process.env[LOOP_GUARD_ENV] === "1") {
		fail(
			"Migration bridge re-entered after compilation; aborting to avoid an infinite loop.",
		);
	}

	const selfPath = realpathSync(process.execPath);
	if (RUNTIME_NAMES.has(basename(selfPath))) {
		fail(
			"cli/main.ts is only a temporary Deno-to-Bun migration bridge. Run `bun cli.ts` instead.",
		);
	}

	const cliDir = locateCliDir(selfPath);
	if (!cliDir) {
		fail(
			`Could not locate cli/ directory from ${selfPath}. Set DOTFILES_DIR or run \`cd cli && bun run compile\`.`,
		);
	}

	const bunSearch = await findBunBinary();
	if (!bunSearch.binary) {
		fail(describeBunSearch(bunSearch));
	}
	const bunBin = bunSearch.binary;

	// Deno's node:child_process shim treats a spawn as a `node` invocation when
	// one of its arguments is the running Deno executable's own path, and
	// rewrites `--stderr` to `--v8-flags=--stderr`, which compile.ts rejects.
	// A relative path can never equal that absolute path, so address the binary
	// relative to the symlink-free cli directory; compile.ts resolves
	// `--output` against its own cliDir, so the target stays identical.
	const cliRealDir = realpathSync(cliDir);
	const compileOutput = relative(cliRealDir, selfPath);
	if (compileOutput.length === 0 || isAbsolute(compileOutput)) {
		fail(
			`Cannot address ${selfPath} relative to ${cliRealDir}. Run \`cd ${cliRealDir} && bun run compile\` instead.`,
		);
	}

	process.stderr.write(
		"dot: migrating CLI from Deno to Bun (compiling standalone Bun binary)...\n",
	);

	const compileScript = join(cliDir, "scripts", "compile.ts");
	const compile = spawnSync(
		bunBin,
		[compileScript, "--output", compileOutput, "--stderr"],
		{
			cwd: cliDir,
			env: process.env,
			stdio: ["ignore", "pipe", "inherit"],
		},
	);

	if (compile.stdout && compile.stdout.length > 0) {
		process.stderr.write(compile.stdout);
	}

	if (compile.error) {
		fail(`Failed to launch bun (${bunBin}): ${compile.error.message}`);
	}

	if (compile.status !== 0) {
		fail(
			`Failed to compile Bun CLI binary (exit ${compile.status ?? 1}).`,
			compile.status ?? 1,
		);
	}

	const child = spawn(selfPath, process.argv.slice(2), {
		env: { ...process.env, [LOOP_GUARD_ENV]: "1" },
		stdio: "inherit",
	});

	const forwardedSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	for (const sig of forwardedSignals) {
		process.on(sig, () => {
			if (!child.killed) {
				child.kill(sig);
			}
		});
	}

	child.on("error", (error) => {
		fail(`Failed to execute migrated Bun binary (${selfPath}): ${error.message}`);
	});

	child.on("exit", (code, signal) => {
		if (signal) {
			const sigNum = SIGNAL_CODES[signal] ?? 1;
			process.exit(128 + sigNum);
		}
		process.exit(code ?? 1);
	});
}

await main();

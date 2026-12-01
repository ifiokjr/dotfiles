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
 * 3. Runs `bun scripts/compile.ts --output <self> --stderr` to atomically
 *    compile, smoke-test, and replace itself with the real Bun binary (keeping
 *    stdout completely clean for completion callers).
 * 4. Re-executes the new Bun binary with the original arguments, propagating
 *    stdio, signals, and exit code.
 */

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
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

function findBunBinary(): string | null {
	const home = process.env.HOME ?? "";
	const user = process.env.USER ?? "";
	const bunInstall = process.env.BUN_INSTALL ?? "";

	const candidates = [
		bunInstall ? join(bunInstall, "bin", "bun") : "",
		home ? join(home, ".bun", "bin", "bun") : "",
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
		"/opt/homebrew/bin/bun",
		"/usr/local/bin/bun",
	].filter((candidate) => candidate.length > 0);

	for (const candidate of candidates) {
		if (isExecutableFile(candidate)) return candidate;
	}

	const pathEntries = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	for (const dir of pathEntries) {
		const candidate = join(dir, "bun");
		if (isExecutableFile(candidate)) return candidate;
	}

	return null;
}

function main(): void {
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

	const bunBin = findBunBinary();
	if (!bunBin) {
		fail(
			"bun not found; the dot CLI has moved from Deno to Bun. Install Bun (or run `dot rebuild` after Nix installs bun) and re-run.",
		);
	}

	process.stderr.write(
		"dot: migrating CLI from Deno to Bun (compiling standalone Bun binary)...\n",
	);

	const compileScript = join(cliDir, "scripts", "compile.ts");
	const compile = spawnSync(
		bunBin,
		[compileScript, "--output", selfPath, "--stderr"],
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

main();

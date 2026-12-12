/**
 * Atomic compilation and installation for the Bun-compiled `dotfiles` CLI.
 *
 * Shared by `cli/scripts/compile.ts` (`bun run compile`, `setup`,
 * `Hooks/nix/post.sh`, and the Deno migration bridge) and `dot self install`.
 *
 * Compilation never removes or overwrites the target binary in place:
 * 1. Resolve symlinks on the output path so a link like `~/.local/bin/dotfiles`
 *    stays a symlink and the real target path is updated atomically.
 * 2. Remove stale sibling temp files left behind by crashed/SIGKILLed builds
 *    whose owning PID is no longer alive.
 * 3. Run `bun install --frozen-lockfile` in `cli/`.
 * 4. Compile from a temporary working directory (so Bun's `.*.bun-build`
 *    scratch files never accumulate in `cli/`) to a unique sibling temp file
 *    on the same filesystem with all runtime config autoloaders disabled
 *    (`--no-compile-autoload-*`).
 * 5. Smoke-test the new binary (`<temp> version`).
 * 6. Atomically rename the temp file over the resolved target.
 *
 * On any failure or signal interruption (SIGINT/SIGTERM), any active child
 * process is killed and awaited before removing the temp file and build
 * working directory, leaving any existing target binary untouched.
 */

import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readlink,
	realpath,
	rename,
	rm,
	unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { errorCode, isNotFoundError } from "./fs.ts";
import { runProcess, terminateProcessGroup } from "./process.ts";

/** Flags that keep the compiled binary isolated from the caller's cwd. */
export const COMPILE_AUTOLOAD_FLAGS = [
	"--no-compile-autoload-dotenv",
	"--no-compile-autoload-bunfig",
	"--no-compile-autoload-tsconfig",
	"--no-compile-autoload-package-json",
] as const;

export interface CompileDotCliOptions {
	/** Path to the `bun` executable used to install dependencies and compile. */
	bunBin: string;
	/** Path to the `cli/` directory containing `package.json` and `bun.lock`. */
	cliDir: string;
	/** Destination binary path (may be a symlink such as `~/.local/bin/dotfiles`). */
	outputPath: string;
	/** Entrypoint script to compile; defaults to `<cliDir>/cli.ts`. */
	entrypoint?: string;
	/** Skip `bun install --frozen-lockfile` (for unit tests with fake bun binaries). */
	skipInstall?: boolean;
	/** Route all child stdout/progress to stderr so caller stdout stays clean. */
	stderrOnly?: boolean;
	/** Suppress child stdio output unless a step fails. */
	quiet?: boolean;
	/** Arguments passed to the compiled temp binary during the smoke test. */
	smokeTestArgs?: string[];
	/**
	 * Wall-clock budget for the whole install, covering `bun install`, the
	 * compile, and the smoke test. Undefined means no timeout.
	 */
	timeoutMs?: number;
	/**
	 * Whether to install process-wide SIGINT/SIGTERM handlers that exit the
	 * process directly. Defaults to true for standalone CLI installs; `dot
	 * rebuild` sets this to false because its outer shutdown handler already
	 * terminates tracked child groups and finalizes the rebuild report.
	 */
	manageSignals?: boolean;
}

export interface CompileDotCliResult {
	/** Original requested output path (resolved). */
	outputPath: string;
	/** Real filesystem path that was atomically replaced. */
	targetPath: string;
}

const MAX_SYMLINK_HOPS = 40;
const SIGNAL_KILL_GRACE_MS = 3000;
const UUID_PATTERN =
	"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Check whether a POSIX process ID currently exists.
 * `EPERM` means the process exists under another user and must be treated as alive.
 */
export function isPidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
}

/**
 * Remove stale sibling temp files matching `.<target basename>.tmp-<pid>-<uuid>`
 * whose owning PID is no longer alive. Only regular files are removed; live
 * compiles, symlinks, directories, and unrelated filenames are left untouched.
 */
export async function cleanupStaleTempFiles(
	targetPath: string,
	pidAliveCheck: (pid: number) => boolean = isPidAlive,
): Promise<string[]> {
	const dir = dirname(targetPath);
	const targetBase = basename(targetPath);
	const pattern = new RegExp(
		`^\\.${escapeRegExp(targetBase)}\\.tmp-([1-9][0-9]*)-${UUID_PATTERN}$`,
		"i",
	);

	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch (error) {
		if (isNotFoundError(error)) return [];
		throw error;
	}

	const removed: string[] = [];
	for (const name of entries) {
		const match = pattern.exec(name);
		if (!match) continue;

		const pid = Number(match[1]);
		if (pidAliveCheck(pid)) continue;

		const candidatePath = join(dir, name);
		try {
			const info = await lstat(candidatePath);
			if (!info.isFile()) continue;
			await unlink(candidatePath);
			removed.push(candidatePath);
		} catch (error) {
			if (isNotFoundError(error)) continue;
			// Best-effort cleanup; do not block compilation on a stale file.
		}
	}

	return removed;
}

/**
 * Resolve `outputPath` to the real file path to replace, following symlink
 * chains (including dangling symlinks) without replacing any symlink itself.
 * Also resolves the parent directory via `realpath` so the sibling temp file
 * is guaranteed to live on the same filesystem as the final rename target.
 */
export async function resolveCompileTarget(
	outputPath: string,
): Promise<string> {
	let current = resolve(outputPath);

	for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
		try {
			const info = await lstat(current);
			if (!info.isSymbolicLink()) break;
			const linkTarget = await readlink(current);
			current = resolve(dirname(current), linkTarget);
		} catch (error) {
			if (isNotFoundError(error)) break;
			throw error;
		}
	}

	const parentDir = dirname(current);
	await mkdir(parentDir, { recursive: true });
	const realParent = await realpath(parentDir);
	return join(realParent, basename(current));
}

async function runBuildStep(
	cmd: string[],
	cwd: string,
	options: {
		stderrOnly?: boolean;
		quiet?: boolean;
		timeoutMs?: number;
		onChild?: (proc: Bun.Subprocess | null) => void;
	},
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
	const captureOutput = Boolean(options.stderrOnly || options.quiet);
	try {
		const result = await runProcess(cmd, {
			cwd,
			stdin: "ignore",
			stdout: captureOutput ? "pipe" : "inherit",
			stderr: options.quiet ? "pipe" : "inherit",
			timeoutMs: options.timeoutMs,
			onSpawn: options.onChild,
		});

		if (options.stderrOnly && !options.quiet && result.stdout.length > 0) {
			process.stderr.write(result.stdout);
		}

		return {
			code: result.code,
			stderr: result.stderr,
			stdout: result.stdout,
			timedOut: result.timedOut,
		};
	} finally {
		options.onChild?.(null);
	}
}

async function terminateAndAwaitChild(
	child: Bun.Subprocess,
	signal: "SIGINT" | "SIGTERM",
): Promise<void> {
	await terminateProcessGroup(child, signal, SIGNAL_KILL_GRACE_MS);
}

/**
 * Compile and atomically install the `dotfiles` CLI binary.
 */
export async function compileDotCli(
	options: CompileDotCliOptions,
): Promise<CompileDotCliResult> {
	const cliDir = resolve(options.cliDir);
	const entrypoint = options.entrypoint
		? resolve(cliDir, options.entrypoint)
		: join(cliDir, "cli.ts");
	const requestedOutput = resolve(options.outputPath);
	const targetPath = await resolveCompileTarget(requestedOutput);

	await cleanupStaleTempFiles(targetPath);

	const tempPath = join(
		dirname(targetPath),
		`.${basename(targetPath)}.tmp-${process.pid}-${crypto.randomUUID()}`,
	);

	let buildWorkDir: string | null = null;
	let activeChild: Bun.Subprocess | null = null;
	let renamed = false;
	let interrupted = false;
	let handlingSignal = false;

	const setActiveChild = (proc: Bun.Subprocess | null) => {
		activeChild = proc;
	};

	const handleSignal = (signal: "SIGINT" | "SIGTERM", exitCode: number) => {
		if (handlingSignal) return;
		handlingSignal = true;
		interrupted = true;
		void (async () => {
			const child = activeChild;
			if (child) {
				await terminateAndAwaitChild(child, signal);
			}
			if (!renamed) {
				await rm(tempPath, { force: true }).catch(() => {});
			}
			if (buildWorkDir) {
				await rm(buildWorkDir, { recursive: true, force: true }).catch(
					() => {},
				);
			}
			process.exit(exitCode);
		})();
	};

	const onSigint = () => handleSignal("SIGINT", 130);
	const onSigterm = () => handleSignal("SIGTERM", 143);
	const manageSignals = options.manageSignals !== false;

	if (manageSignals) {
		process.on("SIGINT", onSigint);
		process.on("SIGTERM", onSigterm);
	}

	const waitIfInterrupted = async () => {
		if (interrupted) {
			// Let handleSignal finish child shutdown, cleanup, and process.exit().
			await new Promise<never>(() => {});
		}
	};

	// One wall-clock budget for the whole install. Every child gets whatever
	// remains, so a slow `bun install` cannot push the compile past the limit.
	const deadline = options.timeoutMs === undefined
		? undefined
		: Date.now() + options.timeoutMs;
	const remainingTimeout = (): number | undefined => {
		if (deadline === undefined) return undefined;
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			throw new Error(
				`dotfiles CLI install timed out after ${
					Math.round(options.timeoutMs ?? 0) / 1000
				}s`,
			);
		}
		return remaining;
	};

	try {
		if (!options.skipInstall) {
			const install = await runBuildStep(
				[options.bunBin, "install", "--frozen-lockfile"],
				cliDir,
				{
					stderrOnly: options.stderrOnly,
					quiet: options.quiet,
					timeoutMs: remainingTimeout(),
					onChild: setActiveChild,
				},
			);
			await waitIfInterrupted();
			if (install.timedOut) {
				throw new Error(
					`bun install --frozen-lockfile timed out after ${
						Math.round(options.timeoutMs ?? 0) / 1000
					}s`,
				);
			}
			if (install.code !== 0) {
				const detail = (install.stderr || install.stdout).trim();
				throw new Error(
					`bun install --frozen-lockfile failed (exit ${install.code})${
						detail ? `: ${detail}` : ""
					}`,
				);
			}
		}

		await waitIfInterrupted();
		buildWorkDir = await mkdtemp(join(tmpdir(), "dot-bun-build-"));

		const build = await runBuildStep(
			[
				options.bunBin,
				"build",
				"--compile",
				...COMPILE_AUTOLOAD_FLAGS,
				"--outfile",
				tempPath,
				entrypoint,
			],
			buildWorkDir,
			{
				stderrOnly: options.stderrOnly,
				quiet: options.quiet,
				timeoutMs: remainingTimeout(),
				onChild: setActiveChild,
			},
		);
		await waitIfInterrupted();
		if (build.timedOut) {
			throw new Error(
				`bun build --compile timed out after ${
					Math.round(options.timeoutMs ?? 0) / 1000
				}s`,
			);
		}
		if (build.code !== 0) {
			const detail = (build.stderr || build.stdout).trim();
			throw new Error(
				`bun build --compile failed (exit ${build.code})${
					detail ? `: ${detail}` : ""
				}`,
			);
		}

		await waitIfInterrupted();
		const smokeArgs = options.smokeTestArgs ?? ["version"];
		const smoke = await runProcess([tempPath, ...smokeArgs], {
			cwd: cliDir,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeoutMs: remainingTimeout(),
			onSpawn: setActiveChild,
		});
		await waitIfInterrupted();

		const defaultSmoke = options.smokeTestArgs === undefined;
		const smokeValid = !smoke.timedOut && smoke.code === 0 &&
			smoke.stdout.trim().length > 0 &&
			(!defaultSmoke || smoke.stdout.includes("dotfiles v"));

		if (!smokeValid) {
			const detail = (smoke.stderr || smoke.stdout).trim();
			const reason = smoke.timedOut ? "timed out" : `exit ${smoke.code}`;
			throw new Error(
				`Compiled binary failed smoke test (${smokeArgs.join(" ")}, ${reason})${
					detail ? `: ${detail}` : ""
				}`,
			);
		}

		await waitIfInterrupted();
		await rename(tempPath, targetPath);
		renamed = true;

		return {
			outputPath: requestedOutput,
			targetPath,
		};
	} finally {
		if (manageSignals) {
			process.off("SIGINT", onSigint);
			process.off("SIGTERM", onSigterm);
		}
		if (!renamed) {
			await rm(tempPath, { force: true }).catch(() => {});
		}
		if (buildWorkDir) {
			await rm(buildWorkDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

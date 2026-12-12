/**
 * One OS-held rebuild lock for the whole machine.
 *
 * `dot rebuild --latest` runs from a nightly launchd/systemd job, from SSH,
 * and interactively, so two runs can overlap: one checkout/update races
 * another, `machine.nix` gets half-written, and two activations interleave.
 * The lock is held by the operating system (`lockf` on macOS, `flock` on
 * Linux) rather than by a pid file, so it is released automatically even when
 * the holder crashes or is killed.
 *
 * The rebuild action re-executes the CLI under the lock wrapper before any
 * checkout or machine-config mutation. The child inherits the lock and runs
 * the normal logged rebuild, so the lock covers update, build, activation,
 * and cleanup. Contention exits with the sysexits `EX_TEMPFAIL` value (75),
 * which is what both wrappers are configured to return.
 */

import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { printError, printInfo } from "./config.ts";
import { ensureDir, exists } from "./fs.ts";
import { rebuildExecSpec, type RebuildExecSpec } from "./rebuild_log.ts";

/** Env marker set on the locked child so it does not wrap itself again. */
export const REBUILD_LOCK_ENV = "DOT_REBUILD_LOCKED";

/** Exit code both wrappers use when another process holds the lock. */
export const REBUILD_LOCK_CONTENTION_CODE = 75;

/** Absolute path of the stable lock file inside a home directory. */
export function rebuildLockPath(home = process.env.HOME ?? ""): string {
	return join(home, ".local/state/dotfiles/rebuild.lock");
}

/** The OS wrapper that holds a file lock for the lifetime of a command. */
export interface RebuildLockWrapper {
	command: string;
	/** Options that make contention non-blocking and exit 75. */
	args: string[];
}

/**
 * Pick the platform's lock wrapper.
 *
 * macOS ships `lockf`; `-t 0` fails immediately instead of waiting and `-k`
 * keeps the file, which keeps the inode stable for the next run (lockf
 * removes the file on exit by default). Linux uses util-linux `flock` with
 * `-n` and `-E 75` for the same non-blocking, EX_TEMPFAIL contract.
 */
export function rebuildLockWrapper(
	platform: NodeJS.Platform,
): RebuildLockWrapper | null {
	if (platform === "darwin") {
		return { args: ["-k", "-t", "0"], command: "/usr/bin/lockf" };
	}
	if (platform === "linux") {
		return { args: ["-n", "-E", "75"], command: "/usr/bin/flock" };
	}
	return null;
}

/** Full argv that runs `exec` while holding `lockPath`. */
export function rebuildLockCommand(
	wrapper: RebuildLockWrapper,
	lockPath: string,
	exec: RebuildExecSpec,
): string[] {
	return [
		wrapper.command,
		...wrapper.args,
		lockPath,
		exec.command,
		...exec.args,
	];
}

/** Options for `runLockedRebuild`. */
export interface LockedRebuildOptions {
	/** Skip locking entirely (`--dry-run` performs no writes). */
	skip?: boolean;
	/** Re-invocation spec; defaults to the running CLI with its user args. */
	exec?: RebuildExecSpec;
	lockPath?: string;
	/** Home directory used for the default lock path. */
	home?: string;
	/** Platform override for tests. */
	platform?: NodeJS.Platform;
	/** Wrapper binary override for tests. */
	wrapperPath?: string;
}

/**
 * Re-run this rebuild under the OS lock and return its exit code.
 *
 * Returns null when the caller should continue unwrapped: the process is
 * already inside the lock (`DOT_REBUILD_LOCKED`), or the invocation does not
 * need it (`--dry-run`).
 *
 * The wrapper is required, not advisory: when it is missing the function
 * fails closed rather than running the rebuild unlocked, because an unlocked
 * nightly run is exactly the overlapping run this lock exists to prevent.
 */
export async function runLockedRebuild(
	options: LockedRebuildOptions = {},
): Promise<number | null> {
	if (options.skip) return null;
	if (process.env[REBUILD_LOCK_ENV]) return null;

	const platform = options.platform ?? process.platform;
	const wrapper = rebuildLockWrapper(platform);
	const lockPath = options.lockPath ?? rebuildLockPath(options.home);

	if (!wrapper) {
		printError(
			`No rebuild lock wrapper is available for platform "${platform}"; refusing to run unlocked`,
		);
		return 1;
	}

	const wrapperPath = options.wrapperPath ?? wrapper.command;
	if (!await exists(wrapperPath, { isFile: true })) {
		printError(
			`Rebuild lock wrapper missing at ${wrapperPath}; refusing to run unlocked`,
		);
		printInfo(
			platform === "darwin"
				? "macOS ships /usr/bin/lockf; restore it before rebuilding"
				: "Install util-linux (which provides /usr/bin/flock) before rebuilding",
		);
		return 1;
	}

	try {
		await ensureDir(dirname(lockPath));
		await touchLockFile(lockPath);
	} catch (error) {
		printError(
			`Cannot prepare the rebuild lock at ${lockPath}: ${errorMessage(error)}`,
		);
		return 1;
	}

	const exec = options.exec ??
		rebuildExecSpec(Bun.main, process.execPath, process.argv.slice(2));

	let child: Bun.Subprocess;
	try {
		child = Bun.spawn(rebuildLockCommand(wrapper, lockPath, exec), {
			env: { ...process.env, [REBUILD_LOCK_ENV]: "1" },
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
			detached: true,
		});
	} catch (error) {
		printError(
			`Failed to start the rebuild under ${wrapperPath}: ${
				errorMessage(error)
			}`,
		);
		return 1;
	}

	const removeForwarders = forwardSignals(child);
	let code: number;
	try {
		code = await child.exited;
	} finally {
		removeForwarders();
	}

	if (code === REBUILD_LOCK_CONTENTION_CODE) {
		printError(
			`Another dot rebuild is already running (lock: ${lockPath}); refusing to start a second run`,
		);
	}
	return code;
}

/**
 * Create the lock file when it is missing and leave it in place afterwards.
 *
 * Both wrappers lock an inode, so removing the file between runs would let a
 * second process create and lock a fresh inode while an older run still holds
 * the unlinked one. The file is a synchronization point, not state.
 */
async function touchLockFile(lockPath: string): Promise<void> {
	const handle = await open(lockPath, "a", 0o600);
	await handle.close();
}

/**
 * Forward termination signals to the locked child (and its process group) so
 * the wrapper and the rebuild it started stop together instead of leaving an
 * orphaned activation behind.
 */
function forwardSignals(child: Bun.Subprocess): () => void {
	const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
	const handlers = new Map<NodeJS.Signals, () => void>();

	for (const signal of signals) {
		const handler = () => {
			try {
				process.kill(-child.pid, signal);
			} catch {
				try {
					child.kill(signal);
				} catch {
					// The child already exited; nothing to forward.
				}
			}
		};
		handlers.set(signal, handler);
		process.on(signal, handler);
	}

	return () => {
		for (const [signal, handler] of handlers) {
			process.off(signal, handler);
		}
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

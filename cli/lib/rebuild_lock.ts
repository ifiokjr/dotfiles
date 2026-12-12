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
 * Ownership and lifetime invariants:
 * - The lock file defaults to the account's canonical passwd home directory
 *   (`os.userInfo().homedir`, not the mutable `HOME` env var) so caller `HOME`
 *   differences cannot split the machine-wide Darwin lock.
 * - The lock file is created once and never unlinked, keeping one stable inode.
 * - Workers never trust a bare env flag (`DOT_REBUILD_LOCKED=1`). Instead, the
 *   outer launcher creates a per-run ownership token tied to the lock file's
 *   `(dev, ino)` and launcher PID; the worker verifies that the OS lock is
 *   actually held on that inode and records itself in the lock file before
 *   continuing, then scrubs the lock env vars before starting any build tool.
 * - Termination signals (SIGINT/SIGTERM/SIGHUP) arriving at the outer launcher
 *   are forwarded to the worker PID — never to `lockf`/`flock` itself — so
 *   `lockf` keeps holding the OS lock until the worker has terminated and
 *   awaited every detached child process group.
 */

import { constants } from "node:fs";
import {
	access,
	lstat,
	mkdtemp,
	open,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isPidAlive } from "./compile.ts";
import { printError, printInfo } from "./config.ts";
import { ensureDir, exists } from "./fs.ts";
import { signalExitCode } from "./process.ts";
import { rebuildExecSpec, type RebuildExecSpec } from "./rebuild_log.ts";

/** Legacy env var kept exported for cleanup; NEVER trusted to skip locking. */
export const REBUILD_LOCK_ENV = "DOT_REBUILD_LOCKED";

/** Per-run ownership token verified against the lock inode and OS lock state. */
export const REBUILD_LOCK_TOKEN_ENV = "DOT_REBUILD_LOCK_TOKEN";

/** Path to the launcher-owned handoff file describing the active lock run. */
export const REBUILD_LOCK_HANDOFF_ENV = "DOT_REBUILD_LOCK_HANDOFF";

/** Exit code both wrappers use when another process holds the lock. */
export const REBUILD_LOCK_CONTENTION_CODE = 75;

const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type HandoffStage = "pending" | "claimed" | "logging" | "active";

interface LockHandoffState {
	dev: number;
	ino: number;
	launcherPid: number;
	lockPath: string;
	stage: HandoffStage;
	started: boolean;
	token: string;
	workerPid: number | null;
}

interface LockOwnerRecord {
	dev: number;
	ino: number;
	launcherPid: number;
	token: string;
	workerPid: number;
}

/**
 * Resolve the running OS account's canonical home directory from passwd,
 * falling back to `HOME` only when `userInfo()` is unavailable.
 */
export function resolveCanonicalHome(): string {
	try {
		const home = userInfo().homedir;
		if (home) return home;
	} catch {
		// Fall back to HOME in unusual environments without passwd entries.
	}
	return process.env.HOME ?? "";
}

/**
 * Absolute path of the stable lock file.
 *
 * When `home` is omitted, uses the account's canonical passwd home directory
 * so a caller overriding `HOME` cannot bypass the machine-wide lock.
 */
export function rebuildLockPath(home?: string): string {
	return join(
		home ?? resolveCanonicalHome(),
		".local/state/dotfiles/rebuild.lock",
	);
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
	/** Override wrapper probe check for tests using a custom fake wrapper. */
	skipOwnershipProbe?: boolean;
}

/**
 * Re-run this rebuild under the OS lock and return its exit code.
 *
 * Returns null when the caller should continue unwrapped: `--dry-run`, or
 * when this process holds a verified lock ownership handoff tied to the real
 * lock inode and a live OS lock.
 *
 * A forged or stale environment variable (`DOT_REBUILD_LOCKED=1`, stale token,
 * dead launcher, unlocked file, mismatched inode) never skips lock acquisition.
 */
export async function runLockedRebuild(
	options: LockedRebuildOptions = {},
): Promise<number | null> {
	if (options.skip) return null;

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
	if (!await isExecutableFile(wrapperPath)) {
		printError(
			`Rebuild lock wrapper missing or not executable at ${wrapperPath}; refusing to run unlocked`,
		);
		printInfo(
			platform === "darwin"
				? "macOS ships /usr/bin/lockf; restore it before rebuilding"
				: "Install util-linux (which provides /usr/bin/flock) before rebuilding",
		);
		return 1;
	}

	const effectiveWrapper: RebuildLockWrapper = {
		args: wrapper.args,
		command: wrapperPath,
	};

	if (
		await verifyAndClaimLockOwnership(
			lockPath,
			effectiveWrapper,
			options.skipOwnershipProbe === true,
		)
	) {
		return null;
	}

	let lockStat: { dev: number; ino: number };
	try {
		await ensureDir(dirname(lockPath));
		await touchLockFile(lockPath);
		const info = await stat(lockPath);
		lockStat = { dev: info.dev, ino: info.ino };
	} catch (error) {
		printError(
			`Cannot prepare the rebuild lock at ${lockPath}: ${errorMessage(error)}`,
		);
		return 1;
	}

	const exec = options.exec ??
		rebuildExecSpec(Bun.main, process.execPath, process.argv.slice(2));

	const handoffDir = await mkdtemp(join(tmpdir(), "dot-rebuild-lock-"));
	const handoffPath = join(handoffDir, "handoff.json");
	const childPidPath = join(handoffDir, "child.pid");
	const token = crypto.randomUUID();

	const initialHandoff: LockHandoffState = {
		dev: lockStat.dev,
		ino: lockStat.ino,
		launcherPid: process.pid,
		lockPath: resolve(lockPath),
		stage: "pending",
		started: false,
		token,
		workerPid: null,
	};

	try {
		await writeJsonAtomic(handoffPath, initialHandoff);

		// POSIX trampoline writes the worker's exact PID the moment the OS
		// wrapper acquires the lock, then `exec "$@"` replaces the shell with
		// `exec.command` using the same PID. This lets us:
		// 1. Distinguish contention exit 75 from a worker that ran and exited 75.
		// 2. Forward SIGINT/SIGTERM directly to the worker without killing
		//    `lockf` (which would drop the OS lock prematurely).
		const trampolineExec: RebuildExecSpec = {
			args: [
				"-c",
				'printf "%s\\n" "$$" > "$1"; shift; exec "$@"',
				"_",
				childPidPath,
				exec.command,
				...exec.args,
			],
			command: "/bin/sh",
		};

		const childEnv: Record<string, string | undefined> = {
			...process.env,
			[REBUILD_LOCK_HANDOFF_ENV]: handoffPath,
			[REBUILD_LOCK_TOKEN_ENV]: token,
		};
		delete childEnv[REBUILD_LOCK_ENV];

		let child: Bun.Subprocess;
		try {
			child = Bun.spawn(
				rebuildLockCommand(effectiveWrapper, lockPath, trampolineExec),
				{
					// Detach in non-TTY contexts so a process-group SIGTERM hits
					// the outer CLI first instead of killing `lockf` directly.
					// Interactive TTYs stay attached so `sudo -v` keeps `/dev/tty`
					// (and `lockf` already waits for its child on interactive SIGINT).
					detached: !process.stdin.isTTY,
					env: childEnv,
					stderr: "inherit",
					stdin: "inherit",
					stdout: "inherit",
				},
			);
		} catch (error) {
			printError(
				`Failed to start the rebuild under ${wrapperPath}: ${
					errorMessage(error)
				}`,
			);
			return 1;
		}

		const removeForwarders = forwardSignalsToWorker(
			child,
			handoffPath,
			childPidPath,
		);
		let rawCode: number;
		try {
			rawCode = await child.exited;
		} finally {
			removeForwarders();
		}

		const code = typeof child.signalCode === "string"
			? signalExitCode(child.signalCode)
			: rawCode;
		const workerStarted = await didWorkerStart(handoffPath, childPidPath);

		if (code === REBUILD_LOCK_CONTENTION_CODE && !workerStarted) {
			printError(
				`Another dot rebuild is already running (lock: ${lockPath}); refusing to start a second run`,
			);
		}
		return code;
	} finally {
		await rm(handoffDir, { force: true, recursive: true }).catch(() => {});
	}
}

/**
 * Authorize the single logged re-exec inside `runLoggedRebuild` to reuse this
 * verified lock ownership handoff.
 */
export async function prepareLockHandoffForLogging(): Promise<void> {
	const handoffPath = process.env[REBUILD_LOCK_HANDOFF_ENV];
	const token = process.env[REBUILD_LOCK_TOKEN_ENV];
	if (!handoffPath || !token) return;

	const state = await readVerifiedHandoff(handoffPath, token);
	if (!state) return;

	await writeJsonAtomic(handoffPath, {
		...state,
		stage: "logging",
	} satisfies LockHandoffState).catch(() => {});
}

/**
 * Finalize lock ownership for the active worker and scrub lock handoff env
 * vars so no build tool, activation script, or hook inherits them.
 */
export async function clearRebuildLockEnv(): Promise<void> {
	const handoffPath = process.env[REBUILD_LOCK_HANDOFF_ENV];
	const token = process.env[REBUILD_LOCK_TOKEN_ENV];

	if (handoffPath && token) {
		const state = await readVerifiedHandoff(handoffPath, token);
		if (state) {
			await writeJsonAtomic(handoffPath, {
				...state,
				stage: "active",
				started: true,
				workerPid: process.pid,
			} satisfies LockHandoffState).catch(() => {});
			await writeLockOwnerInPlace(state.lockPath, {
				dev: state.dev,
				ino: state.ino,
				launcherPid: state.launcherPid,
				token,
				workerPid: process.pid,
			}).catch(() => {});
		}
	}

	delete process.env[REBUILD_LOCK_TOKEN_ENV];
	delete process.env[REBUILD_LOCK_HANDOFF_ENV];
	delete process.env[REBUILD_LOCK_ENV];
}

/** Read the active worker PID recorded in a lock handoff file, if any. */
export async function readLockWorkerPid(
	handoffPath = process.env[REBUILD_LOCK_HANDOFF_ENV],
): Promise<number | null> {
	if (!handoffPath) return null;
	const state = await readHandoffRaw(handoffPath);
	if (!state || typeof state.workerPid !== "number" || state.workerPid <= 0) {
		return null;
	}
	return state.workerPid;
}

/**
 * Verify that this process legitimately entered through `runLockedRebuild` and
 * that the OS lock on `lockPath`'s exact inode is currently held.
 */
async function verifyAndClaimLockOwnership(
	lockPath: string,
	wrapper: RebuildLockWrapper,
	skipProbe: boolean,
): Promise<boolean> {
	const token = process.env[REBUILD_LOCK_TOKEN_ENV];
	const handoffPath = process.env[REBUILD_LOCK_HANDOFF_ENV];
	if (!token || !handoffPath || !UUID_PATTERN.test(token)) {
		return false;
	}

	const state = await readVerifiedHandoff(handoffPath, token);
	if (!state) return false;

	if (resolve(state.lockPath) !== resolve(lockPath)) return false;
	if (state.stage !== "pending" && state.stage !== "logging") return false;
	if (!isPidAlive(state.launcherPid)) return false;

	const lockInfo = await lstat(lockPath).catch(() => null);
	if (!lockInfo || !lockInfo.isFile()) return false;
	if (lockInfo.dev !== state.dev || lockInfo.ino !== state.ino) return false;

	// Confirm the OS lock on this inode is ACTUALLY held right now (a stale or
	// forged handoff pointing at an unlocked file fails this probe).
	if (!skipProbe && !await isOsLockCurrentlyHeld(wrapper, lockPath)) {
		return false;
	}

	const existingOwner = await readLockOwner(lockPath);
	if (state.stage === "logging") {
		if (!existingOwner || existingOwner.token !== token) return false;
	} else if (
		existingOwner &&
		existingOwner.token !== token &&
		existingOwner.launcherPid !== state.launcherPid &&
		isPidAlive(existingOwner.launcherPid)
	) {
		return false;
	}

	const owner: LockOwnerRecord = {
		dev: state.dev,
		ino: state.ino,
		launcherPid: state.launcherPid,
		token,
		workerPid: process.pid,
	};
	await writeLockOwnerInPlace(lockPath, owner);
	await writeJsonAtomic(handoffPath, {
		...state,
		stage: state.stage === "pending" ? "claimed" : "active",
		started: true,
		workerPid: process.pid,
	} satisfies LockHandoffState);

	return true;
}

async function isOsLockCurrentlyHeld(
	wrapper: RebuildLockWrapper,
	lockPath: string,
): Promise<boolean> {
	const trueBin = await exists("/usr/bin/true", { isFile: true })
		? "/usr/bin/true"
		: "/bin/true";
	try {
		const probe = Bun.spawn(
			[wrapper.command, ...wrapper.args, lockPath, trueBin],
			{
				stderr: "ignore",
				stdin: "ignore",
				stdout: "ignore",
			},
		);
		const code = await probe.exited;
		return code === REBUILD_LOCK_CONTENTION_CODE;
	} catch {
		return false;
	}
}

async function isExecutableFile(path: string): Promise<boolean> {
	try {
		const info = await stat(path);
		if (!info.isFile()) return false;
		await access(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function readVerifiedHandoff(
	handoffPath: string,
	expectedToken: string,
): Promise<LockHandoffState | null> {
	const info = await lstat(handoffPath).catch(() => null);
	if (!info || !info.isFile()) return null;
	if (process.getuid && info.uid !== process.getuid()) return null;

	const state = await readHandoffRaw(handoffPath);
	if (!state || state.token !== expectedToken) return null;
	return state;
}

async function readHandoffRaw(
	handoffPath: string,
): Promise<LockHandoffState | null> {
	try {
		const raw = JSON.parse(await readFile(handoffPath, "utf8")) as unknown;
		if (!isObject(raw)) return null;
		if (
			typeof raw.token !== "string" ||
			typeof raw.lockPath !== "string" ||
			typeof raw.dev !== "number" ||
			typeof raw.ino !== "number" ||
			typeof raw.launcherPid !== "number" ||
			typeof raw.stage !== "string" ||
			typeof raw.started !== "boolean"
		) {
			return null;
		}
		if (
			raw.stage !== "pending" &&
			raw.stage !== "claimed" &&
			raw.stage !== "logging" &&
			raw.stage !== "active"
		) {
			return null;
		}
		const workerPid = typeof raw.workerPid === "number" ? raw.workerPid : null;
		return {
			dev: raw.dev,
			ino: raw.ino,
			launcherPid: raw.launcherPid,
			lockPath: raw.lockPath,
			stage: raw.stage,
			started: raw.started,
			token: raw.token,
			workerPid,
		};
	} catch {
		return null;
	}
}

async function readLockOwner(
	lockPath: string,
): Promise<LockOwnerRecord | null> {
	try {
		const text = (await readFile(lockPath, "utf8")).trim();
		if (!text) return null;
		const raw = JSON.parse(text) as unknown;
		if (!isObject(raw)) return null;
		if (
			typeof raw.token !== "string" ||
			typeof raw.launcherPid !== "number" ||
			typeof raw.workerPid !== "number" ||
			typeof raw.dev !== "number" ||
			typeof raw.ino !== "number"
		) {
			return null;
		}
		return {
			dev: raw.dev,
			ino: raw.ino,
			launcherPid: raw.launcherPid,
			token: raw.token,
			workerPid: raw.workerPid,
		};
	} catch {
		return null;
	}
}

/**
 * Write lock ownership metadata in place without unlinking or renaming
 * `lockPath`, keeping the locked inode and OS lock completely intact.
 */
async function writeLockOwnerInPlace(
	lockPath: string,
	owner: LockOwnerRecord,
): Promise<void> {
	const flags = constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW;
	const handle = await open(lockPath, flags, 0o600);
	try {
		await handle.writeFile(`${JSON.stringify(owner)}\n`, "utf8");
	} finally {
		await handle.close();
	}
}

async function writeJsonAtomic(path: string, data: unknown): Promise<void> {
	const temp = `${path}.${crypto.randomUUID()}.tmp`;
	await writeFile(temp, `${JSON.stringify(data)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	try {
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => {});
		throw error;
	}
}

async function didWorkerStart(
	handoffPath: string,
	childPidPath: string,
): Promise<boolean> {
	const state = await readHandoffRaw(handoffPath);
	if (state?.started) return true;
	const pid = await readPidFile(childPidPath);
	return pid !== null;
}

async function readPidFile(path: string): Promise<number | null> {
	try {
		const value = Number.parseInt((await readFile(path, "utf8")).trim(), 10);
		return Number.isSafeInteger(value) && value > 0 ? value : null;
	} catch {
		return null;
	}
}

/**
 * Create the lock file when it is missing and leave it in place afterwards.
 *
 * Both wrappers lock an inode, so removing the file between runs would let a
 * second process create and lock a fresh inode while an older run still holds
 * the unlinked one.
 */
async function touchLockFile(lockPath: string): Promise<void> {
	const flags = constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY |
		constants.O_NOFOLLOW;
	const handle = await open(lockPath, flags, 0o600);
	await handle.close();
}

/**
 * Forward termination signals to the worker running INSIDE `lockf`/`flock` —
 * never to the lock wrapper itself.
 *
 * Apple's `lockf` exits immediately on SIGTERM (releasing the OS lock before
 * its children stop). Signaling only the worker lets the worker cleanly drain
 * and kill all detached `runProcess` child groups before exiting, so `lockf`
 * holds the OS lock until every last child is gone.
 */
function forwardSignalsToWorker(
	wrapperChild: Bun.Subprocess,
	handoffPath: string,
	childPidPath: string,
): () => void {
	const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
	const handlers = new Map<NodeJS.Signals, () => void>();
	const state = { exited: false };
	void wrapperChild.exited.then(() => {
		state.exited = true;
	}).catch(() => {
		state.exited = true;
	});

	for (const signal of signals) {
		const handler = () => {
			void (async () => {
				const deadline = Date.now() + 500;
				let targetPid: number | null = null;
				while (!state.exited && Date.now() < deadline) {
					const handoff = await readHandoffRaw(handoffPath);
					targetPid = handoff?.workerPid ?? await readPidFile(childPidPath);
					if (targetPid !== null) break;
					await Bun.sleep(15);
				}

				if (targetPid !== null) {
					try {
						process.kill(targetPid, signal);
						return;
					} catch {
						// Worker may have already exited; fall through.
					}
				}
			})();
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

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

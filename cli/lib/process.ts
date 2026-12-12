/**
 * Bounded subprocess execution and signal-safe shutdown registry for rebuilds.
 *
 * `runCommand` in `config.ts` deliberately has no timeout: it is used by
 * short, interactive commands elsewhere in the CLI. Rebuild steps instead
 * need a wall-clock ceiling so a hung `git fetch`, `nh build`, or package
 * manager can never wedge a nightly run forever.
 *
 * Every command runs in its own detached process group so both timeouts and
 * SIGINT/SIGTERM cancellation can terminate the leader and every descendant it
 * spawned:
 * - Escalation sends SIGTERM first and keeps probing `kill(-pgid, 0)` until
 *   the entire process group is gone (even if the leader exited first),
 *   escalating to SIGKILL after the grace period if any descendant survives.
 * - Pipe draining is bounded once the process group is done, so a stray
 *   outside process that inherited a pipe fd cannot hang the CLI forever.
 * - Active processes are tracked in a module-level registry so the rebuild
 *   worker forwards SIGINT/SIGTERM to every in-flight group and confirms they
 *   are gone before exiting (which keeps the OS rebuild lock held until all
 *   work has actually stopped).
 *
 * There is no idle/output-based timeout. A cold Nix build can be silent for a
 * long time while it downloads or evaluates, so only wall-clock deadlines
 * count.
 */

import { constants as osConstants } from "node:os";
import { errorCode } from "./fs.ts";

/** Default grace between SIGTERM and SIGKILL when a timeout or cancellation fires. */
export const PROCESS_KILL_GRACE_MS = 5000;

/** Max time to wait for a pipe EOF after the child and its group have ended. */
export const PROCESS_PIPE_DRAIN_MS = 1000;

const GROUP_POLL_INTERVAL_MS = 25;
const SIGKILL_CONFIRM_WAIT_MS = 2000;

/** Which standard stream to wire for a child process. */
export type ProcessStdio = "inherit" | "ignore" | "pipe";

/** Options for `runProcess`. */
export interface ProcessOptions {
	cwd?: string;
	/** Extra environment values merged over the current process environment. */
	env?: Record<string, string>;
	/**
	 * Replace `process.env` entirely instead of merging onto it. Used for
	 * privileged commands that must run with a controlled environment.
	 */
	replaceEnv?: boolean;
	stdin?: ProcessStdio;
	stdout?: ProcessStdio;
	stderr?: ProcessStdio;
	/** Wall-clock ceiling for the command. No timeout when undefined. */
	timeoutMs?: number;
	/** Grace between SIGTERM and SIGKILL; defaults to `PROCESS_KILL_GRACE_MS`. */
	killGraceMs?: number;
	/** Max ms to wait for pipe EOF after process-group exit (default 1000ms). */
	pipeDrainTimeoutMs?: number;
	/** Called with the spawned process and again with null after it exits. */
	onSpawn?: (proc: Bun.Subprocess | null) => void;
}

/** Result of one bounded command. */
export interface ProcessResult {
	code: number;
	/** Captured stdout; empty unless `stdout: "pipe"`. */
	stdout: string;
	/** Captured stderr; empty unless `stderr: "pipe"`. */
	stderr: string;
	success: boolean;
	timedOut: boolean;
	/** Non-null when the command was ended by a shutdown signal. */
	cancelledBy?: NodeJS.Signals;
}

/** Thrown when code tries to start a new command while shutdown is active. */
export class ProcessShutdownError extends Error {
	readonly signal: NodeJS.Signals;

	constructor(signal: NodeJS.Signals) {
		super(`Refusing to start subprocess while shutting down (${signal})`);
		this.name = "ProcessShutdownError";
		this.signal = signal;
	}
}

interface ActiveProcessEntry {
	proc: Bun.Subprocess;
	killGraceMs: number;
	/** Trigger group termination once and await full completion. */
	cancel: (signal: NodeJS.Signals, graceMs?: number) => Promise<void>;
}

const activeProcesses = new Set<ActiveProcessEntry>();
let activeShutdownSignal: NodeJS.Signals | null = null;

/** Number of subprocesses currently tracked by the shutdown registry. */
export function activeProcessCount(): number {
	return activeProcesses.size;
}

/** Check whether any process still belongs to process group `pgid`. */
export function isProcessGroupAlive(pgid: number): boolean {
	if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
}

/**
 * Terminate a detached child's entire process group and wait until it is gone.
 *
 * Sends `signal` to `-pgid`, then polls `kill(-pgid, 0)` up to `graceMs` so a
 * TERM-resistant descendant cannot survive just because the group leader exited
 * immediately. If anything in the group is still alive when the grace period
 * expires, delivers `SIGKILL` to `-pgid` and waits until the group clears.
 */
export async function terminateProcessGroup(
	proc: Pick<Bun.Subprocess, "pid" | "kill" | "exited">,
	signal: NodeJS.Signals = "SIGTERM",
	graceMs = PROCESS_KILL_GRACE_MS,
): Promise<void> {
	const pgid = proc.pid;
	signalProcessGroup(proc, signal);

	const graceDeadline = Date.now() + Math.max(0, graceMs);
	while (Date.now() < graceDeadline) {
		if (!isProcessGroupAlive(pgid)) {
			await Promise.race([proc.exited, Bun.sleep(100)]).catch(() => {});
			return;
		}
		const remaining = Math.max(1, graceDeadline - Date.now());
		await Bun.sleep(Math.min(GROUP_POLL_INTERVAL_MS, remaining));
	}

	if (isProcessGroupAlive(pgid)) {
		signalProcessGroup(proc, "SIGKILL");
		const killDeadline = Date.now() + SIGKILL_CONFIRM_WAIT_MS;
		while (Date.now() < killDeadline && isProcessGroupAlive(pgid)) {
			await Bun.sleep(GROUP_POLL_INTERVAL_MS);
		}
	}

	await Promise.race([proc.exited, Bun.sleep(500)]).catch(() => {});
}

/**
 * Forward `signal` to every tracked child process group and wait until all of
 * them are gone (escalating to SIGKILL after `graceMs` if needed).
 */
export async function shutdownActiveProcesses(
	signal: NodeJS.Signals,
	options: { graceMs?: number } = {},
): Promise<void> {
	const snapshot = [...activeProcesses];
	await Promise.all(
		snapshot.map((entry) =>
			entry.cancel(signal, options.graceMs ?? entry.killGraceMs).catch(() => {})
		),
	);
}

/**
 * Install process-level SIGINT/SIGTERM/SIGHUP handlers that cleanly terminate
 * every active `runProcess` child group, run `onBeforeExit`, and only then
 * exit with `128 + signal`.
 *
 * Keeping the CLI alive until all detached build/activation process groups are
 * confirmed gone guarantees that an outer OS lock (`lockf`/`flock`) is never
 * released while a child is still mutating the machine.
 */
export function installProcessShutdownHandlers(
	onBeforeExit?: (
		signal: NodeJS.Signals,
		exitCode: number,
	) => Promise<void> | void,
	options: {
		graceMs?: number;
		exit?: (code: number) => void;
	} = {},
): () => void {
	const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
	const handlers = new Map<NodeJS.Signals, () => void>();
	let handling = false;

	for (const signal of signals) {
		const handler = () => {
			if (handling) return;
			handling = true;
			activeShutdownSignal = signal;
			const exitCode = signalExitCode(signal);
			void (async () => {
				try {
					await shutdownActiveProcesses(signal, { graceMs: options.graceMs });
				} finally {
					try {
						await onBeforeExit?.(signal, exitCode);
					} finally {
						const exit = options.exit ?? ((code: number) => process.exit(code));
						exit(exitCode);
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
		activeShutdownSignal = null;
	};
}

/**
 * Run a command, optionally killing its process group after `timeoutMs`.
 *
 * The child is spawned detached so it owns a process group; a timeout or
 * shutdown signal targets `-pid`, which reaches the command and every child it
 * started. The deadline starts immediately after spawn.
 */
export async function runProcess(
	cmd: string[],
	options: ProcessOptions = {},
): Promise<ProcessResult> {
	if (activeShutdownSignal !== null) {
		throw new ProcessShutdownError(activeShutdownSignal);
	}

	const env = options.replaceEnv
		? { ...options.env }
		: options.env
		? { ...process.env, ...options.env }
		: { ...process.env };

	const proc = Bun.spawn(cmd, {
		cwd: options.cwd,
		env,
		stdin: options.stdin ?? "inherit",
		stdout: options.stdout ?? "inherit",
		stderr: options.stderr ?? "inherit",
		detached: true,
	});

	const killGraceMs = options.killGraceMs ?? PROCESS_KILL_GRACE_MS;
	const pipeDrainTimeoutMs = options.pipeDrainTimeoutMs ??
		PROCESS_PIPE_DRAIN_MS;

	let timeout: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	let cancelledBy: NodeJS.Signals | undefined;
	let terminationPromise: Promise<void> | null = null;

	const startTermination = (
		signal: NodeJS.Signals,
		graceMs: number,
	): Promise<void> => {
		if (!terminationPromise) {
			terminationPromise = terminateProcessGroup(proc, signal, graceMs);
		}
		return terminationPromise;
	};

	// Start the wall-clock deadline immediately after spawn before wiring stream
	// readers or hooks so setup overhead never extends the budget.
	if (options.timeoutMs !== undefined) {
		timeout = setTimeout(() => {
			timedOut = true;
			void startTermination("SIGTERM", killGraceMs);
		}, options.timeoutMs);
	}

	const entry: ActiveProcessEntry = {
		cancel: (signal, graceMs) => {
			cancelledBy ??= signal;
			return startTermination(signal, graceMs ?? killGraceMs);
		},
		killGraceMs,
		proc,
	};
	activeProcesses.add(entry);
	options.onSpawn?.(proc);

	let resolveGroupDone!: () => void;
	const groupDone = new Promise<void>((resolve) => {
		resolveGroupDone = resolve;
	});

	const stdoutPromise = options.stdout === "pipe"
		? drainPipe(proc.stdout, pipeDrainTimeoutMs, groupDone)
		: Promise.resolve("");
	const stderrPromise = options.stderr === "pipe"
		? drainPipe(proc.stderr, pipeDrainTimeoutMs, groupDone)
		: Promise.resolve("");

	try {
		const code = await proc.exited;
		if (timeout !== undefined) {
			clearTimeout(timeout);
			timeout = undefined;
		}
		// If a timeout or shutdown cancellation triggered, wait for full
		// process-group termination (including SIGKILL escalation if a
		// descendant ignored SIGTERM after the leader exited).
		if (terminationPromise !== null) {
			await terminationPromise;
		}
		resolveGroupDone();

		const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
		const exitCode = typeof proc.signalCode === "string"
			? signalExitCode(proc.signalCode)
			: cancelledBy && code === 0
			? signalExitCode(cancelledBy)
			: code;

		return {
			...(cancelledBy ? { cancelledBy } : {}),
			code: exitCode,
			stderr,
			stdout,
			success: !timedOut && cancelledBy === undefined && exitCode === 0,
			timedOut,
		};
	} finally {
		if (timeout !== undefined) clearTimeout(timeout);
		resolveGroupDone();
		activeProcesses.delete(entry);
		options.onSpawn?.(null);
	}
}

/**
 * Drain a subprocess pipe continuously, bounding the wait after the process
 * group exits so an outside fd holder that escaped the group cannot hang us.
 */
async function drainPipe(
	stream: ReadableStream<Uint8Array> | number | null | undefined,
	waitAfterExitMs: number,
	groupDone: Promise<void>,
): Promise<string> {
	if (!stream || typeof stream === "number") return "";

	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let output = "";
	let doneReading = false;

	const readLoop = (async () => {
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) output += decoder.decode(value, { stream: true });
			}
			output += decoder.decode();
		} catch {
			// Stream was cancelled after the bounded post-exit drain wait.
		} finally {
			doneReading = true;
		}
	})();

	await groupDone;
	if (!doneReading) {
		await Promise.race([readLoop, Bun.sleep(Math.max(0, waitAfterExitMs))]);
		if (!doneReading) {
			await Promise.race([
				reader.cancel().catch(() => {}),
				Bun.sleep(100),
			]);
			await Promise.race([readLoop, Bun.sleep(100)]);
		}
	}

	return output;
}

/**
 * Signal a detached child's whole process group, falling back to the child
 * alone when the group is already gone or cannot be signalled.
 */
export function signalProcessGroup(
	proc: Pick<Bun.Subprocess, "pid" | "kill">,
	signal: NodeJS.Signals,
): void {
	try {
		process.kill(-proc.pid, signal);
	} catch {
		try {
			proc.kill(signal);
		} catch {
			// The process already exited; nothing left to signal.
		}
	}
}

/** OS-specific numeric value of a signal name, from `node:os` constants. */
export function signalNumber(signal: NodeJS.Signals): number {
	const value = osConstants.signals[signal];
	return typeof value === "number" ? value : 1;
}

/** Shell-convention exit code (128 + signal number) for a signal name. */
export function signalExitCode(signal: NodeJS.Signals): number {
	return 128 + signalNumber(signal);
}

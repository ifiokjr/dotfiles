/**
 * Bounded subprocess execution for the rebuild flow.
 *
 * `runCommand` in `config.ts` deliberately has no timeout: it is used by
 * short, interactive commands elsewhere in the CLI. Rebuild steps instead
 * need a wall-clock ceiling so a hung `git fetch`, `nh build`, or package
 * manager can never wedge a nightly run forever. Timeouts kill the whole
 * process group (SIGTERM first, SIGKILL after a grace period) because most
 * rebuild commands are shells or wrappers that leave children behind.
 *
 * There is no idle/output-based timeout. A cold Nix build can be silent for a
 * long time while it downloads or evaluates, so only wall-clock deadlines
 * count.
 */

/** Default grace between SIGTERM and SIGKILL when a timeout fires. */
export const PROCESS_KILL_GRACE_MS = 5000;

/** Which standard stream to wire for a child process. */
export type ProcessStdio = "inherit" | "ignore" | "pipe";

/** Options for `runProcess`. */
export interface ProcessOptions {
	cwd?: string;
	/** Extra environment values merged over the current process environment. */
	env?: Record<string, string>;
	stdin?: ProcessStdio;
	stdout?: ProcessStdio;
	stderr?: ProcessStdio;
	/** Wall-clock ceiling for the command. No timeout when undefined. */
	timeoutMs?: number;
	/** Grace between SIGTERM and SIGKILL; defaults to `PROCESS_KILL_GRACE_MS`. */
	killGraceMs?: number;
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
}

/**
 * Run a command, optionally killing its process group after `timeoutMs`.
 *
 * The child is spawned detached so it owns a process group; a timeout signals
 * `-pid`, which reaches the command and every child it started. The result
 * reports `timedOut` so callers can distinguish a deadline from a real
 * command failure and avoid reporting a bogus exit code.
 */
export async function runProcess(
	cmd: string[],
	options: ProcessOptions = {},
): Promise<ProcessResult> {
	const proc = Bun.spawn(cmd, {
		cwd: options.cwd,
		env: options.env ? { ...process.env, ...options.env } : { ...process.env },
		stdin: options.stdin ?? "inherit",
		stdout: options.stdout ?? "inherit",
		stderr: options.stderr ?? "inherit",
		detached: true,
	});
	options.onSpawn?.(proc);

	const stdoutPromise = options.stdout === "pipe" && proc.stdout
		? new Response(proc.stdout).text()
		: Promise.resolve("");
	const stderrPromise = options.stderr === "pipe" && proc.stderr
		? new Response(proc.stderr).text()
		: Promise.resolve("");

	let timeout: ReturnType<typeof setTimeout> | undefined;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;

	if (options.timeoutMs !== undefined) {
		timeout = setTimeout(() => {
			timedOut = true;
			signalProcessGroup(proc, "SIGTERM");
			killTimer = setTimeout(
				() => signalProcessGroup(proc, "SIGKILL"),
				options.killGraceMs ?? PROCESS_KILL_GRACE_MS,
			);
		}, options.timeoutMs);
	}

	try {
		const [code, stdout, stderr] = await Promise.all([
			proc.exited,
			stdoutPromise,
			stderrPromise,
		]);
		// Bun resolves `exited` with 128+signal for a signalled child, but
		// compute it from `signalCode` when present so the mapping does not
		// depend on that detail.
		const exitCode = typeof proc.signalCode === "string"
			? 128 + signalNumber(proc.signalCode)
			: code;
		return {
			code: exitCode,
			stderr,
			stdout,
			success: !timedOut && exitCode === 0,
			timedOut,
		};
	} finally {
		if (timeout !== undefined) clearTimeout(timeout);
		if (killTimer !== undefined) clearTimeout(killTimer);
		options.onSpawn?.(null);
	}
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

/** Numeric value of a signal name used to compute a shell-style exit code. */
function signalNumber(signal: NodeJS.Signals): number {
	const signals: Partial<Record<NodeJS.Signals, number>> = {
		SIGHUP: 1,
		SIGINT: 2,
		SIGQUIT: 3,
		SIGKILL: 9,
		SIGTERM: 15,
	};
	return signals[signal] ?? 1;
}

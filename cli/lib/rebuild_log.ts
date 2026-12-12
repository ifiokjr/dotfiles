/**
 * Rebuild log — every `dot rebuild` appends its full stdout and stderr to a
 * per-machine log file, success or failure, so rebuild warnings and errors
 * can be diagnosed after the fact.
 *
 * The rebuild action re-executes itself inside a `bash -c` pipeline that
 * merges stderr into stdout and tees everything into the log, so the log and
 * the terminal stay identical without touching any print helper or command
 * runner. Sessions are delimited by header and footer lines, and the log is
 * capped by trimming its oldest lines once it grows past the size limit.
 *
 * The default log path, `~/.local/state/dotfiles/rebuild.log`, is the same
 * file the launchd fleet flow redirects stdout and stderr into, so unattended
 * and interactive rebuilds share one history.
 */

import { constants } from "node:fs";
import { appendFile, open, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { printError, printWarning, shellQuote } from "./config.ts";
import { ensureDir } from "./fs.ts";
import { signalExitCode } from "./process.ts";

/** Env marker set on the logged child so it does not re-wrap itself. */
export const REBUILD_LOG_ENV = "DOT_REBUILD_LOG_ACTIVE";

/** Hard cap for the rebuild log. */
export const REBUILD_LOG_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Tail size kept after a trim. Trimming to just under the cap would hit the
 * cap again on the next run and rewrite the file every time; keeping a
 * smaller tail amortizes the rewrite across several rebuilds.
 */
export const REBUILD_LOG_KEEP_BYTES = 8 * 1024 * 1024;

/** Absolute path of the rebuild log inside a home directory. */
export function rebuildLogPath(home = process.env.HOME ?? ""): string {
	return join(home, ".local/state/dotfiles/rebuild.log");
}

/**
 * Cap the log at `maxBytes` by dropping its oldest content, keeping roughly
 * the last `keepBytes` rounded down to a line boundary, so the log never
 * starts mid-line and the cut never splits a multibyte UTF-8 character (a
 * newline byte never occurs inside one). Returns true when the log was
 * rewritten.
 */
export async function trimRebuildLog(
	logPath: string,
	maxBytes = REBUILD_LOG_MAX_BYTES,
	keepBytes = REBUILD_LOG_KEEP_BYTES,
): Promise<boolean> {
	const info = await stat(logPath).catch(() => null);
	if (!info?.isFile() || info.size <= maxBytes) return false;

	const tail = await readTail(logPath, info.size - keepBytes);
	const newline = tail.indexOf(0x0a);
	const kept = newline === -1 ? new Uint8Array(0) : tail.subarray(newline + 1);

	// Rewrite through a temp file so a crash mid-trim leaves the previous log
	// intact instead of a half-written one.
	const tempPath = `${logPath}.${crypto.randomUUID()}.tmp`;
	await writeFile(tempPath, kept, { mode: 0o600 });
	await rename(tempPath, logPath);
	return true;
}

/** Read the log from `from` bytes to the end of the file. */
async function readTail(logPath: string, from: number): Promise<Uint8Array> {
	const handle = await open(logPath, "r");
	try {
		const chunks: Uint8Array[] = [];
		let total = 0;
		let position = Math.max(0, from);

		// Reads may return fewer bytes than requested, so loop until EOF.
		while (true) {
			const buffer = new Uint8Array(64 * 1024);
			const { bytesRead } = await handle.read(
				buffer,
				0,
				buffer.length,
				position,
			);
			if (bytesRead === 0) break;
			chunks.push(buffer.subarray(0, bytesRead));
			total += bytesRead;
			position += bytesRead;
		}

		const tail = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			tail.set(chunk, offset);
			offset += chunk.length;
		}
		return tail;
	} finally {
		await handle.close();
	}
}

/** Append the header line that marks the start of one rebuild session. */
export async function writeRebuildLogHeader(
	logPath: string,
	args: string[],
): Promise<void> {
	const line =
		`\n=== dot ${args.join(" ")} — ${new Date().toISOString()} (pid ${process.pid}) ===\n`;
	// The leading newline keeps the header on its own line even when the
	// previous run was killed mid-output.
	await appendFile(logPath, line, { encoding: "utf8", mode: 0o600 });
}

/** Append the footer line recording how one rebuild session ended. */
export async function writeRebuildLogFooter(
	logPath: string,
	code: number,
	startedAtMs: number,
): Promise<void> {
	const line =
		`\n=== exit ${code} — ${new Date().toISOString()} (${
			formatDuration(Date.now() - startedAtMs)
		}) ===\n`;
	// Open without O_CREAT so a log moved away mid-run fails rather than
	// creating an orphan footer-only file.
	const handle = await open(logPath, constants.O_WRONLY | constants.O_APPEND);
	try {
		await handle.write(line, undefined, "utf8");
	} finally {
		await handle.close();
	}
}

/** Format a duration as "42s", "3m 05s", or "1h 02m 03s". */
export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.round(ms / 1000));
	const seconds = totalSeconds % 60;
	const minutes = Math.floor(totalSeconds / 60) % 60;
	const hours = Math.floor(totalSeconds / 3600);
	if (hours > 0) {
		return `${hours}h ${pad2(minutes)}m ${pad2(seconds)}s`;
	}
	if (minutes > 0) return `${minutes}m ${pad2(seconds)}s`;
	return `${seconds}s`;
}

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

/** How to re-invoke this CLI for the logged run. */
export interface RebuildExecSpec {
	command: string;
	args: string[];
}

function isCompiledBunMain(mainModule: string): boolean {
	const normalized = mainModule.startsWith("file://")
		? fileURLToPath(mainModule)
		: mainModule;
	return normalized.startsWith("/$bunfs/") ||
		normalized.includes("/~BUN/") ||
		normalized.includes("\\~BUN\\");
}

/**
 * Resolve how to re-invoke this CLI with the same rebuild invocation.
 *
 * Compiled Bun binaries (the installed `dotfiles`) re-exec `process.execPath`
 * directly with the original arguments; Bun reports a virtual `/$bunfs/...`
 * main module path and sets `execPath` to the compiled executable. Source runs
 * (`bun cli.ts` / `bun run dev`) re-invoke the `bun` interpreter on the entry
 * module path so execution works from any cwd.
 */
export function rebuildExecSpec(
	mainModule: string,
	execPath: string,
	args: string[],
): RebuildExecSpec {
	const execName = basename(execPath).toLowerCase();
	const isBunInterpreter = execName === "bun" || execName === "bun.exe";
	if (!isBunInterpreter || isCompiledBunMain(mainModule)) {
		return { command: execPath, args: [...args] };
	}

	const mainPath = mainModule.startsWith("file://")
		? fileURLToPath(mainModule)
		: mainModule;
	return {
		command: execPath,
		args: [mainPath, ...args],
	};
}

/**
 * The bash pipeline that runs the rebuild inside the log: stderr merges into
 * stdout, everything appends to the log, the terminal still sees the live
 * output, and pipefail preserves the rebuild's exit code.
 */
export function loggedRebuildPipeline(
	exec: RebuildExecSpec,
	logPath: string,
): string {
	const command = [exec.command, ...exec.args].map(shellQuote).join(" ");
	return `set -o pipefail; ${command} 2>&1 | tee -a -- ${shellQuote(logPath)}`;
}

/** Options for `runLoggedRebuild`, overridable for tests. */
export interface LoggedRebuildOptions {
	exec?: RebuildExecSpec;
	/** The user-facing arguments recorded in the session header. */
	sessionArgs?: string[];
	logPath?: string;
	/**
	 * Force inherited stdio instead of the tee pipeline. The launchd flow is
	 * detected automatically; this override is for callers that already know
	 * their output is captured, and for tests.
	 */
	inheritStdio?: boolean;
	/**
	 * Optional lookup returning the active inner worker PID so termination
	 * signals can be forwarded straight to the worker while tee keeps flushing.
	 */
	resolveSignalTargetPid?: () => Promise<number | null>;
}

/**
 * Run this rebuild with all of its output appended to the rebuild log.
 *
 * # Why The Re-Exec
 *
 * Rebuild output comes from two places that cannot be intercepted in-process
 * at the same time: the CLI's own prints and child processes that inherit the
 * terminal file descriptors. Re-running the same invocation as a child of a
 * tee pipeline captures both at the fd level with a single mechanism, and
 * keeps the terminal output identical to the log.
 *
 * Returns the exit code the caller should exit with, or null to continue
 * unwrapped: when the current process is already the logged child, or when
 * the log cannot be set up (logging never blocks a rebuild).
 */
export async function runLoggedRebuild(
	options: LoggedRebuildOptions = {},
): Promise<number | null> {
	if (process.env[REBUILD_LOG_ENV]) return null;

	const userArgs = process.argv.slice(2);
	const logPath = options.logPath ?? rebuildLogPath();
	const exec = options.exec ??
		rebuildExecSpec(Bun.main, process.execPath, userArgs);

	try {
		await ensureDir(dirname(logPath));
		await trimRebuildLog(logPath);
		await writeRebuildLogHeader(
			logPath,
			options.sessionArgs ?? [...userArgs],
		);
	} catch (error) {
		printWarning(
			`Rebuild log unavailable at ${logPath} (${errorMessage(error)}); continuing without logging`,
		);
		return null;
	}

	console.log(`Logging rebuild output to ${logPath}`);
	const startedAtMs = Date.now();

	let code: number;
	try {
		code = await spawnLogged(
			exec,
			logPath,
			options.inheritStdio === true,
			options.resolveSignalTargetPid,
		);
	} catch (error) {
		printError(`Failed to start the rebuild: ${errorMessage(error)}`);
		return 1;
	}

	try {
		await writeRebuildLogFooter(logPath, code, startedAtMs);
		await trimRebuildLog(logPath);
	} catch {
		// The rebuild finished; a failed bookkeeping write must not turn into a
		// failed rebuild.
	}
	return code;
}

/**
 * Spawn the rebuild through the logging pipeline, or with inherited fds when
 * stdout already points at the log file itself.
 */
async function spawnLogged(
	exec: RebuildExecSpec,
	logPath: string,
	inheritStdio: boolean,
	resolveSignalTargetPid?: () => Promise<number | null>,
): Promise<number> {
	if (inheritStdio || await stdoutPointsAt(logPath)) {
		// The launchd fleet flow redirects stdout and stderr into this same log
		// file. Piping through tee would then write every line twice, so let
		// the rebuild inherit the redirect as-is; it is already logged.
		return runInherit(exec, resolveSignalTargetPid);
	}

	const child = Bun.spawn(["bash", "-c", loggedRebuildPipeline(exec, logPath)], {
		env: { ...process.env, [REBUILD_LOG_ENV]: "1" },
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	return await awaitLoggedChild(child, resolveSignalTargetPid);
}

/** Run the rebuild with inherited stdio and the logged-child env marker. */
async function runInherit(
	exec: RebuildExecSpec,
	resolveSignalTargetPid?: () => Promise<number | null>,
): Promise<number> {
	const child = Bun.spawn([exec.command, ...exec.args], {
		env: { ...process.env, [REBUILD_LOG_ENV]: "1" },
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	return await awaitLoggedChild(child, resolveSignalTargetPid);
}

/**
 * Wait for the logged child while forwarding termination signals to the inner
 * worker instead of letting this wrapper exit early (which would drop the
 * outer OS lock before the worker drains its detached children).
 */
async function awaitLoggedChild(
	child: Bun.Subprocess,
	resolveSignalTargetPid?: () => Promise<number | null>,
): Promise<number> {
	const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
	const handlers = new Map<NodeJS.Signals, () => void>();

	for (const signal of signals) {
		const handler = () => {
			void (async () => {
				const workerPid = resolveSignalTargetPid
					? await resolveSignalTargetPid()
					: null;
				if (workerPid !== null && workerPid !== process.pid) {
					try {
						process.kill(workerPid, signal);
						return;
					} catch {
						// Fall through to direct child.
					}
				}
				try {
					child.kill(signal);
				} catch {
					// Child already exited.
				}
			})();
		};
		handlers.set(signal, handler);
		process.on(signal, handler);
	}

	let rawCode: number;
	try {
		rawCode = await child.exited;
	} finally {
		for (const [signal, handler] of handlers) {
			process.off(signal, handler);
		}
	}

	return typeof child.signalCode === "string"
		? signalExitCode(child.signalCode)
		: rawCode;
}

/**
 * Whether the process's stdout is the log file itself, detected by device and
 * inode: stat'ing /dev/stdout resolves the file fd 1 points at.
 */
export async function stdoutPointsAt(logPath: string): Promise<boolean> {
	try {
		const [stdout, log] = await Promise.all([
			stat("/dev/stdout"),
			stat(logPath),
		]);
		return stdout.isFile() && log.isFile() && stdout.dev === log.dev &&
			stdout.ino === log.ino;
	} catch {
		return false;
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

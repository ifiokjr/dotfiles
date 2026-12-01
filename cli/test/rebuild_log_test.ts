import { expect, test } from "bun:test";
import {
	appendFile,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	formatDuration,
	loggedRebuildPipeline,
	REBUILD_LOG_ENV,
	rebuildExecSpec,
	rebuildLogPath,
	runLoggedRebuild,
	stdoutPointsAt,
	trimRebuildLog,
	writeRebuildLogFooter,
	writeRebuildLogHeader,
} from "../lib/rebuild_log.ts";

async function inTempDir(): Promise<string> {
	return await mkdtemp(join(tmpdir(), "rebuild-log-"));
}

test("rebuildLogPath lives under the per-machine state directory", () => {
	expect(rebuildLogPath("/home/tester")).toBe(
		"/home/tester/.local/state/dotfiles/rebuild.log",
	);
});

test("trimRebuildLog leaves logs at or under the cap alone", async () => {
	const dir = await inTempDir();
	try {
		const logPath = join(dir, "rebuild.log");
		const content = "line\n".repeat(10);
		await writeFile(logPath, content, "utf8");
		expect(await trimRebuildLog(logPath, 1000, 500)).toBe(false);
		expect(await readFile(logPath, "utf8")).toBe(content);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("trimRebuildLog is a no-op for a missing log", async () => {
	const dir = await inTempDir();
	try {
		expect(await trimRebuildLog(join(dir, "missing.log"), 10, 5)).toBe(false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("trimRebuildLog drops the oldest lines past the cap", async () => {
	const dir = await inTempDir();
	try {
		const logPath = join(dir, "rebuild.log");
		const lines = Array.from(
			{ length: 20 },
			(_, i) => `line-${String(i).padStart(2, "0")}\n`,
		);
		await writeFile(logPath, lines.join(""), "utf8");

		expect(await trimRebuildLog(logPath, 40, 40)).toBe(true);

		const kept = await readFile(logPath, "utf8");
		expect(kept.length <= 40).toBe(true);
		expect(kept.startsWith("line-")).toBe(true);
		expect(kept.endsWith("line-19\n")).toBe(true);
		expect(kept.includes("line-00")).toBe(false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("trimRebuildLog never splits multibyte characters", async () => {
	const dir = await inTempDir();
	try {
		const logPath = join(dir, "rebuild.log");
		// 10 emoji (4 bytes each) followed by a newline and a short line: the
		// kept tail starts in the middle of an emoji, and only the line-boundary
		// cut makes the result valid UTF-8.
		await writeFile(logPath, `${"🦕".repeat(10)}\ntail-line\n`, "utf8");

		expect(await trimRebuildLog(logPath, 20, 20)).toBe(true);
		expect(await readFile(logPath, "utf8")).toBe("tail-line\n");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("trimRebuildLog empties a log with no line boundaries", async () => {
	const dir = await inTempDir();
	try {
		const logPath = join(dir, "rebuild.log");
		await writeFile(logPath, "x".repeat(60), "utf8");

		expect(await trimRebuildLog(logPath, 20, 20)).toBe(true);
		expect((await stat(logPath)).size).toBe(0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("session markers delimit one rebuild run", async () => {
	const dir = await inTempDir();
	try {
		const logPath = join(dir, "rebuild.log");
		await writeRebuildLogHeader(logPath, ["rebuild", "--update"]);
		await appendFile(logPath, "rebuild output\n", "utf8");
		await writeRebuildLogFooter(logPath, 3, Date.now() - 65_000);

		const content = await readFile(logPath, "utf8");
		expect(content).toContain("=== dot rebuild --update — ");
		expect(content).toContain("(pid ");
		expect(content).toContain("rebuild output\n");
		expect(content).toContain("=== exit 3 — ");
		expect(content).toContain("(1m 05s) ===");

		// Log file is created with owner-only mode 0600.
		expect((await stat(logPath)).mode & 0o777).toBe(0o600);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("formatDuration renders seconds, minutes, and hours", () => {
	expect(formatDuration(0)).toBe("0s");
	expect(formatDuration(41_500)).toBe("42s");
	expect(formatDuration(65_000)).toBe("1m 05s");
	expect(formatDuration(3_723_000)).toBe("1h 02m 03s");
});

test("loggedRebuildPipeline pipes the rebuild through tee", () => {
	const pipeline = loggedRebuildPipeline(
		{ command: "/usr/local/bin/dotfiles", args: ["rebuild", "--latest"] },
		"/tmp/state dir/rebuild.log",
	);
	expect(pipeline).toContain("set -o pipefail");
	expect(pipeline).toContain("/usr/local/bin/dotfiles rebuild --latest");
	expect(pipeline).toContain(
		"2>&1 | tee -a -- '/tmp/state dir/rebuild.log'",
	);
});

test("rebuildExecSpec re-execs compiled binaries directly", () => {
	expect(
		rebuildExecSpec(
			"/$bunfs/root/dotfiles",
			"/usr/local/bin/dotfiles",
			["rebuild", "--latest"],
		),
	).toEqual({
		command: "/usr/local/bin/dotfiles",
		args: ["rebuild", "--latest"],
	});
});

test("rebuildExecSpec recognizes compiled bunfs URLs even when named bun", () => {
	expect(
		rebuildExecSpec(
			"file:///$bunfs/root/bun",
			"/tmp/bun",
			["rebuild"],
		),
	).toEqual({ command: "/tmp/bun", args: ["rebuild"] });
});

test("rebuildExecSpec reruns Bun on the entry module for source runs", () => {
	const mainPath = "/repo/cli/cli.ts";
	expect(
		rebuildExecSpec(`file://${mainPath}`, "/usr/bin/bun", ["rebuild"]),
	).toEqual({
		command: "/usr/bin/bun",
		args: [mainPath, "rebuild"],
	});
	expect(
		rebuildExecSpec(mainPath, "/usr/bin/bun", ["rebuild", "--dry-run"]),
	).toEqual({
		command: "/usr/bin/bun",
		args: [mainPath, "rebuild", "--dry-run"],
	});
});

test("runLoggedRebuild captures both streams and the exit code", async () => {
	const dir = await inTempDir();
	try {
		const logPath = join(dir, "rebuild.log");
		const code = await runLoggedRebuild({
			exec: {
				command: "bash",
				args: ["-c", "echo rebuild-out; echo rebuild-err >&2; exit 0"],
			},
			sessionArgs: ["rebuild", "--update"],
			logPath,
		});

		expect(code).toBe(0);
		const content = await readFile(logPath, "utf8");
		expect(content).toContain("=== dot rebuild --update — ");
		expect(content).toContain("rebuild-out\n");
		expect(content).toContain("rebuild-err\n");
		expect(content).toContain("=== exit 0 — ");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("runLoggedRebuild propagates failure exit codes", async () => {
	const dir = await inTempDir();
	try {
		const logPath = join(dir, "rebuild.log");
		const code = await runLoggedRebuild({
			exec: { command: "bash", args: ["-c", "echo boom >&2; exit 7"] },
			logPath,
		});

		expect(code).toBe(7);
		const content = await readFile(logPath, "utf8");
		expect(content).toContain("boom\n");
		expect(content).toContain("=== exit 7 — ");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("runLoggedRebuild is a no-op inside the logged child", async () => {
	const dir = await inTempDir();
	try {
		const logPath = join(dir, "rebuild.log");
		process.env[REBUILD_LOG_ENV] = "1";
		try {
			expect(
				await runLoggedRebuild({
					exec: { command: "false", args: [] },
					logPath,
				}),
			).toBeNull();
		} finally {
			delete process.env[REBUILD_LOG_ENV];
		}
		expect(await stat(logPath).catch(() => null)).toBeNull();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("runLoggedRebuild continues unwrapped when the log is unwritable", async () => {
	const dir = await inTempDir();
	try {
		// A file where the log's parent directory should be makes ensureDir
		// fail; the rebuild would then run unlogged instead of failing.
		const blocker = join(dir, "blocker");
		await writeFile(blocker, "", "utf8");

		expect(
			await runLoggedRebuild({
				exec: { command: "false", args: [] },
				logPath: join(blocker, "rebuild.log"),
			}),
		).toBeNull();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("runLoggedRebuild forces inherited stdio when requested", async () => {
	const dir = await inTempDir();
	try {
		const logPath = join(dir, "rebuild.log");
		const code = await runLoggedRebuild({
			exec: { command: "/bin/echo", args: ["hello-inherit"] },
			logPath,
			inheritStdio: true,
		});

		expect(code).toBe(0);
		// With inherited stdio the rebuild's stdout is the terminal, so the
		// echo's own output line never lands in the log (only the header's
		// copy of the arguments does).
		const content = await readFile(logPath, "utf8");
		expect(content.match(/^hello-inherit$/gm)).toBeNull();
		expect(content).toContain("=== exit 0 — ");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("runLoggedRebuild reports a clean failure when the rebuild cannot start", async () => {
	const dir = await inTempDir();
	try {
		const logPath = join(dir, "rebuild.log");
		const code = await runLoggedRebuild({
			exec: { command: "/nonexistent-rebuild-binary", args: [] },
			logPath,
			inheritStdio: true,
		});

		expect(code).toBe(1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("runLoggedRebuild keeps bookkeeping failures non-fatal", async () => {
	const dir = await inTempDir();
	try {
		const logPath = join(dir, "rebuild.log");
		// The rebuild moves the log away mid-run, so the footer write and the
		// closing trim both fail; the exit code must survive anyway.
		const code = await runLoggedRebuild({
			exec: {
				command: "bash",
				args: ["-c", `echo gone; mv ${logPath} ${logPath}.moved`],
			},
			logPath,
		});

		expect(code).toBe(0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("stdoutPointsAt is false for anything but the log itself", async () => {
	const dir = await inTempDir();
	try {
		// A missing log cannot match stdout.
		expect(await stdoutPointsAt(join(dir, "missing.log"))).toBe(false);
		// An existing file with a different inode cannot match either.
		const other = join(dir, "other.log");
		await writeFile(other, "different file\n", "utf8");
		expect(await stdoutPointsAt(other)).toBe(false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

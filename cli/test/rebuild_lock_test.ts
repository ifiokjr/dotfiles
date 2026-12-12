import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	REBUILD_LOCK_CONTENTION_CODE,
	REBUILD_LOCK_ENV,
	rebuildLockCommand,
	rebuildLockPath,
	rebuildLockWrapper,
	runLockedRebuild,
	type RebuildLockWrapper,
} from "../lib/rebuild_lock.ts";

const platformWrapper = rebuildLockWrapper(process.platform);

function wrapperOrSkip(): RebuildLockWrapper {
	if (!platformWrapper) {
		throw new Error(`no lock wrapper for ${process.platform}`);
	}
	return platformWrapper;
}

/** Whether this platform has the real wrapper binary the tests need. */
const hasWrapper = platformWrapper !== null &&
	existsSync(platformWrapper.command);

async function inTempDir(): Promise<string> {
	return await mkdtemp(join(tmpdir(), "rebuild-lock-"));
}

async function holdLock(
	wrapper: RebuildLockWrapper,
	lockPath: string,
	startedPath: string,
): Promise<Bun.Subprocess> {
	const holder = Bun.spawn(
		[
			wrapper.command,
			...wrapper.args,
			lockPath,
			"/bin/sh",
			"-c",
			`touch ${startedPath}; sleep 30`,
		],
		{ detached: true, stderr: "ignore", stdout: "ignore" },
	);

	const start = Date.now();
	while (Date.now() - start < 5000) {
		if (existsSync(startedPath)) return holder;
		await Bun.sleep(20);
	}
	await stopHolder(holder);
	throw new Error("holder never acquired the lock");
}

async function stopHolder(holder: Bun.Subprocess): Promise<void> {
	try {
		process.kill(-holder.pid, "SIGKILL");
	} catch {
		try {
			holder.kill("SIGKILL");
		} catch {
			// Already exited.
		}
	}
	await holder.exited.catch(() => {});
}

test("rebuildLockPath is the stable state path", () => {
	expect(rebuildLockPath("/home/tester")).toBe(
		"/home/tester/.local/state/dotfiles/rebuild.lock",
	);
});

test("the platform wrappers use non-blocking exit 75 contention", () => {
	expect(rebuildLockWrapper("darwin")).toEqual({
		args: ["-k", "-t", "0"],
		command: "/usr/bin/lockf",
	});
	expect(rebuildLockWrapper("linux")).toEqual({
		args: ["-n", "-E", "75"],
		command: "/usr/bin/flock",
	});
	expect(rebuildLockWrapper("win32")).toBeNull();
});

test("rebuildLockCommand puts the wrapper before the re-exec", () => {
	const command = rebuildLockCommand(
		{ args: ["-k", "-t", "0"], command: "/usr/bin/lockf" },
		"/tmp/rebuild.lock",
		{ args: ["rebuild", "--latest"], command: "/home/tester/.local/bin/dot" },
	);

	expect(command).toEqual([
		"/usr/bin/lockf",
		"-k",
		"-t",
		"0",
		"/tmp/rebuild.lock",
		"/home/tester/.local/bin/dot",
		"rebuild",
		"--latest",
	]);
});

test("runLockedRebuild creates and keeps the lock file", async () => {
	const dir = await inTempDir();
	try {
		const lockPath = join(dir, "state", "rebuild.lock");
		const marker = join(dir, "marker");
		const envFile = join(dir, "env");

		const code = await runLockedRebuild({
			exec: {
				args: [
					"-c",
					`echo "$DOT_REBUILD_LOCKED" > ${envFile}; touch ${marker}`,
				],
				command: "/bin/sh",
			},
			lockPath,
		});

		expect(code).toBe(0);
		expect(existsSync(marker)).toBe(true);
		expect(await readFile(envFile, "utf8")).toBe("1\n");
		expect((await stat(lockPath)).isFile()).toBe(true);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("runLockedRebuild returns null inside the lock or for a skip", async () => {
	const dir = await inTempDir();
	try {
		const previous = process.env[REBUILD_LOCK_ENV];
		process.env[REBUILD_LOCK_ENV] = "1";
		try {
			expect(await runLockedRebuild({ lockPath: join(dir, "a.lock") }))
				.toBeNull();
		} finally {
			if (previous === undefined) delete process.env[REBUILD_LOCK_ENV];
			else process.env[REBUILD_LOCK_ENV] = previous;
		}

		expect(
			await runLockedRebuild({ lockPath: join(dir, "b.lock"), skip: true }),
		).toBeNull();
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a missing wrapper fails closed instead of running unlocked", async () => {
	const dir = await inTempDir();
	try {
		const marker = join(dir, "marker");
		const code = await runLockedRebuild({
			exec: { args: ["-c", `touch ${marker}`], command: "/bin/sh" },
			lockPath: join(dir, "rebuild.lock"),
			wrapperPath: join(dir, "missing-lockf"),
		});

		expect(code).toBe(1);
		expect(existsSync(marker)).toBe(false);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("an unsupported platform fails closed", async () => {
	const dir = await inTempDir();
	try {
		const code = await runLockedRebuild({
			exec: { args: ["-c", "true"], command: "/bin/sh" },
			lockPath: join(dir, "rebuild.lock"),
			platform: "win32",
		});
		expect(code).toBe(1);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a non-executable wrapper fails closed", async () => {
	const dir = await inTempDir();
	try {
		// A directory at the wrapper path is not an executable file, so the
		// rebuild must treat it as missing rather than running unlocked.
		const wrapperPath = join(dir, "lockf-dir");
		await mkdir(wrapperPath);
		const marker = join(dir, "marker");

		const code = await runLockedRebuild({
			exec: { args: ["-c", `touch ${marker}`], command: "/bin/sh" },
			lockPath: join(dir, "rebuild.lock"),
			wrapperPath,
		});

		expect(code).toBe(1);
		expect(existsSync(marker)).toBe(false);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("the lock survives a tee-backed logging pipeline", async () => {
	const dir = await inTempDir();
	try {
		const lockPath = join(dir, "rebuild.lock");
		const logPath = join(dir, "rebuild.log");
		const marker = join(dir, "marker");

		const code = await runLockedRebuild({
			exec: {
				args: [
					"-c",
					`echo nested-output 2>&1 | tee -a ${logPath}; echo "$DOT_REBUILD_LOCKED" > ${marker}`,
				],
				command: "/bin/bash",
			},
			lockPath,
		});

		expect(code).toBe(0);
		expect(await readFile(logPath, "utf8")).toBe("nested-output\n");
		expect(await readFile(marker, "utf8")).toBe("1\n");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

// The contention tests need the real OS wrapper. Both macOS (lockf) and
// util-linux (flock) provide the flags asserted above; skip only when the
// binary is genuinely absent (for example a minimal container).
test.skipIf(!hasWrapper)(
	"a second invocation contends and performs zero writes",
	async () => {
		const dir = await inTempDir();
		const wrapper = wrapperOrSkip();
		try {
			const lockPath = join(dir, "rebuild.lock");
			const startedPath = join(dir, "holder-started");
			const marker = join(dir, "second-ran");

			const holder = await holdLock(wrapper, lockPath, startedPath);
			try {
				const code = await runLockedRebuild({
					exec: {
						args: ["-c", `touch ${marker}`],
						command: "/bin/sh",
					},
					lockPath,
				});

				expect(code).toBe(REBUILD_LOCK_CONTENTION_CODE);
				expect(existsSync(marker)).toBe(false);
			} finally {
				await stopHolder(holder);
			}
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	},
);

test.skipIf(!hasWrapper)(
	"the wrapper accepts the macOS and GNU contention flags",
	async () => {
		const dir = await inTempDir();
		const wrapper = wrapperOrSkip();
		const lockPath = join(dir, "rebuild.lock");
		try {
			// Direct wrapper invocation proves the flag set the code and the
			// command is not executed for the contended call.
			const startedPath = join(dir, "holder-started");
			const holder = await holdLock(wrapper, lockPath, startedPath);
			try {
				const marker = join(dir, "contended");
				const contended = Bun.spawn(
					[
						wrapper.command,
						...wrapper.args,
						lockPath,
						"/bin/sh",
						"-c",
						`touch ${marker}`,
					],
					{ stderr: "ignore", stdout: "ignore" },
				);
				expect(await contended.exited).toBe(REBUILD_LOCK_CONTENTION_CODE);
				expect(existsSync(marker)).toBe(false);
			} finally {
				await stopHolder(holder);
			}
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	},
);

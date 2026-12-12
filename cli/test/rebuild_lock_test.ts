import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../lib/compile.ts";
import {
	clearRebuildLockEnv,
	prepareLockHandoffForLogging,
	readLockWorkerPid,
	REBUILD_LOCK_CONTENTION_CODE,
	REBUILD_LOCK_ENV,
	REBUILD_LOCK_HANDOFF_ENV,
	REBUILD_LOCK_TOKEN_ENV,
	rebuildLockCommand,
	rebuildLockPath,
	rebuildLockWrapper,
	resolveCanonicalHome,
	runLockedRebuild,
	type RebuildLockWrapper,
} from "../lib/rebuild_lock.ts";
import { loggedRebuildPipeline, rebuildExecSpec } from "../lib/rebuild_log.ts";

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

const FAKE_NH = join(import.meta.dir, "fixtures/fake_nh.ts");
const REBUILD_LOCK_MODULE = join(import.meta.dir, "../lib/rebuild_lock.ts");
const REBUILD_LOG_MODULE = join(import.meta.dir, "../lib/rebuild_log.ts");
const PROCESS_MODULE = join(import.meta.dir, "../lib/process.ts");
const REBUILD_CMD_MODULE = join(import.meta.dir, "../commands/rebuild.ts");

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

test("rebuildLockPath uses explicit home or canonical passwd home across HOME drift", () => {
	expect(rebuildLockPath("/home/tester")).toBe(
		"/home/tester/.local/state/dotfiles/rebuild.lock",
	);

	const previousHome = process.env.HOME;
	try {
		process.env.HOME = "/tmp/spoofed-home-dir";
		expect(rebuildLockPath()).toBe(
			join(resolveCanonicalHome(), ".local/state/dotfiles/rebuild.lock"),
		);
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
	}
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

test("compiled and source argv pass cleanly through lock and logger", () => {
	const compiled = rebuildExecSpec(
		"/$bunfs/root/dotfiles",
		"/home/tester/.local/bin/dotfiles",
		["rebuild", "--latest"],
	);
	const source = rebuildExecSpec(
		"/repo/cli/cli.ts",
		"/usr/bin/bun",
		["rebuild", "--latest"],
	);

	const darwinWrapper = { args: ["-k", "-t", "0"], command: "/usr/bin/lockf" };
	expect(rebuildLockCommand(darwinWrapper, "/tmp/rebuild.lock", compiled))
		.toEqual([
			"/usr/bin/lockf",
			"-k",
			"-t",
			"0",
			"/tmp/rebuild.lock",
			"/home/tester/.local/bin/dotfiles",
			"rebuild",
			"--latest",
		]);
	expect(rebuildLockCommand(darwinWrapper, "/tmp/rebuild.lock", source))
		.toEqual([
			"/usr/bin/lockf",
			"-k",
			"-t",
			"0",
			"/tmp/rebuild.lock",
			"/usr/bin/bun",
			"/repo/cli/cli.ts",
			"rebuild",
			"--latest",
		]);

	expect(loggedRebuildPipeline(compiled, "/tmp/rebuild.log")).toContain(
		"/home/tester/.local/bin/dotfiles rebuild --latest 2>&1 | tee -a -- /tmp/rebuild.log",
	);
	expect(loggedRebuildPipeline(source, "/tmp/rebuild.log")).toContain(
		"/usr/bin/bun /repo/cli/cli.ts rebuild --latest 2>&1 | tee -a -- /tmp/rebuild.log",
	);
});

test.skipIf(!hasWrapper)(
	"runLockedRebuild creates and keeps one stable lock inode and passes verified token env",
	async () => {
		const dir = await inTempDir();
		try {
			const lockPath = join(dir, "state", "rebuild.lock");
			const marker = join(dir, "marker");
			const envFile = join(dir, "env");

			const code = await runLockedRebuild({
				exec: {
					args: [
						"-c",
						`printf '%s|%s|%s\\n' "$DOT_REBUILD_LOCK_TOKEN" "$DOT_REBUILD_LOCK_HANDOFF" "$DOT_REBUILD_LOCKED" > ${envFile}; touch ${marker}`,
					],
					command: "/bin/sh",
				},
				lockPath,
			});

			expect(code).toBe(0);
			expect(existsSync(marker)).toBe(true);
			const [token, handoff, legacy] = (await readFile(envFile, "utf8"))
				.trim()
				.split("|");
			expect(token).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
			);
			expect(handoff).toContain("handoff.json");
			expect(legacy).toBe("");
			const firstInode = (await stat(lockPath)).ino;

			// Second run reuses the exact same inode.
			const secondCode = await runLockedRebuild({
				exec: { args: ["-c", "true"], command: "/bin/sh" },
				lockPath,
			});
			expect(secondCode).toBe(0);
			expect((await stat(lockPath)).ino).toBe(firstInode);
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	},
);

test("runLockedRebuild returns null only for --dry-run skip", async () => {
	const dir = await inTempDir();
	try {
		expect(
			await runLockedRebuild({ lockPath: join(dir, "b.lock"), skip: true }),
		).toBeNull();
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test.skipIf(!hasWrapper)(
	"stale or forged env vars never bypass the rebuild lock",
	async () => {
		const dir = await inTempDir();
		const wrapper = wrapperOrSkip();
		try {
			const lockPath = join(dir, "rebuild.lock");
			const startedPath = join(dir, "holder-started");
			const marker = join(dir, "bypassed");

			// Case 1: legacy DOT_REBUILD_LOCKED=1 while another run holds the lock.
			const holder = await holdLock(wrapper, lockPath, startedPath);
			const prevLegacy = process.env[REBUILD_LOCK_ENV];
			const prevToken = process.env[REBUILD_LOCK_TOKEN_ENV];
			const prevHandoff = process.env[REBUILD_LOCK_HANDOFF_ENV];
			try {
				process.env[REBUILD_LOCK_ENV] = "1";
				const code1 = await runLockedRebuild({
					exec: { args: ["-c", `touch ${marker}`], command: "/bin/sh" },
					lockPath,
				});
				expect(code1).toBe(REBUILD_LOCK_CONTENTION_CODE);
				expect(existsSync(marker)).toBe(false);

				// Case 2: forged UUID token + fake handoff pointing at wrong inode / unlocked file.
				const fakeHandoff = join(dir, "fake-handoff.json");
				const forgedToken = crypto.randomUUID();
				const lockInfo = await stat(lockPath);
				await writeFile(
					fakeHandoff,
					JSON.stringify({
						dev: lockInfo.dev,
						ino: lockInfo.ino,
						launcherPid: 99999999, // dead launcher
						lockPath,
						stage: "pending",
						started: false,
						token: forgedToken,
						workerPid: null,
					}),
					"utf8",
				);
				process.env[REBUILD_LOCK_TOKEN_ENV] = forgedToken;
				process.env[REBUILD_LOCK_HANDOFF_ENV] = fakeHandoff;
				const code2 = await runLockedRebuild({
					exec: { args: ["-c", `touch ${marker}`], command: "/bin/sh" },
					lockPath,
				});
				expect(code2).toBe(REBUILD_LOCK_CONTENTION_CODE);
				expect(existsSync(marker)).toBe(false);
			} finally {
				await stopHolder(holder);
				if (prevLegacy === undefined) delete process.env[REBUILD_LOCK_ENV];
				else process.env[REBUILD_LOCK_ENV] = prevLegacy;
				if (prevToken === undefined) delete process.env[REBUILD_LOCK_TOKEN_ENV];
				else process.env[REBUILD_LOCK_TOKEN_ENV] = prevToken;
				if (prevHandoff === undefined) {
					delete process.env[REBUILD_LOCK_HANDOFF_ENV];
				} else {
					process.env[REBUILD_LOCK_HANDOFF_ENV] = prevHandoff;
				}
			}

			// Case 3: forged token + live launcher PID against an UNLOCKED file
			// must still acquire the lock rather than skipping (probe sees unlocked).
			const unlockedPath = join(dir, "unlocked.lock");
			await writeFile(unlockedPath, "", "utf8");
			const unlockedStat = await stat(unlockedPath);
			const fakeHandoff = join(dir, "forged-live-handoff.json");
			const forgedToken = crypto.randomUUID();
			await writeFile(
				fakeHandoff,
				JSON.stringify({
					dev: unlockedStat.dev,
					ino: unlockedStat.ino,
					launcherPid: process.pid,
					lockPath: unlockedPath,
					stage: "pending",
					started: false,
					token: forgedToken,
					workerPid: null,
				}),
				"utf8",
			);
			const ranThroughLock = join(dir, "ran-through-lock");
			try {
				process.env[REBUILD_LOCK_TOKEN_ENV] = forgedToken;
				process.env[REBUILD_LOCK_HANDOFF_ENV] = fakeHandoff;
				const code3 = await runLockedRebuild({
					exec: {
						args: ["-c", `echo "$DOT_REBUILD_LOCK_TOKEN" > ${ranThroughLock}`],
						command: "/bin/sh",
					},
					lockPath: unlockedPath,
				});
				expect(code3).toBe(0);
				// Acquired a brand-new token instead of skipping with the forged one!
				const actualToken = (await readFile(ranThroughLock, "utf8")).trim();
				expect(actualToken).not.toBe(forgedToken);
				expect(actualToken).toMatch(/^[0-9a-f-]{36}$/i);
			} finally {
				delete process.env[REBUILD_LOCK_TOKEN_ENV];
				delete process.env[REBUILD_LOCK_HANDOFF_ENV];
			}
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	},
);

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

test("a directory or non-executable file at wrapperPath fails closed", async () => {
	const dir = await inTempDir();
	try {
		const dirWrapper = join(dir, "lockf-dir");
		await mkdir(dirWrapper);
		const marker = join(dir, "marker");

		const codeDir = await runLockedRebuild({
			exec: { args: ["-c", `touch ${marker}`], command: "/bin/sh" },
			lockPath: join(dir, "rebuild.lock"),
			wrapperPath: dirWrapper,
		});
		expect(codeDir).toBe(1);
		expect(existsSync(marker)).toBe(false);

		const nonExecWrapper = join(dir, "lockf-noexec");
		await writeFile(nonExecWrapper, "#!/bin/sh\nexit 0\n", "utf8");
		await chmod(nonExecWrapper, 0o644);

		const codeNoExec = await runLockedRebuild({
			exec: { args: ["-c", `touch ${marker}`], command: "/bin/sh" },
			lockPath: join(dir, "rebuild.lock"),
			wrapperPath: nonExecWrapper,
		});
		expect(codeNoExec).toBe(1);
		expect(existsSync(marker)).toBe(false);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("runLockedRebuild spawns the exact wrapperPath that was validated", async () => {
	const dir = await inTempDir();
	try {
		const calledFile = join(dir, "wrapper-called");
		const customWrapper = join(dir, "custom-lock-wrapper");
		await writeFile(
			customWrapper,
			`#!/bin/sh\necho "custom-wrapper-ran" > ${calledFile}\nexit 0\n`,
			"utf8",
		);
		await chmod(customWrapper, 0o755);

		const code = await runLockedRebuild({
			exec: { args: ["-c", "true"], command: "/bin/sh" },
			lockPath: join(dir, "rebuild.lock"),
			wrapperPath: customWrapper,
		});
		expect(code).toBe(0);
		expect((await readFile(calledFile, "utf8")).trim()).toBe(
			"custom-wrapper-ran",
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test.skipIf(!hasWrapper)(
	"the verified lock survives the tee-backed logging re-exec and scrubs env afterwards",
	async () => {
		const dir = await inTempDir();
		try {
			const lockPath = join(dir, "rebuild.lock");
			const logPath = join(dir, "rebuild.log");
			const resultFile = join(dir, "worker-result.json");
			const workerScript = join(dir, "worker.ts");

			await writeFile(
				workerScript,
				`import { writeFileSync } from "node:fs";
import {
	clearRebuildLockEnv,
	prepareLockHandoffForLogging,
	readLockWorkerPid,
	REBUILD_LOCK_HANDOFF_ENV,
	REBUILD_LOCK_TOKEN_ENV,
	runLockedRebuild,
} from ${JSON.stringify(REBUILD_LOCK_MODULE)};
import { runLoggedRebuild } from ${JSON.stringify(REBUILD_LOG_MODULE)};

const lockPath = ${JSON.stringify(lockPath)};
const logPath = ${JSON.stringify(logPath)};
const exec = { command: process.execPath, args: [${JSON.stringify(workerScript)}] };

const lockExit = await runLockedRebuild({ exec, lockPath });
if (lockExit !== null) process.exit(lockExit);

await prepareLockHandoffForLogging();
const logExit = await runLoggedRebuild({
	exec,
	logPath,
	resolveSignalTargetPid: readLockWorkerPid,
});
if (logExit !== null) process.exit(logExit);

await clearRebuildLockEnv();
console.log("inside-logged-worker");
writeFileSync(
	${JSON.stringify(resultFile)},
	JSON.stringify({
		hasTokenAfterClear: Boolean(process.env[REBUILD_LOCK_TOKEN_ENV]),
		hasHandoffAfterClear: Boolean(process.env[REBUILD_LOCK_HANDOFF_ENV]),
	}),
);
`,
				"utf8",
			);

			const proc = Bun.spawn([process.execPath, workerScript], {
				env: { ...process.env },
				stderr: "pipe",
				stdin: "ignore",
				stdout: "pipe",
			});
			const code = await proc.exited;
			expect(code).toBe(0);

			const logContent = await readFile(logPath, "utf8");
			expect(logContent).toContain("inside-logged-worker");
			expect(logContent).toContain("=== exit 0 — ");

			const result = JSON.parse(await readFile(resultFile, "utf8")) as {
				hasHandoffAfterClear: boolean;
				hasTokenAfterClear: boolean;
			};
			expect(result.hasTokenAfterClear).toBe(false);
			expect(result.hasHandoffAfterClear).toBe(false);
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	},
);

test.skipIf(!hasWrapper)(
	"distinguishes lock contention exit 75 from a worker that legitimately returns 75",
	async () => {
		const dir = await inTempDir();
		const wrapper = wrapperOrSkip();
		try {
			const lockPath = join(dir, "rebuild.lock");
			const workerScript = join(dir, "run-lock.ts");
			await writeFile(
				workerScript,
				`import { runLockedRebuild } from ${JSON.stringify(REBUILD_LOCK_MODULE)};
const code = await runLockedRebuild({
	exec: { command: "/bin/sh", args: ["-c", process.argv[2]!] },
	lockPath: ${JSON.stringify(lockPath)},
});
process.exit(code ?? 0);
`,
				"utf8",
			);

			// Uncontended worker exiting 75: must NOT print contention error.
			const worker75 = Bun.spawn([process.execPath, workerScript, "exit 75"], {
				stderr: "pipe",
				stdin: "ignore",
				stdout: "pipe",
			});
			const [workerCode, workerStderr] = await Promise.all([
				worker75.exited,
				new Response(worker75.stderr).text(),
			]);
			expect(workerCode).toBe(75);
			expect(workerStderr).not.toContain("Another dot rebuild is already running");

			// Contended run: MUST print contention error and perform zero writes.
			const startedPath = join(dir, "holder-started");
			const marker = join(dir, "second-ran");
			const holder = await holdLock(wrapper, lockPath, startedPath);
			try {
				const contended = Bun.spawn(
					[process.execPath, workerScript, `touch ${marker}`],
					{ stderr: "pipe", stdin: "ignore", stdout: "pipe" },
				);
				const [contendCode, contendStderr] = await Promise.all([
					contended.exited,
					new Response(contended.stderr).text(),
				]);
				expect(contendCode).toBe(REBUILD_LOCK_CONTENTION_CODE);
				expect(contendStderr).toContain(
					"Another dot rebuild is already running",
				);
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
	"cancellation while a fake build runs keeps the lock held until the build child is gone",
	async () => {
		const dir = await inTempDir();
		try {
			const lockPath = join(dir, "rebuild.lock");
			const readyFile = join(dir, "build-ready.pid");
			const exitedFile = join(dir, "build-exited");
			const secondMarker = join(dir, "second-ran");
			const harness = join(dir, "cancel-harness.ts");

			await writeFile(
				harness,
				`import { buildConfiguration } from ${JSON.stringify(REBUILD_CMD_MODULE)};
import { installProcessShutdownHandlers } from ${JSON.stringify(PROCESS_MODULE)};
import {
	clearRebuildLockEnv,
	runLockedRebuild,
} from ${JSON.stringify(REBUILD_LOCK_MODULE)};

const lockPath = ${JSON.stringify(lockPath)};
const exec = { command: process.execPath, args: [${JSON.stringify(harness)}] };
const lockExit = await runLockedRebuild({ exec, lockPath });
if (lockExit !== null) process.exit(lockExit);

await clearRebuildLockEnv();
installProcessShutdownHandlers();

await buildConfiguration({
	attempts: 1,
	dotfilesDir: ${JSON.stringify(dir)},
	extraEnv: {
		FAKE_NH_BUILD_MODE: "slow-term",
		FAKE_NH_EXITED_FILE: ${JSON.stringify(exitedFile)},
		FAKE_NH_READY_FILE: ${JSON.stringify(readyFile)},
		FAKE_NH_TERM_DELAY_MS: "500",
	},
	flakeDir: ${JSON.stringify(join(dir, "flake"))},
	machineConfig: { system: "aarch64-darwin", username: "tester" },
	nh: [process.execPath, ${JSON.stringify(FAKE_NH)}],
	outputLink: ${JSON.stringify(join(dir, "last-build"))},
	platform: "darwin",
	timeoutMs: 30_000,
});
`,
				"utf8",
			);

			const outer = Bun.spawn([process.execPath, harness], {
				env: { ...process.env },
				stderr: "ignore",
				stdin: "ignore",
				stdout: "ignore",
			});

			// Wait until the fake build is running inside the lock.
			const readyDeadline = Date.now() + 10_000;
			while (!existsSync(readyFile) && Date.now() < readyDeadline) {
				await Bun.sleep(20);
			}
			expect(existsSync(readyFile)).toBe(true);
			const buildPid = Number.parseInt(
				(await readFile(readyFile, "utf8")).trim(),
				10,
			);
			expect(isPidAlive(buildPid)).toBe(true);

			// Cancel the outer CLI with SIGTERM.
			outer.kill("SIGTERM");
			await Bun.sleep(100);

			// While the fake build is still cleaning up (~500ms delay), the OS
			// lock MUST STILL BE HELD so a second rebuild cannot start!
			expect(existsSync(exitedFile)).toBe(false);
			const secondCode = await runLockedRebuild({
				exec: { args: ["-c", `touch ${secondMarker}`], command: "/bin/sh" },
				lockPath,
			});
			expect(secondCode).toBe(REBUILD_LOCK_CONTENTION_CODE);
			expect(existsSync(secondMarker)).toBe(false);

			// Wait for the outer CLI to finish draining the child and exit.
			const outerCode = await outer.exited;
			expect(outerCode).toBe(143);
			expect(existsSync(exitedFile)).toBe(true);
			expect(isPidAlive(buildPid)).toBe(false);

			// Once the build child is confirmed gone, a subsequent run acquires
			// the lock cleanly.
			const afterCode = await runLockedRebuild({
				exec: { args: ["-c", `touch ${secondMarker}`], command: "/bin/sh" },
				lockPath,
			});
			expect(afterCode).toBe(0);
			expect(existsSync(secondMarker)).toBe(true);
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	},
	20_000,
);

test.skipIf(!hasWrapper)(
	"in-process ownership claim, logging handoff, worker PID lookup, and env scrub",
	async () => {
		const dir = await inTempDir();
		const wrapper = wrapperOrSkip();
		const lockPath = join(dir, "rebuild.lock");
		const startedPath = join(dir, "holder-started");
		const handoffPath = join(dir, "handoff.json");
		const token = crypto.randomUUID();
		const prevToken = process.env[REBUILD_LOCK_TOKEN_ENV];
		const prevHandoff = process.env[REBUILD_LOCK_HANDOFF_ENV];
		const prevLegacy = process.env[REBUILD_LOCK_ENV];

		await writeFile(lockPath, "", { mode: 0o600 });
		const holder = await holdLock(wrapper, lockPath, startedPath);
		try {
			const lockInfo = await stat(lockPath);
			await writeFile(
				handoffPath,
				JSON.stringify({
					dev: lockInfo.dev,
					ino: lockInfo.ino,
					launcherPid: process.pid,
					lockPath,
					stage: "pending",
					started: false,
					token,
					workerPid: null,
				}),
				{ mode: 0o600 },
			);

			process.env[REBUILD_LOCK_TOKEN_ENV] = token;
			process.env[REBUILD_LOCK_HANDOFF_ENV] = handoffPath;
			process.env[REBUILD_LOCK_ENV] = "1";

			// Stage 1: pending -> claimed returns null (ownership verified against live OS lock).
			expect(await runLockedRebuild({ lockPath })).toBeNull();
			expect(await readLockWorkerPid(handoffPath)).toBe(process.pid);

			// Stage 2: prepareLockHandoffForLogging authorizes one logged re-exec claim.
			await prepareLockHandoffForLogging();
			expect(await runLockedRebuild({ lockPath })).toBeNull();

			// Stage 3: clearRebuildLockEnv transitions to active and scrubs env vars.
			await clearRebuildLockEnv();
			expect(process.env[REBUILD_LOCK_TOKEN_ENV]).toBeUndefined();
			expect(process.env[REBUILD_LOCK_HANDOFF_ENV]).toBeUndefined();
			expect(process.env[REBUILD_LOCK_ENV]).toBeUndefined();
			expect(await readLockWorkerPid(handoffPath)).toBe(process.pid);
			expect(await readLockWorkerPid(join(dir, "missing.json"))).toBeNull();

			// Stage 4: once active, re-supplying the token is rejected (stage !== pending|logging).
			process.env[REBUILD_LOCK_TOKEN_ENV] = token;
			process.env[REBUILD_LOCK_HANDOFF_ENV] = handoffPath;
			expect(
				await runLockedRebuild({
					exec: { args: ["-c", "true"], command: "/bin/sh" },
					lockPath,
				}),
			).toBe(REBUILD_LOCK_CONTENTION_CODE);
		} finally {
			await stopHolder(holder);
			if (prevToken === undefined) delete process.env[REBUILD_LOCK_TOKEN_ENV];
			else process.env[REBUILD_LOCK_TOKEN_ENV] = prevToken;
			if (prevHandoff === undefined) {
				delete process.env[REBUILD_LOCK_HANDOFF_ENV];
			} else {
				process.env[REBUILD_LOCK_HANDOFF_ENV] = prevHandoff;
			}
			if (prevLegacy === undefined) delete process.env[REBUILD_LOCK_ENV];
			else process.env[REBUILD_LOCK_ENV] = prevLegacy;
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

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import {
	activateConfiguration,
	activationCommands,
	buildConfiguration,
	DARWIN_SYSTEM_PROFILE,
	extractCheckFailedPackageNames,
	homeManagerProfileCandidates,
	isFixedOutputMismatch,
	nhBuildArgs,
	parseDarwinGenerationNumber,
	resolveHomeManagerProfilePath,
	rootOnlyLinuxBuildArgs,
	runRebuildCommand,
	updateDotfilesRepo,
	verifyBuildOutputLink,
	type BuildExecutionOptions,
	type RebuildContext,
} from "../commands/rebuild.ts";
import { installDotfilesCli } from "../commands/self.ts";
import { isPidAlive } from "../lib/compile.ts";
import { resolveTrustedExecutable } from "../lib/config.ts";
import {
	activeProcessCount,
	installProcessShutdownHandlers,
	ProcessShutdownError,
	runProcess,
	shutdownActiveProcesses,
	signalExitCode,
	signalNumber,
} from "../lib/process.ts";
import {
	REBUILD_STEP_NAMES,
	RebuildReporter,
	rebuildReportPath,
	writeRebuildReport,
	type RebuildReport,
} from "../lib/rebuild_report.ts";

const FAKE_NH = join(import.meta.dir, "fixtures/fake_nh.ts");
const CLI_ENTRY = join(import.meta.dir, "../cli.ts");

async function inTempDir(prefix = "rebuild-resilience-"): Promise<string> {
	return await mkdtemp(join(tmpdir(), prefix));
}

async function readRecord(path: string): Promise<string[]> {
	const content = await readFile(path, "utf8").catch(() => "");
	return content.split("\n").filter((line) => line.length > 0);
}

/**
 * Create a realistic top-level fake Nix store entry (`<storeDir>/<32>-<name>`)
 * containing an executable `activate` script, without touching `/nix/store`.
 */
async function createFakeStoreEntry(
	storeDir: string,
	name: string,
	activateScript = "#!/bin/sh\nexit 0\n",
): Promise<string> {
	await mkdir(storeDir, { recursive: true });
	const entryDir = join(storeDir, name);
	await mkdir(entryDir, { recursive: true });
	const activatePath = join(entryDir, "activate");
	await writeFile(activatePath, activateScript, "utf8");
	await chmod(activatePath, 0o755);
	return await realpath(entryDir);
}

function buildOptions(
	dir: string,
	storeDir: string,
	extraEnv: Record<string, string>,
): BuildExecutionOptions {
	return {
		attempts: 3,
		dotfilesDir: dir,
		extraEnv,
		flakeDir: join(dir, "flake"),
		machineConfig: { system: "aarch64-darwin", username: "tester" },
		nh: [process.execPath, FAKE_NH],
		outputLink: join(dir, "last-build"),
		platform: "darwin",
		storeDir,
		timeoutMs: 10_000,
	};
}

// ---------------------------------------------------------------------------
// process.ts (Must Fix 3 + Should Fix OS signals + Shutdown Registry)
// ---------------------------------------------------------------------------

test("runProcess streams output and reports a normal exit", async () => {
	const result = await runProcess(["bash", "-c", "printf 'hello\\n'"], {
		stdout: "pipe",
		stderr: "pipe",
	});

	expect(result.timedOut).toBe(false);
	expect(result.code).toBe(0);
	expect(result.success).toBe(true);
	expect(result.stdout).toBe("hello\n");
	expect(activeProcessCount()).toBe(0);
});

test("runProcess reports a failed exit without marking it timed out", async () => {
	const result = await runProcess(["bash", "-c", "exit 7"], {
		stderr: "ignore",
		stdout: "ignore",
	});

	expect(result.timedOut).toBe(false);
	expect(result.code).toBe(7);
	expect(result.success).toBe(false);
});

test("signalNumber and signalExitCode use the OS signal table", () => {
	expect(signalNumber("SIGINT")).toBe(osConstants.signals.SIGINT);
	expect(signalNumber("SIGTERM")).toBe(osConstants.signals.SIGTERM);
	expect(signalNumber("SIGKILL")).toBe(osConstants.signals.SIGKILL);
	expect(signalNumber("SIGUSR1")).toBe(osConstants.signals.SIGUSR1);
	expect(signalExitCode("SIGTERM")).toBe(128 + osConstants.signals.SIGTERM);
});

test("runProcess kills a silent command after the wall-clock budget", async () => {
	const started = performance.now();
	const result = await runProcess(["bash", "-c", "sleep 30"], {
		stderr: "ignore",
		stdout: "ignore",
		timeoutMs: 150,
	});
	const elapsed = performance.now() - started;

	expect(result.timedOut).toBe(true);
	expect(result.success).toBe(false);
	expect(elapsed < 5000).toBe(true);
});

test("runProcess escalates to SIGKILL for a child that ignores SIGTERM", async () => {
	const result = await runProcess(
		["bash", "-c", "trap '' TERM; sleep 30"],
		{
			killGraceMs: 100,
			stderr: "ignore",
			stdout: "ignore",
			timeoutMs: 100,
		},
	);

	expect(result.timedOut).toBe(true);
});

test("runProcess kills a TERM-resistant descendant even when the group leader exits immediately", async () => {
	const dir = await inTempDir("process-term-resistant-descendant-");
	try {
		const pidFile = join(dir, "descendant.pid");
		const readyFile = join(dir, "ready");
		// The leader exits 143 immediately on SIGTERM, while its child ignores
		// SIGTERM and stays alive in the same process group. Timeout escalation
		// MUST keep probing the group and deliver SIGKILL after killGraceMs.
		const script = [
			`(trap '' TERM; echo $$ > ${pidFile}; touch ${readyFile}; exec sleep 30) &`,
			`while [ ! -f ${readyFile} ]; do sleep 0.01; done`,
			`trap 'exit 143' TERM`,
			`wait`,
		].join("\n");

		const result = await runProcess(["/bin/bash", "--noprofile", "--norc", "-c", script], {
			killGraceMs: 150,
			stderr: "ignore",
			stdout: "ignore",
			timeoutMs: 250,
		});

		expect(result.timedOut).toBe(true);
		const descendantPid = Number.parseInt(
			(await readFile(pidFile, "utf8")).trim(),
			10,
		);
		expect(Number.isInteger(descendantPid)).toBe(true);
		// By the time runProcess returns, the TERM-resistant descendant must be dead.
		expect(isPidAlive(descendantPid)).toBe(false);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("runProcess bounds pipe draining when an outside detached fd holder survives", async () => {
	const dir = await inTempDir("process-pipe-drain-");
	let holderPid: number | null = null;
	try {
		const holderPidFile = join(dir, "holder.pid");
		// Child writes to stdout, spawns a detached process in a NEW session
		// inheriting stdout (so it escapes `-pgid` and keeps the write end open),
		// then exits immediately. Bounded pipe draining must finish promptly.
		const script = `import { writeFileSync } from "node:fs";
const holder = Bun.spawn(["/bin/sleep", "30"], {
	detached: true,
	stdin: "ignore",
	stdout: "inherit",
	stderr: "ignore",
});
holder.unref();
writeFileSync(${JSON.stringify(holderPidFile)}, String(holder.pid));
process.stdout.write("captured-before-exit\\n");
process.exit(0);
`;
		const started = performance.now();
		const result = await runProcess([process.execPath, "-e", script], {
			pipeDrainTimeoutMs: 200,
			stderr: "ignore",
			stdin: "ignore",
			stdout: "pipe",
			timeoutMs: 5000,
		});
		const elapsed = performance.now() - started;

		holderPid = Number.parseInt(
			(await readFile(holderPidFile, "utf8")).trim(),
			10,
		);
		expect(result.timedOut).toBe(false);
		expect(result.success).toBe(true);
		expect(result.stdout).toContain("captured-before-exit\n");
		expect(elapsed < 3000).toBe(true);
	} finally {
		if (holderPid !== null) {
			try {
				process.kill(holderPid, "SIGKILL");
			} catch {
				// Already exited.
			}
		}
		await rm(dir, { force: true, recursive: true });
	}
});

test("shutdownActiveProcesses terminates tracked children and rejects new spawns during shutdown", async () => {
	const dir = await inTempDir("process-shutdown-");
	try {
		const pidFile = join(dir, "child.pid");
		const readyFile = join(dir, "ready");
		const running = runProcess(
			[
				"/bin/bash",
				"--noprofile",
				"--norc",
				"-c",
				`trap '' TERM; echo $$ > ${pidFile}; touch ${readyFile}; exec sleep 30`,
			],
			{ killGraceMs: 100, stderr: "ignore", stdout: "ignore" },
		);

		const deadline = Date.now() + 5000;
		while (!existsSync(readyFile) && Date.now() < deadline) {
			await Bun.sleep(15);
		}
		expect(activeProcessCount()).toBeGreaterThanOrEqual(1);

		await shutdownActiveProcesses("SIGTERM", { graceMs: 100 });
		const result = await running;
		expect(result.cancelledBy).toBe("SIGTERM");
		expect(result.success).toBe(false);

		const pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
		expect(isPidAlive(pid)).toBe(false);

		// Verify installProcessShutdownHandlers invokes onBeforeExit and exit
		// callback cleanly and blocks new spawns while shutting down.
		const observed: {
			beforeExitSignal: NodeJS.Signals | null;
			exitCalledWith: number | null;
			spawnRejectedDuringShutdown: boolean;
		} = {
			beforeExitSignal: null,
			exitCalledWith: null,
			spawnRejectedDuringShutdown: false,
		};
		const cleanup = installProcessShutdownHandlers(
			async (sig) => {
				observed.beforeExitSignal = sig;
				try {
					await runProcess(["/usr/bin/true"]);
				} catch (error) {
					observed.spawnRejectedDuringShutdown =
						error instanceof ProcessShutdownError;
				}
			},
			{
				exit: (code) => {
					observed.exitCalledWith = code;
				},
				graceMs: 100,
			},
		);
		try {
			process.emit("SIGTERM", "SIGTERM");
			const waitDone = Date.now() + 3000;
			while (observed.exitCalledWith === null && Date.now() < waitDone) {
				await Bun.sleep(15);
			}
			expect(observed.beforeExitSignal).toBe("SIGTERM");
			expect(observed.spawnRejectedDuringShutdown).toBe(true);
			expect(observed.exitCalledWith).toBe(signalExitCode("SIGTERM"));
		} finally {
			cleanup();
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

// ---------------------------------------------------------------------------
// Must Fix 1: Dry-run must be strictly read-only
// ---------------------------------------------------------------------------

test("--dry-run, --dry-run --latest, and --dry-run --latest --force perform zero filesystem or git writes", async () => {
	const repo = await createRepo();
	const isolatedHome = await inTempDir("dry-run-home-");
	try {
		// Create minimal dotfiles repo structure (Configs/nix/.config/nix/flake.nix + setup)
		// without any machine.nix, and push a newer commit to origin/main.
		const nixDir = join(repo.work, "Configs", "nix", ".config", "nix");
		await mkdir(nixDir, { recursive: true });
		await writeFile(join(nixDir, "flake.nix"), "{ }\n", "utf8");
		await writeFile(join(repo.work, "setup"), "#!/bin/sh\n", "utf8");
		await git(repo.work, ["add", "."]);
		await git(repo.work, ["commit", "-m", "add flake"]);
		await git(repo.work, ["push", "origin", "main"]);

		await git(repo.other, ["pull", "--ff-only"]);
		await pushRemoteChange(repo, "remote-newer\n");

		// Make local checkout dirty + untracked.
		await writeFile(join(repo.work, "README.md"), "local-dirty\n", "utf8");
		await writeFile(join(repo.work, "untracked.txt"), "keep-me\n", "utf8");

		const headBefore = await git(repo.work, ["rev-parse", "HEAD"]);
		const originBefore = await git(repo.work, ["rev-parse", "origin/main"]);

		const invocations = [
			["rebuild", "--dry-run"],
			["rebuild", "--dry-run", "--lite"],
			["rebuild", "--dry-run", "--latest"],
			["rebuild", "--dry-run", "--latest", "--force"],
		];

		for (const args of invocations) {
			const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
				cwd: repo.work,
				env: {
					...process.env,
					DOTFILES_DIR: repo.work,
					HOME: isolatedHome,
					NO_COLOR: "1",
					USER: "tester",
				},
				stderr: "pipe",
				stdin: "ignore",
				stdout: "pipe",
			});
			const [code, stdout, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);

			expect(code).toBe(0);
			expect(stderr).toBe("");
			expect(stdout).toContain("Rebuild plan");
			expect(stdout).toContain("would generate");
			if (args.includes("--lite")) {
				expect(stdout).toContain("lite = true");
			}
			if (args.includes("--force")) {
				expect(stdout).toContain("--latest --force hard-resets dotfiles");
			}

			// Zero git writes (not even git fetch!) and zero local file changes.
			expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(headBefore);
			expect(await git(repo.work, ["rev-parse", "origin/main"])).toBe(
				originBefore,
			);
			expect(await readFile(join(repo.work, "README.md"), "utf8")).toBe(
				"local-dirty\n",
			);
			expect(await readFile(join(repo.work, "untracked.txt"), "utf8")).toBe(
				"keep-me\n",
			);

			// Zero filesystem writes: no machine.nix, no lock, no log, no report.
			expect(existsSync(join(nixDir, "machine.nix"))).toBe(false);
			expect(existsSync(join(isolatedHome, ".config", "nix", "machine.nix")))
				.toBe(false);
			expect(existsSync(join(isolatedHome, ".local"))).toBe(false);
		}
	} finally {
		await rm(repo.root, { force: true, recursive: true });
		await rm(isolatedHome, { force: true, recursive: true });
	}
});

// ---------------------------------------------------------------------------
// Must Fix 6: Fresh GC-rooted build outputs + stale output rejection + trusted bins
// ---------------------------------------------------------------------------

test("a stale last-build link plus a zero-exit build cannot activate", async () => {
	const dir = await inTempDir("build-stale-");
	try {
		const storeDir = join(dir, "nix-store");
		const oldStore = await createFakeStoreEntry(
			storeDir,
			"11111111111111111111111111111111-old-darwin-system",
		);
		const record = join(dir, "nh.log");
		const options = buildOptions(dir, storeDir, {
			FAKE_NH_BUILD_MODE: "no-link",
			FAKE_NH_RECORD: record,
		});
		// Plant a valid stale `last-build` symlink from an earlier run.
		await symlink(oldStore, options.outputLink);

		const build = await buildConfiguration(options);
		expect(build.status).toBe("FAILED");
		expect(build.outputPath).toBeNull();
		expect(build.detail).toContain("out-link was not created");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("verifyBuildOutputLink rejects non-top-level, non-store, missing-activate, and escaping targets", async () => {
	const dir = await inTempDir("verify-output-");
	try {
		const storeDir = join(dir, "nix-store");
		await mkdir(storeDir, { recursive: true });

		// Valid store entry.
		const goodEntry = await createFakeStoreEntry(
			storeDir,
			"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-darwin-system-1",
		);
		const goodLink = join(dir, "good");
		await symlink(goodEntry, goodLink);
		const okRes = await verifyBuildOutputLink(goodLink, storeDir);
		expect(okRes).toEqual({ ok: true, outputPath: goodEntry });

		// Subpath inside store entry (not top-level).
		const subDir = join(goodEntry, "bin");
		await mkdir(subDir);
		const subLink = join(dir, "sub");
		await symlink(subDir, subLink);
		expect((await verifyBuildOutputLink(subLink, storeDir)).ok).toBe(false);

		// Bad store entry name (missing 32-char Nix hash prefix).
		const badNameDir = join(storeDir, "not-a-hash-system");
		await mkdir(badNameDir);
		await writeFile(join(badNameDir, "activate"), "#!/bin/sh\n", "utf8");
		await chmod(join(badNameDir, "activate"), 0o755);
		const badNameLink = join(dir, "bad-name");
		await symlink(badNameDir, badNameLink);
		expect((await verifyBuildOutputLink(badNameLink, storeDir)).ok).toBe(false);

		// Missing or non-executable activate script.
		const noActDir = join(
			storeDir,
			"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-no-activate",
		);
		await mkdir(noActDir);
		await writeFile(join(noActDir, "activate"), "#!/bin/sh\n", "utf8");
		await chmod(join(noActDir, "activate"), 0o644);
		const noActLink = join(dir, "no-act");
		await symlink(noActDir, noActLink);
		expect((await verifyBuildOutputLink(noActLink, storeDir)).ok).toBe(false);

		// Activate symlink escaping storeDir to user-writable path.
		const outsideScript = join(dir, "evil-activate");
		await writeFile(outsideScript, "#!/bin/sh\n", "utf8");
		await chmod(outsideScript, 0o755);
		const escapeDir = join(
			storeDir,
			"cccccccccccccccccccccccccccccccc-escape-activate",
		);
		await mkdir(escapeDir);
		await symlink(outsideScript, join(escapeDir, "activate"));
		const escapeLink = join(dir, "escape");
		await symlink(escapeDir, escapeLink);
		expect((await verifyBuildOutputLink(escapeLink, storeDir)).ok).toBe(false);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("resolveTrustedExecutable ignores user-PATH shims and fails closed when absent", async () => {
	const dir = await inTempDir("trusted-bin-");
	const prevPath = process.env.PATH;
	try {
		const userBin = join(dir, "user-bin");
		await mkdir(userBin);
		const shim = join(userBin, "sudo");
		await writeFile(shim, "#!/bin/sh\necho PWNED\n", "utf8");
		await chmod(shim, 0o755);
		process.env.PATH = `${userBin}:${prevPath ?? ""}`;

		const resolvedSudo = await resolveTrustedExecutable("sudo");
		expect(resolvedSudo).not.toBe(shim);
		if (resolvedSudo) {
			expect(resolvedSudo.startsWith(userBin)).toBe(false);
		}

		expect(await resolveTrustedExecutable("definitely-no-such-binary")).toBeNull();
		expect(await resolveTrustedExecutable("../sudo")).toBeNull();

		// Explicit trustedDirs override for test fixtures works on executables only.
		const trustedDir = join(dir, "trusted");
		await mkdir(trustedDir);
		const tool = join(trustedDir, "nix-env");
		await writeFile(tool, "#!/bin/sh\nexit 0\n", "utf8");
		await chmod(tool, 0o755);
		expect(
			await resolveTrustedExecutable("nix-env", {
				requireRootOwned: false,
				trustedDirs: [trustedDir],
			}),
		).toBe(tool);
	} finally {
		if (prevPath === undefined) delete process.env.PATH;
		else process.env.PATH = prevPath;
		await rm(dir, { force: true, recursive: true });
	}
});

// ---------------------------------------------------------------------------
// Build / activation split + Must Fix 4 (Darwin profile restore & verification)
// ---------------------------------------------------------------------------

/** Build a realistic fake Darwin `nix-env` that manages numbered profile links. */
async function createFakeDarwinNixEnv(
	dir: string,
	record: string,
	profileDir: string,
): Promise<string> {
	const script = join(dir, "fake-nix-env");
	await writeFile(
		script,
		`#!/bin/sh
set -eu
printf 'nix-env %s\\n' "$*" >> ${JSON.stringify(record)}
profile=""
mode=""
value=""
while [ "$#" -gt 0 ]; do
	case "$1" in
		--profile) profile="$2"; shift 2 ;;
		--set) mode="set"; value="$2"; shift 2 ;;
		--switch-generation) mode="switch"; value="$2"; shift 2 ;;
		*) shift ;;
	esac
done
if [ "$mode" = "set" ]; then
	ln -sfn "$value" "${profileDir}/system-42-link"
	ln -sfn "system-42-link" "$profile"
elif [ "$mode" = "switch" ]; then
	ln -sfn "system-\${value}-link" "$profile"
fi
`,
		"utf8",
	);
	await chmod(script, 0o755);
	return script;
}

test("a timed-out build cannot reach activation", async () => {
	const dir = await inTempDir("build-timeout-");
	try {
		const storeDir = join(dir, "nix-store");
		const record = join(dir, "nh.log");
		const options = buildOptions(dir, storeDir, {
			FAKE_NH_BUILD_MODE: "timeout",
			FAKE_NH_RECORD: record,
		});
		options.timeoutMs = 200;
		options.killGraceMs = 200;

		const build = await buildConfiguration(options);
		expect(build.status).toBe("FAILED");
		expect(build.timedOut).toBe(true);
		expect(build.outputPath).toBeNull();

		const invocations = await readRecord(record);
		expect(invocations.length).toBe(1);
		expect(invocations[0]).toContain("darwin build");
		expect(invocations.some((line) => line.includes(" switch "))).toBe(false);
		await expect(stat(options.outputLink)).rejects.toThrow();
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a successful build passes its exact store path to one Darwin activation and requires both links", async () => {
	const dir = await inTempDir("build-activate-ok-");
	try {
		const storeDir = join(dir, "nix-store");
		const profileDir = join(dir, "profiles");
		await mkdir(profileDir, { recursive: true });
		const record = join(dir, "nh.log");
		const currentSystem = join(dir, "current-system");
		const systemProfile = join(profileDir, "system");

		const oldStore = await createFakeStoreEntry(
			storeDir,
			"11111111111111111111111111111111-darwin-system-old",
		);
		const newStoreName = "cccccccccccccccccccccccccccccccc-darwin-system-new";
		const newStore = await createFakeStoreEntry(
			storeDir,
			newStoreName,
			`#!/bin/sh
printf 'activate-new\\n' >> ${JSON.stringify(record)}
ln -sfn ${JSON.stringify(join(await realpath(storeDir), newStoreName))} ${JSON.stringify(currentSystem)}
`,
		);

		await symlink(oldStore, join(profileDir, "system-41-link"));
		await symlink("system-41-link", systemProfile);
		await symlink(oldStore, currentSystem);

		const options = buildOptions(dir, storeDir, {
			FAKE_NH_RECORD: record,
			FAKE_NH_STORE_PATH: newStore,
		});
		const build = await buildConfiguration(options);
		expect(build.status).toBe("OK");
		if (build.status !== "OK") throw new Error("unreachable");
		expect(build.outputPath).toBe(newStore);

		const fakeNixEnv = await createFakeDarwinNixEnv(dir, record, profileDir);
		const activation = await activateConfiguration({
			currentSystemPath: currentSystem,
			dotfilesDir: dir,
			extraEnv: {},
			nixEnvPath: fakeNixEnv,
			outputPath: build.outputPath,
			platform: "darwin",
			privileged: false,
			rootOnlyNix: false,
			systemProfilePath: systemProfile,
		});

		expect(activation.status).toBe("OK");
		expect(activation.profileTarget).toBe(newStore);
		expect(activation.liveTarget).toBe(newStore);

		const invocations = await readRecord(record);
		const profileSets = invocations.filter((line) =>
			line.startsWith("nix-env ")
		);
		expect(profileSets).toEqual([
			`nix-env --profile ${systemProfile} --set ${newStore}`,
		]);
		expect(
			invocations.filter((line) => line === "activate-new").length,
		).toBe(1);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("Darwin activation failure restores the previous profile generation and reports live/recovery honestly", async () => {
	const dir = await inTempDir("darwin-activate-restore-");
	try {
		const storeDir = join(dir, "nix-store");
		const profileDir = join(dir, "profiles");
		await mkdir(profileDir, { recursive: true });
		const record = join(dir, "act.log");
		const currentSystem = join(dir, "current-system");
		const systemProfile = join(profileDir, "system");

		const oldStore = await createFakeStoreEntry(
			storeDir,
			"11111111111111111111111111111111-darwin-system-old",
		);
		const failingStore = await createFakeStoreEntry(
			storeDir,
			"22222222222222222222222222222222-darwin-system-bad",
			`#!/bin/sh
printf 'activate-bad\\n' >> ${JSON.stringify(record)}
exit 1
`,
		);

		await symlink(oldStore, join(profileDir, "system-41-link"));
		await symlink("system-41-link", systemProfile);
		await symlink(oldStore, currentSystem);

		const fakeNixEnv = await createFakeDarwinNixEnv(dir, record, profileDir);
		const activation = await activateConfiguration({
			currentSystemPath: currentSystem,
			dotfilesDir: dir,
			extraEnv: {},
			nixEnvPath: fakeNixEnv,
			outputPath: failingStore,
			platform: "darwin",
			privileged: false,
			rootOnlyNix: false,
			systemProfilePath: systemProfile,
		});

		expect(activation.status).toBe("FAILED");
		expect(activation.profileTarget).toBe(oldStore);
		expect(activation.liveTarget).toBe(oldStore);
		expect(activation.recovery?.attempted).toBe(true);
		expect(activation.recovery?.profileRestored).toBe(true);
		expect(activation.recovery?.liveRecoveryAttempted).toBe(false);
		expect(await realpath(systemProfile)).toBe(oldStore);

		const invocations = await readRecord(record);
		expect(invocations).toEqual([
			`nix-env --profile ${systemProfile} --set ${failingStore}`,
			"activate-bad",
			`nix-env --profile ${systemProfile} --switch-generation 41`,
		]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("Darwin partial activation that moved current-system before failing recovers both links", async () => {
	const dir = await inTempDir("darwin-partial-recover-");
	try {
		const storeDir = join(dir, "nix-store");
		await mkdir(storeDir, { recursive: true });
		const profileDir = join(dir, "profiles");
		await mkdir(profileDir, { recursive: true });
		const record = join(dir, "act.log");
		const currentSystem = join(dir, "current-system");
		const systemProfile = join(profileDir, "system");

		const oldStoreName = "11111111111111111111111111111111-darwin-system-old";
		const oldStore = await createFakeStoreEntry(
			storeDir,
			oldStoreName,
			`#!/bin/sh
printf 'activate-old-recovery\\n' >> ${JSON.stringify(record)}
ln -sfn ${JSON.stringify(join(await realpath(storeDir), oldStoreName))} ${JSON.stringify(currentSystem)}
`,
		);
		const partialStoreName = "33333333333333333333333333333333-darwin-system-partial";
		const partialStore = await createFakeStoreEntry(
			storeDir,
			partialStoreName,
			`#!/bin/sh
printf 'activate-partial\\n' >> ${JSON.stringify(record)}
ln -sfn ${JSON.stringify(join(await realpath(storeDir), partialStoreName))} ${JSON.stringify(currentSystem)}
exit 2
`,
		);

		await symlink(oldStore, join(profileDir, "system-41-link"));
		await symlink("system-41-link", systemProfile);
		await symlink(oldStore, currentSystem);

		const fakeNixEnv = await createFakeDarwinNixEnv(dir, record, profileDir);
		const activation = await activateConfiguration({
			currentSystemPath: currentSystem,
			dotfilesDir: dir,
			extraEnv: {},
			nixEnvPath: fakeNixEnv,
			outputPath: partialStore,
			platform: "darwin",
			privileged: false,
			rootOnlyNix: false,
			systemProfilePath: systemProfile,
		});

		expect(activation.status).toBe("FAILED");
		expect(activation.profileTarget).toBe(oldStore);
		expect(activation.liveTarget).toBe(oldStore);
		expect(activation.recovery?.attempted).toBe(true);
		expect(activation.recovery?.profileRestored).toBe(true);
		expect(activation.recovery?.liveRecoveryAttempted).toBe(true);
		expect(activation.recovery?.liveRecovered).toBe(true);
		expect(await realpath(systemProfile)).toBe(oldStore);
		expect(await realpath(currentSystem)).toBe(oldStore);

		const invocations = await readRecord(record);
		expect(invocations).toContain("activate-old-recovery");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("Darwin activation refuses to report OK if current-system did not switch to the built target", async () => {
	const dir = await inTempDir("darwin-unconverged-");
	try {
		const storeDir = join(dir, "nix-store");
		const profileDir = join(dir, "profiles");
		await mkdir(profileDir, { recursive: true });
		const record = join(dir, "act.log");
		const currentSystem = join(dir, "current-system");
		const systemProfile = join(profileDir, "system");

		const oldStore = await createFakeStoreEntry(
			storeDir,
			"11111111111111111111111111111111-darwin-system-old",
		);
		// Exits 0 without moving current-system!
		const noopStore = await createFakeStoreEntry(
			storeDir,
			"44444444444444444444444444444444-darwin-system-noop",
			"#!/bin/sh\nexit 0\n",
		);

		await symlink(oldStore, join(profileDir, "system-41-link"));
		await symlink("system-41-link", systemProfile);
		await symlink(oldStore, currentSystem);

		const fakeNixEnv = await createFakeDarwinNixEnv(dir, record, profileDir);
		const activation = await activateConfiguration({
			currentSystemPath: currentSystem,
			dotfilesDir: dir,
			extraEnv: {},
			nixEnvPath: fakeNixEnv,
			outputPath: noopStore,
			platform: "darwin",
			privileged: false,
			rootOnlyNix: false,
			systemProfilePath: systemProfile,
		});

		expect(activation.status).toBe("FAILED");
		expect(activation.detail).toContain("did not converge");
		expect(activation.recovery?.profileRestored).toBe(true);
		expect(await realpath(systemProfile)).toBe(oldStore);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("Darwin activation restores profile even when activate spawn throws", async () => {
	const dir = await inTempDir("darwin-activate-throw-");
	try {
		const storeDir = join(dir, "nix-store");
		const profileDir = join(dir, "profiles");
		await mkdir(profileDir, { recursive: true });
		const record = join(dir, "act.log");
		const currentSystem = join(dir, "current-system");
		const systemProfile = join(profileDir, "system");

		const oldStore = await createFakeStoreEntry(
			storeDir,
			"11111111111111111111111111111111-darwin-system-old",
		);
		const targetStore = await createFakeStoreEntry(
			storeDir,
			"55555555555555555555555555555555-darwin-system-missing-act",
		);

		await symlink(oldStore, join(profileDir, "system-41-link"));
		await symlink("system-41-link", systemProfile);
		await symlink(oldStore, currentSystem);

		const fakeNixEnv = await createFakeDarwinNixEnv(dir, record, profileDir);
		const activation = await activateConfiguration({
			activatePath: join(dir, "nonexistent-activate-binary"),
			currentSystemPath: currentSystem,
			dotfilesDir: dir,
			extraEnv: {},
			nixEnvPath: fakeNixEnv,
			outputPath: targetStore,
			platform: "darwin",
			privileged: false,
			rootOnlyNix: false,
			systemProfilePath: systemProfile,
		});

		expect(activation.status).toBe("FAILED");
		expect(activation.detail).toContain("activation threw");
		expect(activation.recovery?.profileRestored).toBe(true);
		expect(await realpath(systemProfile)).toBe(oldStore);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("parseDarwinGenerationNumber parses generation links cleanly", () => {
	expect(parseDarwinGenerationNumber("system-42-link")).toBe(42);
	expect(parseDarwinGenerationNumber("/nix/var/nix/profiles/system-7-link"))
		.toBe(7);
	expect(parseDarwinGenerationNumber("/nix/store/abc-system")).toBeNull();
	expect(parseDarwinGenerationNumber(null)).toBeNull();
});

// ---------------------------------------------------------------------------
// Must Fix 5: Root-only Linux elevated build + Home Manager user identity
// ---------------------------------------------------------------------------

test("root-only Linux elevates activationPackage build and preserves target-user HOME/USER across sudo env_reset", async () => {
	const dir = await inTempDir("root-only-linux-");
	try {
		const storeDir = join(dir, "nix-store");
		await mkdir(storeDir, { recursive: true });
		const fakeHome = join(dir, "home", "tester");
		const hmProfile = join(
			fakeHome,
			".local",
			"state",
			"nix",
			"profiles",
			"home-manager",
		);
		await mkdir(join(fakeHome, ".local", "state", "nix", "profiles"), {
			recursive: true,
		});
		const fakeNixConfig = join(dir, "nix-config");
		await mkdir(fakeNixConfig, { recursive: true });
		const record = join(dir, "root-only.log");

		const storeName = "66666666666666666666666666666666-home-manager-generation";
		const storeEntry = await createFakeStoreEntry(
			storeDir,
			storeName,
			`#!/bin/sh
set -eu
printf 'hm-activate USER=%s HOME=%s NIX_USER_CONFIG_DIR=%s\\n' "\${USER:-}" "\${HOME:-}" "\${NIX_USER_CONFIG_DIR:-}" >> ${JSON.stringify(record)}
if [ "\${USER:-}" != "tester" ] || [ "\${HOME:-}" != ${JSON.stringify(fakeHome)} ] || [ "\${NIX_USER_CONFIG_DIR:-}" != ${JSON.stringify(fakeNixConfig)} ]; then
	echo "Home Manager identity mismatch under sudo" >&2
	exit 1
fi
ln -sfn ${JSON.stringify(join(await realpath(storeDir), storeName))} ${JSON.stringify(hmProfile)}
`,
		);

		// Fake `sudo` that actively simulates `Defaults env_reset` (sets
		// USER=root, HOME=/root, unsets NIX_USER_CONFIG_DIR & DOT_DISABLE_CHECKS_PKGS)
		// before execing its arguments.
		const fakeSudo = join(dir, "fake-sudo");
		await writeFile(
			fakeSudo,
			`#!/bin/sh
set -eu
printf 'sudo %s\\n' "$*" >> ${JSON.stringify(record)}
exec /usr/bin/env -i PATH="/usr/bin:/bin" HOME="/root" USER="root" LOGNAME="root" "$@"
`,
			"utf8",
		);
		await chmod(fakeSudo, 0o755);

		// Fake `nix` that validates the explicit `homeConfigurations.<name>.activationPackage`
		// attr and verifies env vars survived sudo env_reset.
		const fakeNix = join(dir, "fake-nix");
		await writeFile(
			fakeNix,
			`#!/bin/sh
set -eu
printf 'nix %s|USER=%s|HOME=%s|NIX_CFG=%s|DISABLE=%s\\n' "$*" "\${USER:-}" "\${HOME:-}" "\${NIX_USER_CONFIG_DIR:-}" "\${DOT_DISABLE_CHECKS_PKGS:-}" >> ${JSON.stringify(record)}
if [ "\${USER:-}" != "tester" ] || [ "\${HOME:-}" != ${JSON.stringify(fakeHome)} ] || [ "\${NIX_USER_CONFIG_DIR:-}" != ${JSON.stringify(fakeNixConfig)} ]; then
	echo "eval env stripped by sudo" >&2
	exit 1
fi
out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--out-link" ]; then out="$2"; shift 2; continue; fi
	shift
done
ln -sfn ${JSON.stringify(storeEntry)} "$out"
`,
			"utf8",
		);
		await chmod(fakeNix, 0o755);

		const build = await buildConfiguration({
			attempts: 1,
			dotfilesDir: dir,
			envPath: "/usr/bin/env",
			extraEnv: {},
			flakeDir: join(dir, "flake"),
			machineConfig: { system: "x86_64-linux", username: "tester" },
			nh: [],
			nixConfigDir: fakeNixConfig,
			nixPath: fakeNix,
			outputLink: join(dir, "last-build"),
			platform: "linux",
			rootOnlyNix: true,
			storeDir,
			sudoPath: fakeSudo,
			targetHome: fakeHome,
			timeoutMs: 10_000,
		});

		expect(build.status).toBe("OK");
		if (build.status !== "OK") throw new Error("unreachable");
		expect(build.outputPath).toBe(storeEntry);

		const activation = await activateConfiguration({
			dotfilesDir: dir,
			envPath: "/usr/bin/env",
			extraEnv: {},
			homeProfilePath: hmProfile,
			machineConfig: { system: "x86_64-linux", username: "tester" },
			nixConfigDir: fakeNixConfig,
			outputPath: build.outputPath,
			platform: "linux",
			privileged: true,
			rootOnlyNix: true,
			sudoPath: fakeSudo,
			targetHome: fakeHome,
		});

		expect(activation.status).toBe("OK");
		expect(activation.liveTarget).toBe(storeEntry);

		const lines = await readRecord(record);
		expect(
			lines.some((line) =>
				line.includes(
					"homeConfigurations.tester@x86_64-linux.activationPackage",
				)
			),
		).toBe(true);
		expect(
			lines.some((line) =>
				line ===
					`hm-activate USER=tester HOME=${fakeHome} NIX_USER_CONFIG_DIR=${fakeNixConfig}`
			),
		).toBe(true);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("homeManagerProfileCandidates and resolveHomeManagerProfilePath support XDG and legacy layouts", async () => {
	const dir = await inTempDir("hm-profile-resolve-");
	try {
		const xdgState = join(dir, "xdg-state");
		expect(homeManagerProfileCandidates(dir, "tester", xdgState)).toEqual([
			join(xdgState, "nix/profiles/home-manager"),
			"/nix/var/nix/profiles/per-user/tester/home-manager",
			join(dir, ".nix-profile"),
		]);

		// Legacy ~/.nix-profile fallback when XDG path does not exist.
		const legacyLink = join(dir, ".nix-profile");
		await symlink(join(dir, "gen1"), legacyLink);
		expect(await resolveHomeManagerProfilePath(dir, "tester", xdgState)).toBe(
			legacyLink,
		);

		// XDG state profile wins when present.
		const xdgProfile = join(xdgState, "nix/profiles/home-manager");
		await mkdir(join(xdgState, "nix/profiles"), { recursive: true });
		await symlink(join(dir, "gen2"), xdgProfile);
		expect(await resolveHomeManagerProfilePath(dir, "tester", xdgState)).toBe(
			xdgProfile,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

// ---------------------------------------------------------------------------
// Check-phase retry classification (Should Fix: per-derivation + modern Nix)
// ---------------------------------------------------------------------------

test("a check-phase build failure retries once with checks disabled", async () => {
	const dir = await inTempDir("build-retry-");
	try {
		const storeDir = join(dir, "nix-store");
		const storeEntry = await createFakeStoreEntry(
			storeDir,
			"77777777777777777777777777777777-darwin-system",
		);
		const record = join(dir, "nh.log");
		const counter = join(dir, "counter");
		const options = buildOptions(dir, storeDir, {
			FAKE_NH_BUILD_MODE: "check-fail-once",
			FAKE_NH_COUNTER: counter,
			FAKE_NH_RECORD: record,
			FAKE_NH_STORE_PATH: storeEntry,
		});

		const build = await buildConfiguration(options);
		expect(build.status).toBe("OK");

		const builds = (await readRecord(record)).filter((line) =>
			line.includes("darwin build")
		);
		expect(builds.length).toBe(2);
		expect(builds[0]?.endsWith("env=")).toBe(true);
		expect(builds[1]).toContain("env=fakepkg");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a fixed-output hash mismatch is never retried", async () => {
	const dir = await inTempDir("build-fod-");
	try {
		const storeDir = join(dir, "nix-store");
		const record = join(dir, "nh.log");
		const options = buildOptions(dir, storeDir, {
			FAKE_NH_BUILD_MODE: "fod-fail",
			FAKE_NH_RECORD: record,
		});

		const build = await buildConfiguration(options);
		expect(build.status).toBe("FAILED");
		if (build.status !== "FAILED") throw new Error("unreachable");
		expect(build.detail).toContain("fixed-output");

		const builds = (await readRecord(record)).filter((line) =>
			line.includes("darwin build")
		);
		expect(builds.length).toBe(1);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a plain build failure does not retry or activate", async () => {
	const dir = await inTempDir("build-plain-");
	try {
		const storeDir = join(dir, "nix-store");
		const record = join(dir, "nh.log");
		const options = buildOptions(dir, storeDir, {
			FAKE_NH_BUILD_MODE: "plain-fail",
			FAKE_NH_RECORD: record,
		});

		const build = await buildConfiguration(options);
		expect(build.status).toBe("FAILED");
		expect((await readRecord(record)).length).toBe(1);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("the build retry limit is bounded", async () => {
	const dir = await inTempDir("build-limit-");
	try {
		const storeDir = join(dir, "nix-store");
		const record = join(dir, "nh.log");
		const options = buildOptions(dir, storeDir, {
			FAKE_NH_BUILD_MODE: "check-fail",
			FAKE_NH_RECORD: record,
		});
		options.attempts = 2;

		const build = await buildConfiguration(options);
		expect(build.status).toBe("FAILED");
		expect((await readRecord(record)).length).toBe(2);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("extractCheckFailedPackageNames handles modern Nix diagnostics and avoids cross-package bleed", () => {
	// Current Nix `builder for '...drv' failed` + trailing log lines.
	const modernLog = [
		"error: builder for '/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-kubernetes-helm-3.17.0.drv' failed with exit code 1;",
		"       last 10 log lines:",
		"       > --- FAIL: TestHelmLint (0.04s)",
		"       > FAIL",
	].join("\n");
	expect(extractCheckFailedPackageNames(modernLog)).toEqual([
		"kubernetes-helm",
	]);

	// Unrelated earlier FAIL warning far away from a compile failure must NOT
	// trigger check-phase retry for the compiling package.
	const unrelatedLog = [
		"otherpkg> FAIL: benign earlier test noise",
		...Array.from({ length: 60 }, (_, i) => `compilepkg> compiling file ${i}.c`),
		"compilepkg> error: undefined reference to `foo'",
		"error: builder for '/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-compilepkg-2.0.0.drv' failed with exit code 2",
	].join("\n");
	expect(extractCheckFailedPackageNames(unrelatedLog)).toEqual([]);

	expect(
		isFixedOutputMismatch(
			"error: hash mismatch in fixed-output derivation '/nix/store/x.drv'",
		),
	).toBe(true);
	expect(isFixedOutputMismatch("error: test result: FAILED")).toBe(false);
});

test("build and activation argv match platform and privilege contracts", () => {
	const base = {
		flakeDir: "/repo/Configs/nix/.config/nix",
		machineConfig: { system: "aarch64-darwin", username: "tester" },
		nh: ["/bin/nh"],
		outputLink: "/home/tester/.local/state/dotfiles/last-build",
	};

	expect(nhBuildArgs({ ...base, platform: "darwin" })).toEqual([
		"/bin/nh",
		"darwin",
		"build",
		base.flakeDir,
		"-H",
		"default",
		"--impure",
		"-o",
		base.outputLink,
	]);

	expect(nhBuildArgs({ ...base, platform: "linux" })).toEqual([
		"/bin/nh",
		"home",
		"build",
		base.flakeDir,
		"-c",
		"tester@aarch64-darwin",
		"--impure",
		"-o",
		base.outputLink,
	]);

	expect(
		rootOnlyLinuxBuildArgs({
			disabledChecksPkgs: "fakepkg",
			flakeDir: base.flakeDir,
			machineConfig: { system: "x86_64-linux", username: "tester" },
			nixConfigDir: "/home/tester/.config/nix",
			outputLink: base.outputLink,
			targetHome: "/home/tester",
		}),
	).toContain(
		`${base.flakeDir}#homeConfigurations.tester@x86_64-linux.activationPackage`,
	);

	expect(
		activationCommands({
			outputPath: "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-system",
			platform: "darwin",
			privileged: true,
		}),
	).toEqual([
		[
			"/usr/bin/sudo",
			"/nix/var/nix/profiles/default/bin/nix-env",
			"--profile",
			DARWIN_SYSTEM_PROFILE,
			"--set",
			"/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-system",
		],
		[
			"/usr/bin/sudo",
			"/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-system/activate",
		],
	]);

	// Ordinary Linux keeps unprivileged generation activate.
	expect(
		activationCommands({
			outputPath: "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-home",
			platform: "linux",
			privileged: false,
			rootOnlyNix: false,
		}),
	).toEqual([["/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-home/activate"]]);

	// Root-only Linux preserves target-user identity through sudo + env.
	const rootOnlyAct = activationCommands({
		nixConfigDir: "/home/tester/.config/nix",
		outputPath: "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-home",
		platform: "linux",
		privileged: true,
		rootOnlyNix: true,
		targetHome: "/home/tester",
		username: "tester",
	})[0]!;
	expect(rootOnlyAct[0]).toBe("/usr/bin/sudo");
	expect(rootOnlyAct[1]).toBe("/usr/bin/env");
	expect(rootOnlyAct).toContain("HOME=/home/tester");
	expect(rootOnlyAct).toContain("USER=tester");
	expect(rootOnlyAct).toContain("NIX_USER_CONFIG_DIR=/home/tester/.config/nix");
	expect(rootOnlyAct.at(-1)).toBe(
		"/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-home/activate",
	);
});

// ---------------------------------------------------------------------------
// Must Fix 7: safe --latest fails closed
// ---------------------------------------------------------------------------

interface RepoFixture {
	other: string;
	remote: string;
	root: string;
	work: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
	const proc = Bun.spawn(["git", ...args], {
		cwd,
		env: {
			...process.env,
			GIT_AUTHOR_EMAIL: "dotfiles@example.invalid",
			GIT_AUTHOR_NAME: "Dotfiles Test",
			GIT_COMMITTER_EMAIL: "dotfiles@example.invalid",
			GIT_COMMITTER_NAME: "Dotfiles Test",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
		},
		stderr: "pipe",
		stdin: "ignore",
		stdout: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	if (code !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr}`);
	}
	return stdout.trim();
}

async function createRepo(): Promise<RepoFixture> {
	const root = await inTempDir("dotfiles-git-");
	const remote = join(root, "remote.git");
	const work = join(root, "work");
	const other = join(root, "other");

	await git(root, ["init", "--bare", "--initial-branch=main", remote]);
	await git(root, ["clone", remote, work]);
	await writeFile(join(work, "README.md"), "initial\n", "utf8");
	await git(work, ["add", "README.md"]);
	await git(work, ["commit", "-m", "initial"]);
	await git(work, ["push", "-u", "origin", "main"]);

	await git(root, ["clone", remote, other]);
	return { other, remote, root, work };
}

function repoContext(dir: string): RebuildContext {
	return {
		dotfilesDir: dir,
		flakeDir: dir,
		nixConfigDir: dir,
		rootOnlyNix: false,
	};
}

async function pushRemoteChange(repo: RepoFixture, content: string) {
	await writeFile(join(repo.other, "README.md"), content, "utf8");
	await git(repo.other, ["add", "README.md"]);
	await git(repo.other, ["commit", "-m", "remote change"]);
	await git(repo.other, ["push", "origin", "main"]);
}

test("--latest skips a dirty tree and preserves local work", async () => {
	const repo = await createRepo();
	try {
		await pushRemoteChange(repo, "remote\n");
		const local = join(repo.work, "README.md");
		await writeFile(local, "local edit\n", "utf8");
		await writeFile(join(repo.work, "untracked.txt"), "keep me\n", "utf8");
		const head = await git(repo.work, ["rev-parse", "HEAD"]);

		const outcome = await updateDotfilesRepo(repoContext(repo.work), {
			latest: true,
		});

		expect(outcome.status).toBe("SKIPPED");
		expect(outcome.detail).toContain("local changes");
		expect(await readFile(local, "utf8")).toBe("local edit\n");
		expect(await readFile(join(repo.work, "untracked.txt"), "utf8")).toBe(
			"keep me\n",
		);
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(head);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--latest skips a detached HEAD", async () => {
	const repo = await createRepo();
	try {
		await pushRemoteChange(repo, "remote\n");
		await git(repo.work, ["checkout", "--detach"]);
		const head = await git(repo.work, ["rev-parse", "HEAD"]);

		const outcome = await updateDotfilesRepo(repoContext(repo.work), {
			latest: true,
		});

		expect(outcome.status).toBe("SKIPPED");
		expect(outcome.detail).toContain("detached");
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(head);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--latest skips a local main that is ahead of origin", async () => {
	const repo = await createRepo();
	try {
		await writeFile(join(repo.work, "ahead.txt"), "ahead\n", "utf8");
		await git(repo.work, ["add", "ahead.txt"]);
		await git(repo.work, ["commit", "-m", "local work"]);
		const head = await git(repo.work, ["rev-parse", "HEAD"]);

		const outcome = await updateDotfilesRepo(repoContext(repo.work), {
			latest: true,
		});

		expect(outcome.status).toBe("SKIPPED");
		expect(outcome.detail).toContain("ahead");
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(head);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--latest skips diverged history without resetting", async () => {
	const repo = await createRepo();
	try {
		await writeFile(join(repo.work, "local.txt"), "local\n", "utf8");
		await git(repo.work, ["add", "local.txt"]);
		await git(repo.work, ["commit", "-m", "local work"]);
		const head = await git(repo.work, ["rev-parse", "HEAD"]);
		await pushRemoteChange(repo, "remote\n");

		const outcome = await updateDotfilesRepo(repoContext(repo.work), {
			latest: true,
		});

		expect(outcome.status).toBe("SKIPPED");
		expect(outcome.detail).toContain("diverged");
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(head);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--latest fails closed when git status fails instead of treating it as clean", async () => {
	const repo = await createRepo();
	try {
		await pushRemoteChange(repo, "remote\n");
		const head = await git(repo.work, ["rev-parse", "HEAD"]);

		// Fake git wrapper that fails `status` with exit 128 while delegating
		// every other subcommand to real git.
		const fakeGit = join(repo.root, "fake-git");
		const realGit = Bun.which("git") ?? "/usr/bin/git";
		await writeFile(
			fakeGit,
			`#!/bin/sh
if [ "$1" = "status" ]; then
	echo "fatal: index file corrupt" >&2
	exit 128
fi
exec ${JSON.stringify(realGit)} "$@"
`,
			"utf8",
		);
		await chmod(fakeGit, 0o755);

		const outcome = await updateDotfilesRepo(
			repoContext(repo.work),
			{ latest: true },
			{ gitBin: fakeGit },
		);

		expect(outcome.status).toBe("FAILED");
		expect(outcome.detail).toContain("git status failed");
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(head);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--latest refuses to overwrite local gitignored files during ff-only merge", async () => {
	const repo = await createRepo();
	try {
		// Track .gitignore ignoring `local.secret` in both clones.
		await writeFile(join(repo.other, ".gitignore"), "local.secret\n", "utf8");
		await git(repo.other, ["add", ".gitignore"]);
		await git(repo.other, ["commit", "-m", "ignore local.secret"]);
		await git(repo.other, ["push", "origin", "main"]);
		await git(repo.work, ["pull", "--ff-only"]);

		// Create precious local ignored file in `work`.
		await writeFile(
			join(repo.work, "local.secret"),
			"keep-local-ignored\n",
			"utf8",
		);
		const headBefore = await git(repo.work, ["rev-parse", "HEAD"]);

		// Upstream force-adds `local.secret` to origin/main.
		await writeFile(
			join(repo.other, "local.secret"),
			"upstream-overwrite\n",
			"utf8",
		);
		await git(repo.other, ["add", "-f", "local.secret"]);
		await git(repo.other, ["commit", "-m", "track local.secret"]);
		await git(repo.other, ["push", "origin", "main"]);

		const outcome = await updateDotfilesRepo(repoContext(repo.work), {
			latest: true,
		});

		expect(outcome.status).toBe("FAILED");
		expect(await readFile(join(repo.work, "local.secret"), "utf8")).toBe(
			"keep-local-ignored\n",
		);
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(headBefore);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--latest revalidates branch and HEAD right before merging", async () => {
	const repo = await createRepo();
	try {
		await pushRemoteChange(repo, "remote\n");
		const headBefore = await git(repo.work, ["rev-parse", "HEAD"]);

		// Case 1: branch changes between pre-checks and merge.
		const branchRace = await updateDotfilesRepo(
			repoContext(repo.work),
			{ latest: true },
			{
				beforeMerge: async () => {
					await git(repo.work, ["checkout", "-b", "feature-wip"]);
				},
			},
		);
		expect(branchRace.status).toBe("SKIPPED");
		expect(branchRace.detail).toContain("feature-wip");
		expect(await git(repo.work, ["branch", "--show-current"])).toBe(
			"feature-wip",
		);
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(headBefore);

		// Case 2: HEAD moves on main between pre-checks and merge.
		await git(repo.work, ["checkout", "main"]);
		let movedHead = "";
		const headRace = await updateDotfilesRepo(
			repoContext(repo.work),
			{ latest: true },
			{
				beforeMerge: async () => {
					await writeFile(join(repo.work, "raced.txt"), "new\n", "utf8");
					await git(repo.work, ["add", "raced.txt"]);
					await git(repo.work, ["commit", "-m", "concurrent local commit"]);
					movedHead = await git(repo.work, ["rev-parse", "HEAD"]);
				},
			},
		);
		expect(headRace.status).toBe("SKIPPED");
		expect(headRace.detail).toContain("HEAD moved before merge");
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(movedHead);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--latest fast-forwards a clean main", async () => {
	const repo = await createRepo();
	try {
		await pushRemoteChange(repo, "remote\n");
		const target = await git(repo.other, ["rev-parse", "HEAD"]);

		const outcome = await updateDotfilesRepo(repoContext(repo.work), {
			latest: true,
		});

		expect(outcome.status).toBe("OK");
		expect(outcome.detail).toContain("fast-forwarded");
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(target);
		expect(await readFile(join(repo.work, "README.md"), "utf8")).toBe(
			"remote\n",
		);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--latest reports an already up-to-date checkout as OK", async () => {
	const repo = await createRepo();
	try {
		const outcome = await updateDotfilesRepo(repoContext(repo.work), {
			latest: true,
		});
		expect(outcome.status).toBe("OK");
		expect(outcome.detail).toContain("up to date");
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--force is the only path that discards local work", async () => {
	const repo = await createRepo();
	try {
		await pushRemoteChange(repo, "remote\n");
		await writeFile(join(repo.work, "README.md"), "local edit\n", "utf8");
		await writeFile(join(repo.work, "untracked.txt"), "junk\n", "utf8");

		const outcome = await updateDotfilesRepo(repoContext(repo.work), {
			force: true,
			latest: true,
		});

		expect(outcome.status).toBe("OK");
		expect(await readFile(join(repo.work, "README.md"), "utf8")).toBe(
			"remote\n",
		);
		await expect(stat(join(repo.work, "untracked.txt"))).rejects.toThrow();
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

// ---------------------------------------------------------------------------
// Must Fix 8: Report finalizes on EVERY live run (never stale green JSON)
// ---------------------------------------------------------------------------

test("a live failure before build/activation overwrites yesterday's green last-rebuild.json", async () => {
	const dir = await inTempDir("report-early-fail-");
	const prevHome = process.env.HOME;
	try {
		const fakeRepo = join(dir, "repo");
		const nixDir = join(fakeRepo, "Configs", "nix", ".config", "nix");
		await mkdir(nixDir, { recursive: true });
		await writeFile(join(fakeRepo, "setup"), "#!/bin/sh\n", "utf8");
		await writeFile(join(nixDir, "flake.nix"), "{ }\n", "utf8");
		// Intentionally malformed machine.nix (missing username/system) so the
		// live run fails early — previously this called process.exit(1) and left
		// yesterday's green report untouched.
		await writeFile(join(nixDir, "machine.nix"), "{ }\n", "utf8");

		const fakeHome = join(dir, "home");
		await mkdir(fakeHome, { recursive: true });
		process.env.HOME = fakeHome;

		const reportPath = join(dir, "state", "last-rebuild.json");
		const yesterdayReport = new RebuildReporter({
			now: () => Date.parse("2020-01-01T00:00:00.000Z"),
			path: reportPath,
		}).toReport(0);
		await writeRebuildReport(reportPath, yesterdayReport);

		const code = await runRebuildCommand(
			{},
			{
				dotfilesDir: fakeRepo,
				reportPath,
				skipLock: true,
				skipLogging: true,
			},
		);

		expect(code).toBe(1);
		const updated = JSON.parse(
			await readFile(reportPath, "utf8"),
		) as RebuildReport;
		expect(updated.exitCode).toBe(1);
		expect(updated.timestamp).not.toBe("2020-01-01T00:00:00.000Z");
		expect(updated.failure).toContain("invalid machine.nix");
		expect(updated.steps.map((s) => s.name)).toEqual([...REBUILD_STEP_NAMES]);
	} finally {
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		await rm(dir, { force: true, recursive: true });
	}
});

test("rebuildReportPath lives beside the rebuild log", () => {
	expect(rebuildReportPath("/home/tester")).toBe(
		"/home/tester/.local/state/dotfiles/last-rebuild.json",
	);
});

test("the reporter records checkout update and flake update separately plus profile/live/recovery", async () => {
	const dir = await inTempDir("report-");
	try {
		const path = join(dir, "last-rebuild.json");
		const reporter = new RebuildReporter({ path });
		reporter.setCheckout("abc123", null);
		reporter.setOutputPath("/home/tester/.local/state/dotfiles/last-build");
		reporter.record("update", "SKIPPED", 12, "working tree has local changes");
		reporter.record("flake-update", "OK", 40, "updated flake lock");
		reporter.record("build", "OK", 1200, "built /nix/store/x-system");
		reporter.setActivation({
			generation: "/nix/store/x-system",
			liveTarget: "/nix/store/old-system",
			path: "/nix/store/x-system",
			profileTarget: "/nix/store/old-system",
			recovery: {
				attempted: true,
				detail: "profile restored",
				liveRecovered: null,
				liveRecoveryAttempted: false,
				profileRestored: true,
			},
			status: "FAILED",
		});

		const report = await reporter.finish(1);
		expect(report.rev).toBe("abc123");
		expect(report.ref).toBeNull();
		expect(report.exitCode).toBe(1);
		expect(report.steps.map((step) => step.name)).toEqual([
			...REBUILD_STEP_NAMES,
		]);
		expect(report.steps.find((step) => step.name === "flake-update")?.status)
			.toBe("OK");
		expect(report.steps.find((step) => step.name === "check")?.status).toBe(
			"SKIPPED",
		);
		expect(report.activation.status).toBe("FAILED");
		expect(report.activation.profileTarget).toBe("/nix/store/old-system");
		expect(report.activation.liveTarget).toBe("/nix/store/old-system");
		expect(report.activation.recovery?.profileRestored).toBe(true);

		const written = JSON.parse(await readFile(path, "utf8")) as RebuildReport;
		expect(written).toEqual(report);
		expect(
			(await readdir(dir)).filter((name) => name.endsWith(".tmp")),
		).toEqual([]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("the reporter summary names every step, failure, and recovery details", () => {
	const reporter = new RebuildReporter({
		path: "/tmp/unused-report.json",
	});
	reporter.setCheckout("deadbeef", "main");
	reporter.record("build", "FAILED", 1000, "exit 1");
	reporter.record("update", "OK", 10);
	reporter.setFailure("build failed");

	const lines = reporter.summaryLines(1).join("\n");
	for (const name of REBUILD_STEP_NAMES) {
		expect(lines).toContain(name);
	}
	expect(lines).toContain("checkout: deadbeef (main)");
	expect(lines).toContain("activation: SKIPPED");
	expect(lines).toContain("build: FAILED (exit 1)");
	expect(lines).toContain("failure: build failed");
});

test("writeRebuildReport replaces the report atomically", async () => {
	const dir = await inTempDir("report-atomic-");
	try {
		const path = join(dir, "last-rebuild.json");
		const report = new RebuildReporter({ path }).toReport(0);
		await writeRebuildReport(path, report);
		await writeRebuildReport(path, { ...report, exitCode: 9 });

		const written = JSON.parse(await readFile(path, "utf8")) as RebuildReport;
		expect(written.exitCode).toBe(9);
		expect(
			(await readdir(dir)).filter((name) => name.includes(".tmp")),
		).toEqual([]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("an unwritable report location becomes a warning, not a failure", async () => {
	const dir = await inTempDir("report-blocked-");
	try {
		const blocker = join(dir, "blocked");
		await writeFile(blocker, "not a directory\n", "utf8");
		const reporter = new RebuildReporter({
			path: join(blocker, "last-rebuild.json"),
		});

		const report = await reporter.finish(0);
		expect(report.exitCode).toBe(0);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("installDotfilesCli can throw so a rebuild reports DEGRADED", async () => {
	const dir = await inTempDir("self-install-");
	try {
		await mkdir(join(dir, "cli"));
		await writeFile(join(dir, "cli", "package.json"), "{}\n", "utf8");

		await expect(
			installDotfilesCli({
				binDir: join(dir, "bin"),
				dotfilesDir: dir,
				manageSignals: false,
				throwOnError: true,
				timeoutMs: 10_000,
			}),
		).rejects.toThrow("Failed to compile dotfiles CLI");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
}, 30_000);

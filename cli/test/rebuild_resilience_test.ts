import { expect, test } from "bun:test";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	activateConfiguration,
	activationCommands,
	buildConfiguration,
	DARWIN_SYSTEM_PROFILE,
	isFixedOutputMismatch,
	nhBuildArgs,
	updateDotfilesRepo,
	type BuildExecutionOptions,
	type RebuildContext,
} from "../commands/rebuild.ts";
import { installDotfilesCli } from "../commands/self.ts";
import { runProcess } from "../lib/process.ts";
import {
	REBUILD_STEP_NAMES,
	RebuildReporter,
	rebuildReportPath,
	writeRebuildReport,
	type RebuildReport,
} from "../lib/rebuild_report.ts";

const FAKE_NH = join(import.meta.dir, "fixtures/fake_nh.ts");

async function inTempDir(prefix = "rebuild-resilience-"): Promise<string> {
	return await mkdtemp(join(tmpdir(), prefix));
}

async function readRecord(path: string): Promise<string[]> {
	const content = await readFile(path, "utf8").catch(() => "");
	return content.split("\n").filter((line) => line.length > 0);
}

function buildOptions(
	dir: string,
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
		timeoutMs: 10_000,
	};
}

// ---------------------------------------------------------------------------
// process.ts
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

test("runProcess kills the whole process group on timeout", async () => {
	const dir = await inTempDir("process-group-");
	try {
		const pidFile = join(dir, "child.pid");
		const result = await runProcess(
			[
				"bash",
				"-c",
				`sleep 30 & echo $! > ${pidFile}; wait`,
			],
			{ stderr: "ignore", stdout: "ignore", timeoutMs: 200 },
		);
		expect(result.timedOut).toBe(true);

		const pid = Number.parseInt(await readFile(pidFile, "utf8"), 10);
		expect(Number.isInteger(pid)).toBe(true);

		// Give the signal a moment to land, then assert the grandchild is gone.
		let alive = true;
		for (let attempt = 0; attempt < 50 && alive; attempt++) {
			try {
				process.kill(pid, 0);
				await Bun.sleep(20);
			} catch {
				alive = false;
			}
		}
		expect(alive).toBe(false);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

// ---------------------------------------------------------------------------
// build / activation split
// ---------------------------------------------------------------------------

test("a timed-out build cannot reach activation", async () => {
	const dir = await inTempDir("build-timeout-");
	try {
		const record = join(dir, "nh.log");
		const options = buildOptions(dir, {
			FAKE_NH_BUILD_MODE: "timeout",
			FAKE_NH_RECORD: record,
		});
		options.timeoutMs = 200;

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

test("a successful build passes its exact store path to one activation", async () => {
	const dir = await inTempDir("build-activate-");
	try {
		const record = join(dir, "nh.log");
		const storePath = "/nix/store/cccccccccccccccccccccccccccccccc-darwin-system";
		const options = buildOptions(dir, {
			FAKE_NH_RECORD: record,
			FAKE_NH_STORE_PATH: storePath,
		});

		const build = await buildConfiguration(options);
		expect(build.status).toBe("OK");
		if (build.status !== "OK") throw new Error("unreachable");
		expect(build.outputPath).toBe(storePath);

		const fakeNixEnv = join(dir, "nix-env");
		await writeFile(
			fakeNixEnv,
			`#!/bin/sh\nprintf 'nix-env %s\\n' "$*" >> ${record}\n`,
			"utf8",
		);
		await chmod(fakeNixEnv, 0o755);
		const activateScript = join(dir, "activate");
		await writeFile(
			activateScript,
			`#!/bin/sh\nprintf 'activate\\n' >> ${record}\n`,
			"utf8",
		);
		await chmod(activateScript, 0o755);

		const activation = await activateConfiguration({
			activatePath: activateScript,
			dotfilesDir: dir,
			extraEnv: {},
			nixEnvPath: fakeNixEnv,
			outputPath: build.outputPath,
			platform: "darwin",
			privileged: false,
			rootOnlyNix: false,
		});
		expect(activation.status).toBe("OK");

		const invocations = await readRecord(record);
		const profileSets = invocations.filter((line) =>
			line.startsWith("nix-env ")
		);
		expect(profileSets.length).toBe(1);
		expect(profileSets[0]).toBe(
			`nix-env --profile ${DARWIN_SYSTEM_PROFILE} --set ${storePath}`,
		);
		expect(
			invocations.filter((line) => line === "activate").length,
		).toBe(1);
		// The activation script is derived from the exact built store path.
		expect(activationCommands({
			outputPath: build.outputPath,
			platform: "darwin",
			privileged: true,
		})[1]).toEqual(["sudo", `${storePath}/activate`]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("activation failure is reported once and never retried", async () => {
	const dir = await inTempDir("activation-fail-");
	try {
		const record = join(dir, "nh.log");
		const options = buildOptions(dir, { FAKE_NH_RECORD: record });
		const build = await buildConfiguration(options);
		expect(build.status).toBe("OK");

		const fakeNixEnv = join(dir, "nix-env");
		await writeFile(
			fakeNixEnv,
			`#!/bin/sh\nprintf 'nix-env %s\\n' "$*" >> ${record}\n`,
			"utf8",
		);
		await chmod(fakeNixEnv, 0o755);
		const activateScript = join(dir, "activate");
		await writeFile(
			activateScript,
			`#!/bin/sh\nprintf 'activate\\n' >> ${record}\nexit 1\n`,
			"utf8",
		);
		await chmod(activateScript, 0o755);

		const activation = await activateConfiguration({
			activatePath: activateScript,
			dotfilesDir: dir,
			extraEnv: {},
			nixEnvPath: fakeNixEnv,
			outputPath: "/nix/store/fake-darwin-system",
			platform: "darwin",
			privileged: false,
			rootOnlyNix: false,
		});
		expect(activation.status).toBe("FAILED");

		const invocations = await readRecord(record);
		expect(
			invocations.filter((line) => line === "activate").length,
		).toBe(1);
		expect(invocations.filter((line) => line.startsWith("nix-env ")).length)
			.toBe(1);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a check-phase build failure retries once with checks disabled", async () => {
	const dir = await inTempDir("build-retry-");
	try {
		const record = join(dir, "nh.log");
		const counter = join(dir, "counter");
		const options = buildOptions(dir, {
			FAKE_NH_BUILD_MODE: "check-fail-once",
			FAKE_NH_COUNTER: counter,
			FAKE_NH_RECORD: record,
		});

		const build = await buildConfiguration(options);
		expect(build.status).toBe("OK");

		const builds = (await readRecord(record)).filter((line) =>
			line.includes("darwin build")
		);
		expect(builds.length).toBe(2);
		expect(builds[0]).toContain("env=");
		expect(builds[0]?.endsWith("env=")).toBe(true);
		expect(builds[1]).toContain("env=fakepkg");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a fixed-output hash mismatch is never retried", async () => {
	const dir = await inTempDir("build-fod-");
	try {
		const record = join(dir, "nh.log");
		const options = buildOptions(dir, {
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
		const record = join(dir, "nh.log");
		const options = buildOptions(dir, {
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
		const record = join(dir, "nh.log");
		const options = buildOptions(dir, {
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

test("isFixedOutputMismatch recognises FOD markers only", () => {
	expect(
		isFixedOutputMismatch(
			"error: hash mismatch in fixed-output derivation '/nix/store/x.drv'",
		),
	).toBe(true);
	expect(isFixedOutputMismatch("error: test result: FAILED")).toBe(false);
});

test("build argv uses a rooted out-link and activation uses that path", () => {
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
		activationCommands({
			outputPath: "/nix/store/abc-system",
			platform: "darwin",
			privileged: true,
		}),
	).toEqual([
		[
			"sudo",
			"nix-env",
			"--profile",
			DARWIN_SYSTEM_PROFILE,
			"--set",
			"/nix/store/abc-system",
		],
		["sudo", "/nix/store/abc-system/activate"],
	]);

	expect(
		activationCommands({
			outputPath: "/nix/store/abc-home",
			platform: "linux",
			privileged: true,
		}),
	).toEqual([["sudo", "/nix/store/abc-home/activate"]]);

	expect(
		activationCommands({
			outputPath: "/nix/store/abc-home",
			platform: "linux",
			privileged: false,
		}),
	).toEqual([["/nix/store/abc-home/activate"]]);
});

// ---------------------------------------------------------------------------
// safe --latest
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
// reporting
// ---------------------------------------------------------------------------

test("rebuildReportPath lives beside the rebuild log", () => {
	expect(rebuildReportPath("/home/tester")).toBe(
		"/home/tester/.local/state/dotfiles/last-rebuild.json",
	);
});

test("the reporter fills unreached steps and records checkout separately", async () => {
	const dir = await inTempDir("report-");
	try {
		const path = join(dir, "last-rebuild.json");
		const reporter = new RebuildReporter({ path });
		reporter.setCheckout("abc123", null);
		reporter.setOutputPath("/home/tester/.local/state/dotfiles/last-build");
		reporter.record("update", "SKIPPED", 12, "working tree has local changes");
		reporter.record("build", "OK", 1200, "built /nix/store/x-system");
		reporter.setActivation({
			generation: "/nix/store/x-system",
			path: "/nix/store/x-system",
			status: "OK",
		});

		const report = await reporter.finish(0);
		expect(report.rev).toBe("abc123");
		expect(report.ref).toBeNull();
		expect(report.exitCode).toBe(0);
		expect(report.steps.map((step) => step.name)).toEqual([
			...REBUILD_STEP_NAMES,
		]);
		expect(report.steps.find((step) => step.name === "check")?.status).toBe(
			"SKIPPED",
		);
		expect(report.activation.status).toBe("OK");

		const written = JSON.parse(await readFile(path, "utf8")) as RebuildReport;
		expect(written).toEqual(report);
		expect(written.activation.path).toBe("/nix/store/x-system");
		expect(
			(await readdir(dir)).filter((name) => name.endsWith(".tmp")),
		).toEqual([]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("the reporter summary names every step and both outcomes", () => {
	const reporter = new RebuildReporter({
		path: "/tmp/unused-report.json",
	});
	reporter.setCheckout("deadbeef", "main");
	reporter.record("build", "FAILED", 1000, "exit 1");
	reporter.record("update", "OK", 10);

	const lines = reporter.summaryLines(1).join("\n");
	for (const name of REBUILD_STEP_NAMES) {
		expect(lines).toContain(name);
	}
	expect(lines).toContain("checkout: deadbeef (main)");
	expect(lines).toContain("activation: SKIPPED");
	expect(lines).toContain("build: FAILED (exit 1)");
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
				throwOnError: true,
				timeoutMs: 10_000,
			}),
		).rejects.toThrow("Failed to compile dotfiles CLI");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
}, 30_000);

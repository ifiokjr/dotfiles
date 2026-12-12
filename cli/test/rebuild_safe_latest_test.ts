import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	planMachineConfig,
	updateDotfilesRepo,
} from "../commands/rebuild.ts";

const CLI_ENTRY = join(import.meta.dir, "../cli.ts");

async function inTempDir(prefix = "rebuild-safe-latest-"): Promise<string> {
	return await mkdtemp(join(tmpdir(), prefix));
}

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

/** Bare origin plus two clones: `work` is the checkout under test. */
async function createRepo(): Promise<RepoFixture> {
	const root = await inTempDir();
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

function repoContext(dir: string) {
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

// ---------------------------------------------------------------------------
// Dry-run planning is read-only
// ---------------------------------------------------------------------------

test("planMachineConfig renders in-memory defaults without creating machine.nix", async () => {
	const dir = await inTempDir();
	try {
		const machinePath = join(dir, "machine.nix");
		const planned = await planMachineConfig(machinePath, {
			addPreset: "work",
			lite: true,
		});

		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		expect(planned.wouldGenerate).toBe(true);
		expect(planned.config.lite).toBe(true);
		expect(planned.config.presets).toContain("work");
		expect(planned.plannedChanges.join("\n")).toContain("would generate");
		expect(existsSync(machinePath)).toBe(false);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("planMachineConfig applies flags in memory and leaves the file unchanged", async () => {
	const dir = await inTempDir();
	try {
		const machinePath = join(dir, "machine.nix");
		const original = `{
  username = "tester";
  system = "aarch64-darwin";
  lite = false;
}
`;
		await writeFile(machinePath, original, "utf8");

		const planned = await planMachineConfig(machinePath, {
			desktop: true,
			lite: true,
			removePreset: "old",
		});

		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		expect(planned.wouldGenerate).toBe(false);
		expect(planned.config.lite).toBe(true);
		expect(planned.config.isDesktop).toBe(true);
		expect(planned.plannedChanges).toContain(
			`would set lite = true in ${machinePath}`,
		);
		expect(await readFile(machinePath, "utf8")).toBe(original);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("planMachineConfig reports no changes when no flags are given", async () => {
	const dir = await inTempDir();
	try {
		const machinePath = join(dir, "machine.nix");
		await writeFile(
			machinePath,
			`{
  username = "tester";
  system = "aarch64-darwin";
}
`,
			"utf8",
		);

		const planned = await planMachineConfig(machinePath, {});
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		expect(planned.plannedChanges).toEqual([]);
		expect(planned.config.username).toBe("tester");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("every --dry-run combination performs zero git and filesystem writes", async () => {
	const repo = await createRepo();
	const isolatedHome = await inTempDir("dry-run-home-");
	try {
		// Minimal dotfiles structure without a machine.nix, plus a newer
		// commit on origin/main that only an update could pull in.
		const nixDir = join(repo.work, "Configs", "nix", ".config", "nix");
		await Bun.write(join(nixDir, "flake.nix"), "{ }\n");
		await writeFile(join(repo.work, "setup"), "#!/bin/sh\n", "utf8");
		await git(repo.work, ["add", "."]);
		await git(repo.work, ["commit", "-m", "add flake"]);
		await git(repo.work, ["push", "origin", "main"]);

		await git(repo.other, ["pull", "--ff-only"]);
		await pushRemoteChange(repo, "remote-newer\n");

		// Dirty tracked file plus an untracked file that must survive.
		await writeFile(join(repo.work, "README.md"), "local-dirty\n", "utf8");
		await writeFile(join(repo.work, "untracked.txt"), "keep-me\n", "utf8");

		const headBefore = await git(repo.work, ["rev-parse", "HEAD"]);
		const originBefore = await git(repo.work, ["rev-parse", "origin/main"]);
		const statusBefore = await git(repo.work, [
			"status",
			"--porcelain",
			"--untracked-files=all",
		]);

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

			expect({ args, code, stderr }).toEqual({
				args,
				code: 0,
				stderr: "",
			});
			expect(stdout).toContain("Rebuild plan");
			expect(stdout).toContain("would generate");
			if (args.includes("--lite")) {
				expect(stdout).toContain("lite = true");
			}
			if (args.includes("--force")) {
				expect(stdout).toContain(
					"--latest --force hard-resets dotfiles",
				);
			}

			// No fetch, no merge, no checkout mutation.
			expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(headBefore);
			expect(await git(repo.work, ["rev-parse", "origin/main"])).toBe(
				originBefore,
			);
			expect(await git(repo.work, ["status", "--porcelain", "--untracked-files=all"]))
				.toBe(statusBefore);
			expect(await readFile(join(repo.work, "README.md"), "utf8")).toBe(
				"local-dirty\n",
			);
			expect(await readFile(join(repo.work, "untracked.txt"), "utf8"))
				.toBe("keep-me\n");

			// No machine.nix, rebuild log, or report anywhere.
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
// Safe --latest
// ---------------------------------------------------------------------------

test("--latest fast-forwards a clean main that is behind origin", async () => {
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
		expect(await readFile(join(repo.work, "ahead.txt"), "utf8")).toBe(
			"ahead\n",
		);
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
		expect(await readFile(join(repo.work, "local.txt"), "utf8")).toBe(
			"local\n",
		);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--latest skips another branch without switching", async () => {
	const repo = await createRepo();
	try {
		await pushRemoteChange(repo, "remote\n");
		await git(repo.work, ["checkout", "-b", "feature-wip"]);
		const head = await git(repo.work, ["rev-parse", "HEAD"]);

		const outcome = await updateDotfilesRepo(repoContext(repo.work), {
			latest: true,
		});

		expect(outcome.status).toBe("SKIPPED");
		expect(outcome.detail).toContain("feature-wip");
		expect(await git(repo.work, ["branch", "--show-current"])).toBe(
			"feature-wip",
		);
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(head);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--latest treats a failed git status as unsafe", async () => {
	const repo = await createRepo();
	try {
		await pushRemoteChange(repo, "remote\n");
		const head = await git(repo.work, ["rev-parse", "HEAD"]);

		// Wrapper that fails `status` while delegating every other subcommand
		// to the real git binary.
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

		expect(outcome.status).toBe("SKIPPED");
		expect(outcome.detail).toContain("git status failed");
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(head);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--latest never overwrites a local gitignored file during fast-forward", async () => {
	const repo = await createRepo();
	try {
		// Both clones track a .gitignore for local.secret.
		await writeFile(join(repo.other, ".gitignore"), "local.secret\n", "utf8");
		await git(repo.other, ["add", ".gitignore"]);
		await git(repo.other, ["commit", "-m", "ignore local.secret"]);
		await git(repo.other, ["push", "origin", "main"]);
		await git(repo.work, ["pull", "--ff-only"]);

		const localSecret = join(repo.work, "local.secret");
		await writeFile(localSecret, "keep-local-ignored\n", "utf8");
		const headBefore = await git(repo.work, ["rev-parse", "HEAD"]);

		// Upstream starts tracking local.secret in a later commit.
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

		expect(outcome.status).toBe("SKIPPED");
		expect(outcome.detail).toContain("merge --ff-only");
		expect(await readFile(localSecret, "utf8")).toBe("keep-local-ignored\n");
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(headBefore);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
	}
});

test("--force still resets and cleans when --latest is set", async () => {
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

test("--force without --latest is rejected before touching the checkout", async () => {
	const repo = await createRepo();
	const isolatedHome = await inTempDir("force-guard-home-");
	try {
		const headBefore = await git(repo.work, ["rev-parse", "HEAD"]);
		await writeFile(join(repo.work, "README.md"), "local edit\n", "utf8");

		const proc = Bun.spawn(
			[process.execPath, CLI_ENTRY, "rebuild", "--force"],
			{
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
			},
		);
		const [code, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stderr).text(),
		]);

		expect(code).toBe(1);
		expect(stderr).toContain("--force requires --latest");
		expect(await git(repo.work, ["rev-parse", "HEAD"])).toBe(headBefore);
		expect(await readFile(join(repo.work, "README.md"), "utf8")).toBe(
			"local edit\n",
		);
	} finally {
		await rm(repo.root, { force: true, recursive: true });
		await rm(isolatedHome, { force: true, recursive: true });
	}
});

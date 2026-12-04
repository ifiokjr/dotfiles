import { expect, test } from "bun:test";
import { readdirSync, utimesSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findStaleWorktrees, removeWorktree } from "../commands/worktrees.ts";
import { runCommand } from "../lib/config.ts";
import { discoverWorktrees, pathExists } from "../lib/devscan.ts";

/** Deterministic old timestamp: pinned to the second, 40 days before today. */
const OLD_MS = Math.floor((Date.now() - 40 * 24 * 60 * 60 * 1000) / 1000) *
	1000;
const old = new Date(OLD_MS);

async function git(
	cwd: string,
	args: string[],
	env?: Record<string, string>,
): Promise<string> {
	const { success, stdout, code } = await runCommand(["git", ...args], {
		cwd,
		env,
		stdout: "piped",
		stderr: "null",
	});
	if (!success) {
		throw new Error(`git ${args.join(" ")} failed with code ${code}`);
	}
	return stdout ?? "";
}

async function initRepo(dir: string, when: Date): Promise<void> {
	await mkdir(dir, { recursive: true });
	await git(dir, ["init", "--initial-branch=main"]);
	await commit(dir, "init", when);
}

async function commit(cwd: string, message: string, when: Date): Promise<void> {
	await git(cwd, [
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"--allow-empty",
		"-m",
		message,
	], {
		GIT_AUTHOR_DATE: when.toISOString(),
		GIT_COMMITTER_DATE: when.toISOString(),
	});
}

/** Create a worktree of `repo` whose last commit is dated `when`. */
async function addWorktree(
	repo: string,
	path: string,
	branch: string,
	when: Date,
): Promise<void> {
	await git(repo, ["worktree", "add", "-b", branch, path]);
	await commit(path, "worktree work", when);
}

/** Simulate a checkout that has sat untouched since `old`. */
function ageDirAndContents(path: string): void {
	utimesSync(path, old, old);
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const child = `${path}/${entry.name}`;
		utimesSync(child, old, old);
		if (entry.isDirectory()) ageDirAndContents(child);
	}
}

test("findStaleWorktrees partitions by commits, file changes, cwd, and liveness", async () => {
	// git reports canonical paths, so the temp root must match — on macOS
	// /var/folders is a symlink to /private/var/folders.
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "worktrees-plan-")),
	);
	try {
		const repo = `${root}/repo`;
		await initRepo(repo, old);
		await addWorktree(repo, `${root}/wt-old`, "feat/old", old);
		ageDirAndContents(`${root}/wt-old`);
		await addWorktree(repo, `${root}/wt-new`, "feat/new", new Date());
		// Checked out just now from a branch whose tip is old: the checkout
		// rewrites file mtimes, so it must read as touched, not stale.
		await addWorktree(repo, `${root}/wt-fresh-checkout`, "feat/fresh", old);
		// Untouched for months, but it holds a fresh uncommitted edit.
		await addWorktree(repo, `${root}/wt-edited`, "feat/edited", old);
		ageDirAndContents(`${root}/wt-edited`);
		await writeFile(`${root}/wt-edited/scratch.dart`, "// wip", "utf8");

		const discovered = await discoverWorktrees([root]);

		const fromOutside = await findStaleWorktrees(discovered, root, 30);
		expect(fromOutside.stale.map((wt) => wt.path)).toEqual([`${root}/wt-old`]);
		expect(fromOutside.stale[0].branch).toBe("feat/old");
		expect(fromOutside.stale[0].locked).toBe(false);
		expect(fromOutside.active).toBe(3);
		expect(fromOutside.prunable).toEqual([]);

		// Standing inside the stale worktree must protect it.
		const fromInside = await findStaleWorktrees(
			discovered,
			`${root}/wt-old`,
			30,
		);
		expect(fromInside.stale).toEqual([]);
		expect(fromInside.active).toBe(3);

		// A worktree whose directory already vanished is prunable metadata,
		// not a removal candidate.
		await rm(`${root}/wt-old`, { recursive: true, force: true });
		const afterRm = await findStaleWorktrees(discovered, root, 30);
		expect(afterRm.stale).toEqual([]);
		expect(afterRm.prunable).toEqual([repo]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("removeWorktree removes clean trees and forces dirty ones on demand", async () => {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "worktrees-rm-")),
	);
	try {
		const repo = `${root}/repo`;
		await initRepo(repo, old);
		await addWorktree(repo, `${root}/wt-clean`, "feat/clean", old);
		ageDirAndContents(`${root}/wt-clean`);
		await addWorktree(repo, `${root}/wt-dirty`, "feat/dirty", old);
		await writeFile(`${root}/wt-dirty/scratch.txt`, "wip", "utf8");
		// The scratch file ages with the checkout, so the tree is stale yet
		// still dirty — exactly the --force gate's input.
		ageDirAndContents(`${root}/wt-dirty`);

		const clean = (await findStaleWorktrees(
			await discoverWorktrees([root]),
			root,
			30,
		)).stale.find((wt) => wt.path === `${root}/wt-clean`)!;
		expect(await removeWorktree(clean, false)).toBe(true);
		expect(await pathExists(`${root}/wt-clean`)).toBe(false);

		// Git refuses to remove a dirty worktree without --force.
		const dirty = (await findStaleWorktrees(
			await discoverWorktrees([root]),
			root,
			30,
		)).stale.find((wt) => wt.path === `${root}/wt-dirty`)!;
		expect(await removeWorktree(dirty, false)).toBe(false);
		expect(await pathExists(`${root}/wt-dirty`)).toBe(true);
		expect(await removeWorktree(dirty, true)).toBe(true);
		expect(await pathExists(`${root}/wt-dirty`)).toBe(false);

		const list = await git(repo, ["worktree", "list", "--porcelain"]);
		expect(list.includes("wt-clean")).toBe(false);
		expect(list.includes("wt-dirty")).toBe(false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("locked worktrees are flagged so deletion can be skipped", async () => {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "worktrees-lock-")),
	);
	try {
		const repo = `${root}/repo`;
		await initRepo(repo, old);
		await addWorktree(repo, `${root}/wt-locked`, "feat/locked", old);
		ageDirAndContents(`${root}/wt-locked`);
		await git(repo, ["worktree", "lock", `${root}/wt-locked`]);

		const stale = (await findStaleWorktrees(
			await discoverWorktrees([root]),
			root,
			30,
		)).stale;
		expect(stale.map((wt) => wt.path)).toEqual([`${root}/wt-locked`]);
		expect(stale[0].locked).toBe(true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

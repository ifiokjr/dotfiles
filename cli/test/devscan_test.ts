import { expect, test } from "bun:test";
import { readdirSync, utimesSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { runCommand } from "../lib/config.ts";
import {
	ARTIFACT_DIR_NAMES,
	discoverWorktrees,
	duBytes,
	existingProjectRoots,
	isArtifactDirName,
	isDirtyWorktree,
	isGitIgnored,
	lastCommitMs,
	newestSourceMtime,
	parseWorktreeList,
	planStaleArtifacts,
	projectRoots,
	scanArtifactTree,
} from "../lib/devscan.ts";
import { isNotFoundError } from "../lib/fs.ts";

/** Deterministic old timestamp: pinned to the second, 40 days before today. */
const OLD_MS = Math.floor((Date.now() - 40 * 24 * 60 * 60 * 1000) / 1000) *
	1000;
const old = new Date(OLD_MS);
const CUTOFF_MS = Date.now() - 30 * 24 * 60 * 60 * 1000;

/** Run git in `cwd`, failing the test loudly instead of corrupting fixtures. */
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

/** git init + an initial commit; `when` pins the commit's author/committer date. */
async function initRepo(dir: string, when?: Date): Promise<void> {
	await mkdir(dir, { recursive: true });
	await git(dir, ["init", "--initial-branch=main"]);
	const env = when
		? {
			GIT_AUTHOR_DATE: when.toISOString(),
			GIT_COMMITTER_DATE: when.toISOString(),
		}
		: undefined;
	await git(dir, [
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"--allow-empty",
		"-m",
		"init",
	], env);
}

function ageDirAndContents(path: string): void {
	utimesSync(path, old, old);
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const child = `${path}/${entry.name}`;
		try {
			utimesSync(child, old, old);
		} catch (error) {
			// Git runs background maintenance (gc/maintenance) after repo
			// init and can delete lock files between the readDir and the
			// utime; a vanished helper path is not a test failure.
			if (!isNotFoundError(error)) throw error;
		}
		if (entry.isDirectory()) ageDirAndContents(child);
	}
}

test("projectRoots lists per-platform defaults", () => {
	const home = "/Users/me";
	expect(projectRoots({ HOME: home }, "darwin")).toEqual([
		join(home, "Developer"),
		join(home, "code"),
	]);
	expect(projectRoots({ HOME: home }, "linux")).toEqual([
		join(home, "code"),
		join(home, "Developer"),
		join(home, "Projects"),
		join(home, "src"),
	]);
	expect(projectRoots({ HOME: home }, "win32")).toEqual([
		join(home, "code"),
		join(home, "Developer"),
		join(home, "source/repos"),
	]);
	// Windows falls back to USERPROFILE when HOME is unset.
	const profile = "C:\\Users\\me";
	expect(projectRoots({ USERPROFILE: profile }, "win32")).toEqual([
		join(profile, "code"),
		join(profile, "Developer"),
		join(profile, "source/repos"),
	]);
});

test("projectRoots honors DOTFILES_PROJECT_ROOTS with trimming and dedupe", () => {
	const override = [
		" /work/alpha ",
		"/work/beta",
		"",
		"/work/alpha/",
		"   ",
	].join(delimiter);
	expect(
		projectRoots({
			HOME: "/Users/me",
			DOTFILES_PROJECT_ROOTS: override,
		}, "linux"),
	).toEqual(["/work/alpha", "/work/beta"]);
	// An override made only of separators falls back to the defaults.
	expect(
		projectRoots({
			HOME: "/Users/me",
			DOTFILES_PROJECT_ROOTS: `${delimiter}${delimiter}`,
		}, "darwin"),
	).toEqual([join("/Users/me", "Developer"), join("/Users/me", "code")]);
});

test("existingProjectRoots keeps only directories that exist", async () => {
	const root = await mkdtemp(join(tmpdir(), "devscan-roots-"));
	try {
		const present = `${root}/present`;
		const missing = `${root}/missing`;
		await mkdir(present, { recursive: true });
		await writeFile(`${root}/file`, "x", "utf8");
		const env = {
			HOME: root,
			DOTFILES_PROJECT_ROOTS: [present, missing, `${root}/file`].join(
				delimiter,
			),
		};
		expect(await existingProjectRoots(env, "linux")).toEqual([present]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("artifact names cover the common toolchains but not shipped output", () => {
	for (
		const name of [
			"node_modules",
			"build",
			"Pods",
			".dart_tool",
			".gradle",
			".expo",
			".next",
			".nuxt",
			".turbo",
			".cache",
			"coverage",
			".venv",
			"__pycache__",
			"playwright-report",
			"test-results",
		]
	) {
		expect(isArtifactDirName(name)).toBe(true);
	}
	// `dist` is shipped output, `target` belongs to cargo-clean-all, `vendor`
	// may be committed source, and `src` is source.
	expect(isArtifactDirName("dist")).toBe(false);
	expect(isArtifactDirName("target")).toBe(false);
	expect(isArtifactDirName("vendor")).toBe(false);
	expect(isArtifactDirName("src")).toBe(false);
	expect(ARTIFACT_DIR_NAMES.includes("node_modules")).toBe(true);
});

test("duBytes falls back to a recursive lstat walk on Windows", async () => {
	const root = await mkdtemp(join(tmpdir(), "devscan-du-"));
	const outside = await mkdtemp(join(tmpdir(), "devscan-du-outside-"));
	try {
		await mkdir(`${root}/nested`, { recursive: true });
		await writeFile(`${root}/a.bin`, "12345", "utf8");
		await writeFile(`${root}/nested/b.bin`, "1234567890", "utf8");
		// Symlinks are never followed or counted, even when they point at data.
		await writeFile(`${outside}/big.bin`, "x".repeat(10_000), "utf8");
		await symlink(`${outside}/big.bin`, `${root}/link.bin`);
		await symlink(outside, `${root}/linked-dir`);

		expect(await duBytes(root, "win32")).toBe(15);
		expect(await duBytes(`${root}/a.bin`, "win32")).toBe(5);
		expect(await duBytes(`${root}/missing`, "win32")).toBeNull();
		// A symlinked root is not measured through the link.
		expect(await duBytes(`${root}/linked-dir`, "win32")).toBeNull();
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	}
});

test("duBytes falls back when du is not installed", async () => {
	const root = await mkdtemp(join(tmpdir(), "devscan-du-path-"));
	const emptyBin = `${root}/bin`;
	const originalPath = process.env.PATH;
	try {
		await mkdir(emptyBin, { recursive: true });
		await writeFile(`${root}/payload.bin`, "1234567", "utf8");
		// With no du on PATH, the recursive walk must measure the tree.
		process.env.PATH = emptyBin;
		expect(await duBytes(root, "linux")).toBe(7);
	} finally {
		process.env.PATH = originalPath;
		await rm(root, { recursive: true, force: true });
	}
});

test("scanArtifactTree collects artifacts without descending into them", async () => {
	const root = await mkdtemp(join(tmpdir(), "devscan-tree-"));
	try {
		await mkdir(`${root}/projA/node_modules/dep/node_modules`, {
			recursive: true,
		});
		await mkdir(`${root}/projA/build`, { recursive: true });
		await mkdir(`${root}/projA/src`, { recursive: true });
		await mkdir(`${root}/projA/.git/objects`, { recursive: true });
		await mkdir(`${root}/projB/packages/app/node_modules/x`, {
			recursive: true,
		});
		await mkdir(`${root}/projB/packages/app/build`, { recursive: true });
		await mkdir(`${root}/projC/dist`, { recursive: true });

		const { hits } = await scanArtifactTree(root);
		const paths = hits.map((hit) => hit.path).toSorted();
		expect(paths).toEqual([
			`${root}/projA/build`,
			`${root}/projA/node_modules`,
			`${root}/projB/packages/app/build`,
			`${root}/projB/packages/app/node_modules`,
		]);
		for (const hit of hits) {
			expect(hit.parent).toBe(hit.path.slice(0, hit.path.lastIndexOf("/")));
			expect(hit.name).toBe(hit.path.split("/").pop() ?? "");
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("scanArtifactTree activity ignores artifact mtimes but honors source edits", async () => {
	const root = await mkdtemp(join(tmpdir(), "devscan-age-"));
	try {
		// Dormant project: only a fresh install touched it — the install must
		// not count as activity, so the project still reads as dormant.
		await mkdir(`${root}/dormant/node_modules/dep`, { recursive: true });
		await mkdir(`${root}/dormant/src`, { recursive: true });
		await writeFile(`${root}/dormant/src/main.dart`, "void main() {}", "utf8");
		ageDirAndContents(`${root}/dormant/src`);
		// Active project: a fresh source edit is the signal to keep artifacts.
		await mkdir(`${root}/active/node_modules`, { recursive: true });
		await mkdir(`${root}/active/src`, { recursive: true });
		await writeFile(`${root}/active/src/main.dart`, "void main() {}", "utf8");

		const scan = await scanArtifactTree(root);
		const dormant = scan.activity.get(`${root}/dormant`);
		const active = scan.activity.get(`${root}/active`);
		expect(dormant !== undefined && dormant < CUTOFF_MS).toBe(true);
		expect(active !== undefined && active >= CUTOFF_MS).toBe(true);
		// The same signal standalone: fresh checkouts and uncommitted edits
		// read as touched even when artifacts (and commits) are old.
		const dormantTouched = await newestSourceMtime(`${root}/dormant`);
		expect(dormantTouched !== null && dormantTouched < CUTOFF_MS).toBe(true);
		expect(scan.rootNewest !== null && scan.rootNewest >= CUTOFF_MS).toBe(true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("isGitIgnored reads git's own exclude rules", async () => {
	const root = await mkdtemp(join(tmpdir(), "devscan-ignore-"));
	try {
		const repo = `${root}/repo`;
		await initRepo(repo);
		await writeFile(`${repo}/.gitignore`, "node_modules/\n", "utf8");
		await mkdir(`${repo}/node_modules`, { recursive: true });
		await mkdir(`${repo}/tracked`, { recursive: true });
		await writeFile(`${repo}/tracked/keep.txt`, "x", "utf8");
		await git(repo, ["add", ".gitignore", "tracked"]);
		await git(repo, [
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-m",
			"ignore rules",
		]);

		expect(await isGitIgnored(repo, "node_modules")).toBe(true);
		expect(await isGitIgnored(repo, "tracked")).toBe(false);
		// Outside any repo there is nothing to delete.
		expect(await isGitIgnored(root, "node_modules")).toBe(false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("planStaleArtifacts keeps active projects, ignores committed dirs", async () => {
	const root = await mkdtemp(join(tmpdir(), "devscan-plan-"));
	try {
		const dormant = `${root}/dormant`;
		await initRepo(dormant);
		await writeFile(`${dormant}/.gitignore`, "node_modules/\n", "utf8");
		await mkdir(`${dormant}/node_modules`, { recursive: true });
		await mkdir(`${dormant}/src`, { recursive: true });
		await writeFile(`${dormant}/src/main.dart`, "void main() {}", "utf8");
		ageDirAndContents(dormant);

		const active = `${root}/active`;
		await initRepo(active);
		await writeFile(`${active}/.gitignore`, "node_modules/\n", "utf8");
		await mkdir(`${active}/node_modules`, { recursive: true });

		const committed = `${root}/committed`;
		await initRepo(committed);
		await writeFile(`${committed}/.gitignore`, "node_modules/\n", "utf8");
		await mkdir(`${committed}/build`, { recursive: true });
		await writeFile(`${committed}/build/steps.js`, "export {};", "utf8");
		await mkdir(`${committed}/src`, { recursive: true });
		await writeFile(`${committed}/src/main.js`, "", "utf8");
		await git(committed, ["add", "build"]);
		await git(committed, [
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-m",
			"committed build dir",
		]);
		ageDirAndContents(committed);

		const plain = `${root}/plain`;
		await mkdir(`${plain}/node_modules`, { recursive: true });
		await mkdir(`${plain}/src`, { recursive: true });
		ageDirAndContents(plain);

		const plan = await planStaleArtifacts(root, CUTOFF_MS);
		expect(plan.stale.map((hit) => hit.path)).toEqual([
			`${dormant}/node_modules`,
		]);
		expect(plan.keptActive).toBe(1);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("parseWorktreeList reads porcelain fields", () => {
	const porcelain = [
		"worktree /dev/repo",
		"HEAD 1111111111111111111111111111111111111111",
		"branch refs/heads/main",
		"",
		"worktree /dev/repo-wt",
		"HEAD 2222222222222222222222222222222222222222",
		"detached",
		"",
		"worktree /dev/repo-locked",
		"HEAD 3333333333333333333333333333333333333333",
		"branch refs/heads/feat/x",
		"locked user asked to keep",
		"",
		"worktree /dev/bare.git",
		"HEAD 4444444444444444444444444444444444444444",
		"bare",
		"",
	].join("\n");

	const parsed = parseWorktreeList(porcelain);
	expect(parsed.length).toBe(4);
	expect(parsed[0]).toEqual({
		path: "/dev/repo",
		main: "/dev/repo",
		branch: "main",
		bare: false,
		locked: false,
	});
	expect(parsed[1].branch).toBeNull();
	expect(parsed[1].main).toBe("/dev/repo");
	expect(parsed[2].branch).toBe("feat/x");
	expect(parsed[2].locked).toBe(true);
	expect(parsed[3].bare).toBe(true);
	expect(parseWorktreeList("not porcelain\n").length).toBe(0);
});

test("discoverWorktrees finds and dedupes worktrees under a root", async () => {
	// git reports canonical paths, so the temp root must match — on macOS
	// /var/folders is a symlink to /private/var/folders.
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "devscan-wt-")),
	);
	try {
		const repo = `${root}/repo`;
		await initRepo(repo, old);
		await git(repo, ["worktree", "add", "-b", "feat/old", `${root}/wt-old`]);
		await git(`${root}/wt-old`, [
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"--allow-empty",
			"-m",
			"old work",
		], {
			GIT_AUTHOR_DATE: new Date(OLD_MS).toISOString(),
			GIT_COMMITTER_DATE: new Date(OLD_MS).toISOString(),
		});

		// The main checkout and the linked worktree both appear as checkouts;
		// both report the same worktree set, which must dedupe to two entries.
		const discovered = await discoverWorktrees([root]);
		expect(discovered.map((wt) => wt.path).toSorted()).toEqual([
			`${root}/repo`,
			`${root}/wt-old`,
		]);
		expect(discovered.every((wt) => wt.main === `${root}/repo`)).toBe(true);
		expect(discovered.find((wt) => wt.path === `${root}/repo`)?.branch).toBe(
			"main",
		);
		expect(discovered.find((wt) => wt.path === `${root}/wt-old`)?.branch).toBe(
			"feat/old",
		);

		expect(await lastCommitMs(`${root}/wt-old`)).toBe(OLD_MS);
		expect(await isDirtyWorktree(`${root}/wt-old`)).toBe(false);
		await writeFile(`${root}/wt-old/scratch.txt`, "wip", "utf8");
		expect(await isDirtyWorktree(`${root}/wt-old`)).toBe(true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("discoverWorktrees aggregates multiple roots and duplicates", async () => {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "devscan-wt-roots-")),
	);
	try {
		const alpha = `${root}/alpha`;
		const beta = `${root}/beta`;
		const repo = `${alpha}/repo`;
		await initRepo(repo, old);
		await git(repo, ["worktree", "add", "-b", "feat/beta", `${beta}/wt`]);

		const discovered = await discoverWorktrees([alpha, beta, alpha]);
		expect(discovered.map((wt) => wt.path).toSorted()).toEqual([
			`${alpha}/repo`,
			`${beta}/wt`,
		]);
		expect(discovered.every((wt) => wt.main === repo)).toBe(true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("duBytes measures files and dirs without following symlinks", async () => {
	const root = await mkdtemp(join(tmpdir(), "devscan-du-"));
	try {
		await writeFile(`${root}/a`, "12345", "utf8");
		await mkdir(`${root}/nested`);
		await writeFile(`${root}/nested/b`, "1234567", "utf8");
		await symlink(root, `${root}/link`);

		// win32 forces the recursive lstat walk regardless of the host.
		expect(await duBytes(`${root}/a`, "win32")).toBe(5);
		expect(await duBytes(root, "win32")).toBe(12);
		// A symlink is never measured through to its target.
		expect(await duBytes(`${root}/link`, "win32")).toBeNull();
		expect(await duBytes(`${root}/missing`, "win32")).toBeNull();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

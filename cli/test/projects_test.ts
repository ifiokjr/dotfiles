import { expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { runCommand } from "../lib/config.ts";
import { pathExists } from "../lib/devscan.ts";
import { buildSshProjectsCommand } from "../lib/fleet.ts";
import {
	captureManifest,
	type CloneProject,
	entryPath,
	githubCloneUrl,
	normalizeGitOrigin,
	parseGitOrigin,
	planProjects,
	projectRoot,
	readOrigin,
	syncProjects,
} from "../lib/projects.ts";

const ORIGIN_FORMS = [
	"git@github.com:ifiokjr/dotfiles.git",
	"git@github.com:ifiokjr/dotfiles",
	"https://github.com/ifiokjr/dotfiles",
	"https://github.com/ifiokjr/dotfiles.git",
	"https://github.com/ifiokjr/dotfiles/",
	"ssh://git@github.com/ifiokjr/dotfiles.git",
];

/** No project root exists; every platform falls back to its first candidate. */
const never = () => false;

/** Git reports canonical paths, so temp roots must be resolved first. */
async function tempRoot(prefix: string): Promise<string> {
	return await realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function git(cwd: string, args: string[]): Promise<string> {
	const { success, stdout, code } = await runCommand(["git", ...args], {
		cwd,
		stdout: "piped",
		stderr: "null",
	});
	if (!success) {
		throw new Error(`git ${args.join(" ")} failed with code ${code}`);
	}
	return stdout ?? "";
}

async function initRepo(path: string, origin?: string): Promise<void> {
	await mkdir(path, { recursive: true });
	await git(path, ["init", "--initial-branch=main"]);
	if (origin) await git(path, ["remote", "add", "origin", origin]);
}

test("projectRoot follows the platform and DOTFILES_PROJECT_ROOTS", () => {
	const home = "/home/tester";

	expect(
		projectRoot({ env: { HOME: home }, platform: "darwin", exists: never }),
	)
		.toBe(join(home, "Developer"));
	expect(projectRoot({ env: { HOME: home }, platform: "linux", exists: never }))
		.toBe(join(home, "code"));
	expect(projectRoot({ env: { HOME: home }, platform: "win32", exists: never }))
		.toBe(join(home, "code"));
	expect(
		projectRoot({
			env: { USERPROFILE: home },
			platform: "win32",
			exists: never,
		}),
	).toBe(join(home, "code"));

	const override = ["/roots/first/", "/roots/second"].join(delimiter);
	expect(
		projectRoot({
			env: { HOME: home, DOTFILES_PROJECT_ROOTS: ` ${override} ` },
			platform: "darwin",
			exists: never,
		}),
	).toBe("/roots/first");
	expect(
		projectRoot({
			env: { HOME: home, DOTFILES_PROJECT_ROOTS: override },
			platform: "darwin",
			exists: (path) => path === "/roots/second",
		}),
	).toBe("/roots/second");
});

test("entryPath applies linuxPath on Linux only", () => {
	const entry = { path: "projects/x", origin: "ifiokjr/x", linuxPath: "x" };
	expect(entryPath(entry, "linux")).toBe("x");
	expect(entryPath(entry, "darwin")).toBe("projects/x");
	expect(entryPath({ path: "y", origin: "ifiokjr/y" }, "linux")).toBe("y");
});

test("origin normalization covers every URL form and rejects blanks", () => {
	for (const form of ORIGIN_FORMS) {
		expect(normalizeGitOrigin(form)).toBe("ifiokjr/dotfiles");
	}
	expect(normalizeGitOrigin("ifiokjr/dotfiles")).toBe("ifiokjr/dotfiles");
	expect(normalizeGitOrigin("")).toBeNull();
	expect(normalizeGitOrigin("   ")).toBeNull();
	expect(normalizeGitOrigin("https://[invalid")).toBeNull();
	expect(normalizeGitOrigin("https://gitlab.com/ifiokjr/dotfiles.git")).not
		.toBe(
			"ifiokjr/dotfiles",
		);

	expect(
		parseGitOrigin(
			'[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n' +
				"\turl = git@github.com:ifiokjr/dotfiles.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n",
		),
	).toBe("git@github.com:ifiokjr/dotfiles.git");
	expect(parseGitOrigin("[core]\n\trepositoryformatversion = 0\n")).toBeNull();
});

test("planProjects classifies present, missing, conflict, and occupied entries", async () => {
	const root = await tempRoot("projects-plan-");
	try {
		await initRepo(join(root, "present"), "git@github.com:ifiokjr/present.git");
		await initRepo(join(root, "conflict"), "https://github.com/someone/else");
		await initRepo(join(root, "no-origin"));
		await mkdir(join(root, "occupied"), { recursive: true });
		await writeFile(join(root, "occupied/file.txt"), "keep", "utf8");

		const plan = await planProjects(root, [
			{ path: "present", origin: "ifiokjr/present" },
			{ path: "conflict", origin: "ifiokjr/conflict" },
			{ path: "no-origin", origin: "ifiokjr/no-origin" },
			{ path: "occupied", origin: "ifiokjr/occupied" },
			{ path: "missing/nested", origin: "ifiokjr/missing" },
		]);

		expect(plan.present).toBe(1);
		expect(plan.missing).toBe(1);
		expect(plan.conflicts).toBe(2);
		expect(plan.occupied).toBe(1);

		const byPath = new Map(plan.entries.map((entry) => [entry.path, entry]));
		expect(byPath.get("present")?.state).toBe("present");
		expect(byPath.get("conflict")?.state).toBe("conflict");
		expect(byPath.get("conflict")?.foundOrigin).toBe(
			"https://github.com/someone/else",
		);
		expect(byPath.get("no-origin")?.state).toBe("conflict");
		expect(byPath.get("occupied")?.state).toBe("occupied");
		expect(byPath.get("missing/nested")?.state).toBe("missing");
		expect(byPath.get("missing/nested")?.absolutePath).toBe(
			join(root, "missing/nested"),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("planProjects treats every GitHub URL form as present", async () => {
	const root = await tempRoot("projects-origins-");
	try {
		for (const [index, form] of ORIGIN_FORMS.entries()) {
			await initRepo(join(root, `repo-${index}`), form);
		}

		const plan = await planProjects(
			root,
			ORIGIN_FORMS.map((_, index) => ({
				path: `repo-${index}`,
				origin: "ifiokjr/dotfiles",
			})),
		);

		expect(plan.present).toBe(ORIGIN_FORMS.length);
		expect(plan.missing + plan.conflicts + plan.occupied).toBe(0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("planProjects reads the origin of a linked worktree", async () => {
	const root = await tempRoot("projects-worktree-");
	try {
		const main = join(root, "main");
		await initRepo(main, "git@github.com:ifiokjr/worktree.git");
		await git(main, [
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"--allow-empty",
			"-m",
			"init",
		]);
		await git(main, ["worktree", "add", join(root, "linked")]);

		const plan = await planProjects(root, [
			{ path: "linked", origin: "ifiokjr/worktree" },
			{ path: "main", origin: "ifiokjr/worktree" },
		]);
		expect(plan.present).toBe(2);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("readOrigin tolerates missing, malformed, and dangling git metadata", async () => {
	const root = await tempRoot("projects-origin-edge-");
	try {
		const plain = join(root, "plain");
		await mkdir(plain, { recursive: true });
		expect(await readOrigin(plain)).toBeNull();

		const malformed = join(root, "malformed");
		await mkdir(malformed, { recursive: true });
		await writeFile(join(malformed, ".git"), "not a gitdir pointer\n");
		expect(await readOrigin(malformed)).toBeNull();

		const blank = join(root, "blank");
		await mkdir(blank, { recursive: true });
		await writeFile(join(blank, ".git"), "gitdir:   \n");
		expect(await readOrigin(blank)).toBeNull();

		const dangling = join(root, "dangling");
		await mkdir(dangling, { recursive: true });
		await writeFile(join(dangling, ".git"), "gitdir: ./missing-git-dir\n");
		expect(await readOrigin(dangling)).toBeNull();

		const noConfig = join(root, "no-config");
		await mkdir(join(noConfig, ".git"), { recursive: true });
		expect(await readOrigin(noConfig)).toBeNull();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("syncProjects clones only missing entries when applied", async () => {
	const root = await tempRoot("projects-sync-");
	try {
		const fixture = join(root, "fixture");
		await initRepo(fixture, "https://github.com/fixture/repo");
		await initRepo(join(root, "present"), "git@github.com:ifiokjr/present.git");
		await initRepo(
			join(root, "conflict"),
			"git@github.com:someone/conflict.git",
		);
		await mkdir(join(root, "occupied"), { recursive: true });
		await writeFile(join(root, "occupied/sentinel.txt"), "keep", "utf8");

		const plan = await planProjects(root, [
			{ path: "present", origin: "ifiokjr/present" },
			{ path: "conflict", origin: "ifiokjr/conflict" },
			{ path: "occupied", origin: "ifiokjr/occupied" },
			{ path: "nested/deep/missing", origin: "ifiokjr/missing" },
			{ path: "broken", origin: "ifiokjr/broken" },
		]);

		const calls: Array<{ origin: string; destination: string }> = [];
		const clone: CloneProject = async (origin, destination) => {
			calls.push({ origin, destination });
			if (origin === "ifiokjr/broken") {
				throw new Error("clone failed on purpose");
			}
			const { success, code } = await runCommand(
				["git", "clone", `file://${fixture}`, destination],
				{ stdout: "null", stderr: "null" },
			);
			if (!success) throw new Error(`git clone exited with code ${code}`);
		};

		const dryRun = await syncProjects(plan, { apply: false, clone });
		expect(dryRun).toEqual({ cloned: [], failed: [] });
		expect(calls).toEqual([]);
		expect(await pathExists(join(root, "nested"))).toBe(false);

		const applied = await syncProjects(plan, {
			apply: true,
			concurrency: 2,
			clone,
		});
		expect(calls.map((call) => call.origin).toSorted()).toEqual([
			"ifiokjr/broken",
			"ifiokjr/missing",
		]);
		expect(applied.cloned).toEqual([join(root, "nested/deep/missing")]);
		expect(applied.failed).toEqual([
			{ path: join(root, "broken"), error: "clone failed on purpose" },
		]);
		expect(await pathExists(join(root, "nested/deep/missing/.git"))).toBe(true);
		expect(await pathExists(join(root, "conflict/.git"))).toBe(true);
		expect(await pathExists(join(root, "present/.git"))).toBe(true);
		expect(await readFile(join(root, "occupied/sentinel.txt"), "utf8")).toBe(
			"keep",
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("syncProjects uses the SSH clone URL for a manifest origin", () => {
	expect(githubCloneUrl("ifiokjr/dotfiles")).toBe(
		"git@github.com:ifiokjr/dotfiles.git",
	);
});

test("captureManifest skips worktrees, reference trees, and backup names", async () => {
	const root = await tempRoot("projects-capture-");
	try {
		await initRepo(join(root, "alpha"), "git@github.com:ifiokjr/alpha.git");
		await initRepo(
			join(root, "projects/beta"),
			"https://github.com/other/beta.git",
		);
		await initRepo(join(root, "local-only"));
		await initRepo(
			join(root, "worktrees/gamma"),
			"git@github.com:ifiokjr/gamma.git",
		);
		await initRepo(join(root, "os/delta"), "git@github.com:ifiokjr/delta.git");
		await initRepo(
			join(root, "projects/backup.bak"),
			"git@github.com:ifiokjr/backup.git",
		);
		await initRepo(
			join(root, "projects/gen1.gen1"),
			"git@github.com:ifiokjr/gen1.git",
		);
		await initRepo(
			join(root, "projects/_scratch"),
			"git@github.com:ifiokjr/scratch.git",
		);
		await initRepo(
			join(root, "projects/alpha-test-fixture"),
			"git@github.com:ifiokjr/test.git",
		);
		// Deeper than the capture depth limit.
		await initRepo(join(root, "a/b/c/d/e"), "git@github.com:ifiokjr/deep.git");

		const source = join(root, "worktrees/source");
		await initRepo(source, "git@github.com:ifiokjr/source.git");
		await git(source, [
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"--allow-empty",
			"-m",
			"init",
		]);
		// Linked worktrees have a `.git` file and are not canonical checkouts.
		await git(source, ["worktree", "add", join(root, "linked-worktree")]);

		const capture = await captureManifest([root]);
		expect(capture.entries).toEqual([
			{ path: "alpha", origin: "ifiokjr/alpha" },
			{ path: "projects/beta", origin: "other/beta" },
		]);
		expect(capture.localOnly).toEqual(["local-only"]);

		const missingRoot = await captureManifest([join(root, "does-not-exist")]);
		expect(missingRoot).toEqual({ entries: [], localOnly: [] });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("buildSshProjectsCommand runs fixed project actions through /bin/sh -s", () => {
	const dotPath = "/Users/tester/.local/bin/dot";
	const status = buildSshProjectsCommand("mini01", dotPath, "status");
	expect(status.argv).toEqual([
		"ssh",
		"-o",
		"BatchMode=yes",
		"-o",
		"ConnectTimeout=5",
		"--",
		"mini01",
		"/bin/sh",
		"-s",
		dotPath,
	]);
	expect(status.stdin).toBe('exec "$1" projects status --json\n');
	expect(buildSshProjectsCommand("mini01", dotPath, "sync").stdin).toBe(
		'exec "$1" projects sync --apply --json\n',
	);
	expect(() => buildSshProjectsCommand("bad host", dotPath, "status"))
		.toThrow();
	expect(() => buildSshProjectsCommand("mini01", "relative/dot", "status"))
		.toThrow();
});

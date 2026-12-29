import { expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ManagedSkillSyncStep,
	syncManagedSkillSources,
	systemDerivationAttr,
	updateFlakeInputs,
} from "../commands/rebuild.ts";
import { runCommand } from "../lib/config.ts";
import {
	type ManagedSkillSource,
	verifyManagedSkillDeployment,
} from "../lib/managed_skills.ts";

const FAKE_NIX = `#!/bin/sh
set -eu
case "$1" in
  flake)
    sub="$2"
    flake=""
    shift 2
    while [ $# -gt 0 ]; do
      if [ "$1" = "--flake" ]; then
        flake="$2"
        shift 2
      else
        shift
      fi
    done
    case "$sub" in
      update)
        cp ./next-flake.lock "$flake/flake.lock"
        if [ -f ./update-fails ]; then exit 1; fi
        exit 0
        ;;
      check)
        : > ./check-called
        if [ -f ./check-fails ]; then exit 1; fi
        exit 0
        ;;
    esac
    exit 2
    ;;
  build)
    : > ./build-called
    printf '%s\\n' "$*" >> ./build-args
    printf '%s\\n' "\${DOT_DISABLE_CHECKS_PKGS:-}" >> ./build-envs
    if [ -f ./build-fails ]; then exit 1; fi
    if [ -f ./build-fails-for ]; then
      while IFS= read -r marker; do
        [ -n "$marker" ] || continue
        if grep -qF -- "$marker" ./Configs/nix/.config/nix/flake.lock; then exit 1; fi
      done < ./build-fails-for
    fi
    if [ -f ./build-check-fails ] && [ ! -f ./build-retried ]; then
      : > ./build-retried
      echo "error: cannot build '/nix/store/0123456789abcdef0123456789abcdef-failing-pkg-1.2.3.drv'" >&2
      echo "test result: FAILED" >&2
      exit 1
    fi
    exit 0
    ;;
esac
exit 2
`;

interface Fixture {
	context: {
		dotfilesDir: string;
		flakeDir: string;
		nixConfigDir: string;
		rootOnlyNix: boolean;
	};
	dir: string;
	nix: string;
}

async function fixture(
	previousLock: string | null,
	nextLock: string,
): Promise<Fixture> {
	const dir = await mkdtemp(join(tmpdir(), "rebuild-update-"));
	const nix = join(dir, "nix");
	const flakeDir = join(dir, "Configs", "nix", ".config", "nix");
	await mkdir(flakeDir, { recursive: true });
	await writeFile(nix, FAKE_NIX, "utf8");
	await chmod(nix, 0o755);
	if (previousLock !== null) {
		await writeFile(join(flakeDir, "flake.lock"), previousLock, "utf8");
	}
	await writeFile(join(dir, "next-flake.lock"), nextLock, "utf8");
	return {
		context: {
			dotfilesDir: dir,
			flakeDir,
			nixConfigDir: flakeDir,
			rootOnlyNix: false,
		},
		dir,
		nix,
	};
}

async function readLock(f: Fixture): Promise<string> {
	return await readFile(join(f.context.flakeDir, "flake.lock"), "utf8");
}

async function git(
	dir: string,
	args: string[],
	env?: Record<string, string>,
): Promise<string> {
	const result = await runCommand(["git", ...args], {
		cwd: dir,
		env,
		stdin: "null",
		stdout: "piped",
		stderr: "null",
	});
	if (!result.success) {
		throw new Error(`git ${args.join(" ")} failed with exit ${result.code}`);
	}
	return result.stdout ?? "";
}

/**
 * Make the fixture a git repo whose HEAD commits `committedLock`, then leave
 * `workingLock` on disk. Uses commit-tree with author env vars so no git
 * config (identity or signing) is written or changed.
 */
async function initGitLock(
	f: Fixture,
	committedLock: string,
	workingLock: string,
): Promise<void> {
	const lockPath = join(f.context.flakeDir, "flake.lock");
	await writeFile(lockPath, committedLock, "utf8");
	await git(f.dir, ["init", "-q", "-b", "main"]);
	await git(f.dir, ["add", "Configs/nix/.config/nix/flake.lock"]);
	const tree = (await git(f.dir, ["write-tree"])).trim();
	const commit = (await git(
		f.dir,
		["commit-tree", tree, "-m", "init"],
		{
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_AUTHOR_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
		},
	)).trim();
	await git(f.dir, ["update-ref", "refs/heads/main", commit]);
	await writeFile(lockPath, workingLock, "utf8");
}

async function exists(path: string): Promise<boolean> {
	try {
		await readFile(path);
		return true;
	} catch {
		return false;
	}
}

async function readLines(path: string): Promise<string[]> {
	const content = await readFile(path, "utf8").catch(() => "");
	if (content === "") return [];
	const lines = content.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

const MACHINE = { system: "aarch64-darwin", username: "tester" };

test("systemDerivationAttr selects darwin and home-manager closures", () => {
	expect(systemDerivationAttr(MACHINE)).toBe(
		"darwinConfigurations.default.config.system.build.toplevel",
	);
	expect(
		systemDerivationAttr({ system: "aarch64-linux", username: "tester" }),
	).toBe(
		'homeConfigurations."tester@aarch64-linux".activationPackage',
	);
});

test("updateFlakeInputs keeps a lock whose target system builds", async () => {
	const f = await fixture("old-lock", "new-lock");
	try {
		const result = await updateFlakeInputs(f.context, MACHINE, {
			nixBin: f.nix,
		});

		expect(result.status).toBe("OK");
		expect(result.checked).toBe(true);
		expect(result.disabledChecks.size).toBe(0);
		expect(await readLock(f)).toBe("new-lock");
		expect(await exists(join(f.dir, "check-called"))).toBe(true);
		expect(await exists(join(f.dir, "build-called"))).toBe(true);

		const [args] = await readLines(join(f.dir, "build-args"));
		expect(args).toContain("build");
		expect(args).toContain("--no-link");
		expect(args).toContain("--impure");
		expect(args).toContain("--no-write-lock-file");
		expect(args).toContain(
			`${f.context.flakeDir}#darwinConfigurations.default.config.system.build.toplevel`,
		);
		expect(args).not.toContain(".drvPath");
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("updateFlakeInputs restores the previous lock when the build fails", async () => {
	const f = await fixture("old-lock", "new-lock");
	try {
		await writeFile(join(f.dir, "build-fails"), "", "utf8");
		const result = await updateFlakeInputs(f.context, MACHINE, {
			nixBin: f.nix,
		});

		expect(result.status).toBe("ROLLED_BACK");
		expect(result.checked).toBe(false);
		expect(result.disabledChecks.size).toBe(0);
		expect(result.detail).toContain("failed to build");
		expect(result.detail).toContain("restored previous flake.lock");
		expect(await readLock(f)).toBe("old-lock");
		expect(await readLines(join(f.dir, "build-envs"))).toEqual([""]);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("updateFlakeInputs falls back to the committed lock when the uncommitted lock is broken", async () => {
	const f = await fixture("broken-lock", "new-lock");
	const logs: string[] = [];
	const consoleSpy = spyOn(console, "log").mockImplementation(
		(...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		},
	);
	try {
		await initGitLock(f, "committed-lock", "broken-lock");
		await writeFile(
			join(f.dir, "build-fails-for"),
			"new-lock\nbroken-lock\n",
			"utf8",
		);

		const result = await updateFlakeInputs(f.context, MACHINE, {
			nixBin: f.nix,
		});

		expect(result.status).toBe("ROLLED_BACK");
		expect(result.checked).toBe(false);
		expect(result.disabledChecks.size).toBe(0);
		expect(result.detail).toContain("failed to build");
		expect(result.detail).toContain("committed flake.lock");
		expect(await readLock(f)).toBe("committed-lock");
		expect(await readLines(join(f.dir, "build-args"))).toHaveLength(2);

		const savedPath = result.detail.match(/saved to ([^)]+)\)/)?.[1];
		expect(savedPath).toBeDefined();
		if (!savedPath) throw new Error("expected saved lock path in detail");
		expect(savedPath.startsWith(f.dir)).toBe(false);
		expect(await readFile(savedPath, "utf8")).toBe("broken-lock");
		const output = logs.join("\n");
		expect(output).toContain(savedPath);
		expect(output).toContain("failed to build");
		await rm(savedPath, { force: true });
	} finally {
		consoleSpy.mockRestore();
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("updateFlakeInputs keeps a working uncommitted lock after rolling back", async () => {
	const f = await fixture("working-lock", "new-lock");
	try {
		await initGitLock(f, "committed-lock", "working-lock");
		await writeFile(join(f.dir, "build-fails-for"), "new-lock\n", "utf8");
		await writeFile(join(f.dir, "build-check-fails"), "", "utf8");

		const result = await updateFlakeInputs(f.context, MACHINE, {
			nixBin: f.nix,
		});

		expect(result.status).toBe("ROLLED_BACK");
		expect(result.checked).toBe(false);
		expect([...result.disabledChecks]).toEqual(["failing-pkg"]);
		expect(result.detail).toContain(
			"kept the restored uncommitted flake.lock",
		);
		expect(await readLock(f)).toBe("working-lock");
		expect(await readLines(join(f.dir, "build-args"))).toHaveLength(3);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("updateFlakeInputs restores a clean lock without an extra build", async () => {
	const f = await fixture("clean-lock", "new-lock");
	try {
		await initGitLock(f, "clean-lock", "clean-lock");
		await writeFile(join(f.dir, "build-fails-for"), "new-lock\n", "utf8");

		const result = await updateFlakeInputs(f.context, MACHINE, {
			nixBin: f.nix,
		});

		expect(result.status).toBe("ROLLED_BACK");
		expect(result.checked).toBe(false);
		expect(result.detail).toContain("restored previous flake.lock");
		expect(await readLock(f)).toBe("clean-lock");
		expect(await readLines(join(f.dir, "build-args"))).toHaveLength(1);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("updateFlakeInputs restores the previous lock when flake check fails", async () => {
	const f = await fixture("old-lock", "new-lock");
	try {
		await writeFile(join(f.dir, "check-fails"), "", "utf8");
		const result = await updateFlakeInputs(f.context, MACHINE, {
			nixBin: f.nix,
		});

		expect(result.status).toBe("ROLLED_BACK");
		expect(result.checked).toBe(false);
		expect(result.detail).toContain("failed flake check");
		expect(await readLock(f)).toBe("old-lock");
		expect(await exists(join(f.dir, "build-called"))).toBe(false);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("updateFlakeInputs builds even with validateCheck false", async () => {
	const f = await fixture("old-lock", "new-lock");
	try {
		await writeFile(join(f.dir, "check-fails"), "", "utf8");
		const result = await updateFlakeInputs(f.context, MACHINE, {
			nixBin: f.nix,
			validateCheck: false,
		});

		expect(result.status).toBe("OK");
		expect(result.checked).toBe(false);
		expect(result.detail).toBe("flake lock updated and built");
		expect(await readLock(f)).toBe("new-lock");
		expect(await exists(join(f.dir, "check-called"))).toBe(false);
		expect(await exists(join(f.dir, "build-called"))).toBe(true);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("updateFlakeInputs restores the previous lock when update fails", async () => {
	const f = await fixture("old-lock", "new-lock");
	try {
		await writeFile(join(f.dir, "update-fails"), "", "utf8");
		const result = await updateFlakeInputs(f.context, MACHINE, {
			nixBin: f.nix,
		});

		expect(result.status).toBe("SKIPPED");
		expect(await readLock(f)).toBe("old-lock");
		expect(await exists(join(f.dir, "check-called"))).toBe(false);
		expect(await exists(join(f.dir, "build-called"))).toBe(false);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("updateFlakeInputs skips check and build when the lock is unchanged", async () => {
	const f = await fixture("same-lock", "same-lock");
	try {
		const result = await updateFlakeInputs(f.context, MACHINE, {
			nixBin: f.nix,
		});

		expect(result.status).toBe("OK");
		expect(result.detail).toBe("flake lock unchanged");
		expect(await exists(join(f.dir, "check-called"))).toBe(false);
		expect(await exists(join(f.dir, "build-called"))).toBe(false);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("updateFlakeInputs cannot restore a missing previous lock", async () => {
	const f = await fixture(null, "new-lock");
	try {
		await writeFile(join(f.dir, "build-fails"), "", "utf8");
		const result = await updateFlakeInputs(f.context, MACHINE, {
			nixBin: f.nix,
		});

		expect(result.status).toBe("SKIPPED");
		expect(result.detail).toContain("failed to build");
		expect(await readLock(f)).toBe("new-lock");
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("validation build retries check-phase failure with checks disabled and keeps the lock", async () => {
	const f = await fixture("old-lock", "new-lock");
	try {
		await writeFile(join(f.dir, "build-check-fails"), "", "utf8");
		const result = await updateFlakeInputs(f.context, MACHINE, {
			nixBin: f.nix,
		});

		expect(result.status).toBe("OK");
		expect(result.checked).toBe(true);
		expect(await readLock(f)).toBe("new-lock");
		expect([...result.disabledChecks]).toEqual(["failing-pkg"]);
		expect(await readLines(join(f.dir, "build-envs"))).toEqual([
			"",
			"failing-pkg",
		]);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("one failing skill source does not stop the others", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "rebuild-skill-sync-"));
	const dotfilesDir = join(tempDir, "dotfiles");
	const managedRoot = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);
	const homeDir = join(tempDir, "home");
	const discovery: ManagedSkillSource = {
		displayName: "Discovery",
		manifestFile: ".discovery-source.json",
		repository: "example/discovery",
		ref: "main",
		skills: [
			{ name: "retired", sourcePath: "skills/retired" },
			{ name: "kept", sourcePath: "skills/kept" },
		],
		skillsDirectory: "skills",
		tempPrefix: "discovery-test-",
		transactionLabel: "discovery",
		userAgent: "dotfiles-cli-test",
	};
	const other: ManagedSkillSource = {
		displayName: "Other",
		manifestFile: ".other-source.json",
		repository: "example/other",
		ref: "main",
		skills: [{ name: "other", sourcePath: "skills/other" }],
		tempPrefix: "other-test-",
		transactionLabel: "other",
		userAgent: "dotfiles-cli-test",
	};
	const logs: string[] = [];
	const consoleSpy = spyOn(console, "log").mockImplementation(
		(...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		},
	);
	const calls: string[] = [];
	const steps: ManagedSkillSyncStep[] = [
		{
			source: discovery,
			sync: async () => {
				calls.push("discovery");
				throw new Error("upstream failed");
			},
			successMessage: () => "unused",
		},
		{
			source: other,
			sync: async () => {
				calls.push("other");
				return {
					resolvedRef: "main",
					resolvedSha: "b".repeat(40),
					skillCount: 1,
					skills: ["other"],
				};
			},
			successMessage: (result) => `Updated ${result.skillCount} other skill`,
		},
	];

	try {
		await mkdir(join(managedRoot, "kept"), { recursive: true });
		await writeFile(
			join(managedRoot, "kept", "SKILL.md"),
			"kept",
			"utf8",
		);
		await writeFile(
			join(managedRoot, ".discovery-source.json"),
			JSON.stringify({
				repository: "https://github.com/example/discovery",
				ref: "main",
				resolvedSha: "a".repeat(40),
				skills: ["kept"],
				version: 1,
			}),
			"utf8",
		);
		const deployedRoot = join(homeDir, ".agents", "skills");
		await mkdir(deployedRoot, { recursive: true });
		await symlink(
			join(managedRoot, "kept"),
			join(deployedRoot, "kept"),
			"dir",
		);

		const failed = await syncManagedSkillSources(dotfilesDir, steps);

		expect(failed).toEqual(["Discovery"]);
		expect(calls).toEqual(["discovery", "other"]);
		expect(await readFile(join(managedRoot, "kept", "SKILL.md"), "utf8"))
			.toBe("kept");
		expect(discovery.skills.map((skill) => skill.name)).toEqual(["kept"]);
		expect(await verifyManagedSkillDeployment(discovery, dotfilesDir, homeDir))
			.toEqual([]);
		const output = logs.join("\n");
		expect(output).toContain("Discovery");
		expect(output).toContain("upstream failed");
		expect(output).toContain("Updated 1 other skill");
	} finally {
		consoleSpy.mockRestore();
		await rm(tempDir, { recursive: true, force: true });
	}
});

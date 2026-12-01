import { expect, test } from "bun:test";
import {
	lstat,
	mkdir,
	mkdtemp,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exists } from "../lib/fs.ts";
import {
	type ManagedSkillSource,
	repairAgentSkillDeployment,
	verifyManagedSkillDeployment,
} from "../lib/managed_skills.ts";

const DEMO_SOURCE: ManagedSkillSource = {
	displayName: "Demo",
	manifestFile: ".demo-source.json",
	repository: "example/demo",
	ref: "main",
	skills: [{ name: "greet", sourcePath: "skills/greet" }],
	tempPrefix: "demo-test-",
	transactionLabel: "demo",
	userAgent: "dotfiles-cli-test",
};

/** Repo side with one managed skill shipping SKILL.md and refs/note.md. */
async function writeManagedSkill(dotfilesDir: string): Promise<string> {
	const managedSkill = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
		"greet",
	);
	await mkdir(join(managedSkill, "refs"), { recursive: true });
	await writeFile(join(managedSkill, "SKILL.md"), "greet", "utf8");
	await writeFile(join(managedSkill, "refs", "note.md"), "note", "utf8");

	return managedSkill;
}

test("repair prunes dangling checkout links so the deploy can relink", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "repair-test-"));
	const dotfilesDir = join(tempDir, "dotfiles");
	const homeDir = join(tempDir, "home");

	try {
		const managedSkill = await writeManagedSkill(dotfilesDir);

		// The deployed shape after a skill moved inside the repo: per-file links
		// into the checkout where the old target paths no longer exist.
		const deployedSkill = join(homeDir, ".agents", "skills", "greet");
		await mkdir(join(deployedSkill, "refs"), { recursive: true });

		const staleShallow = join(deployedSkill, "old.md");
		const staleDeep = join(deployedSkill, "refs", "note.md");
		await symlink(join(managedSkill, "gone.md"), staleShallow);
		await symlink(join(managedSkill, "gone-deep.md"), staleDeep);

		// A working link the next deploy must not disturb.
		const fresh = join(deployedSkill, "SKILL.md");
		await symlink(join(managedSkill, "SKILL.md"), fresh);

		// A link pointing somewhere else and a real file stay no matter how
		// broken they are; they are not this repo's residue.
		const foreign = join(deployedSkill, "foreign.md");
		await symlink(join(tempDir, "elsewhere", "gone.md"), foreign);
		const realFile = join(deployedSkill, "README.md");
		await writeFile(realFile, "real", "utf8");

		const pruned = await repairAgentSkillDeployment(homeDir);

		expect(pruned.toSorted()).toEqual([staleShallow, staleDeep].toSorted());
		expect(await exists(staleShallow)).toBe(false);
		expect(await exists(staleDeep)).toBe(false);
		expect(await exists(fresh)).toBe(true);
		expect(await exists(realFile)).toBe(true);
		expect((await lstat(foreign)).isSymbolicLink()).toBe(true);

		// With the drift gone, relinking (tuckr's job, simulated here) verifies
		// clean instead of reporting the old paths as missing forever.
		await symlink(join(managedSkill, "refs", "note.md"), staleDeep);
		expect(
			await verifyManagedSkillDeployment(DEMO_SOURCE, dotfilesDir, homeDir),
		).toEqual([]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("repair also prunes the .pi compatibility root and skips missing roots", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "repair-test-"));
	const dotfilesDir = join(tempDir, "dotfiles");
	const homeDir = join(tempDir, "home");

	try {
		const managedSkill = await writeManagedSkill(dotfilesDir);

		// The .pi compatibility root holds per-file links of its own; a retired
		// source file leaves one dangling there too.
		const piSkill = join(homeDir, ".pi", "agent", "skills", "greet");
		await mkdir(piSkill, { recursive: true });
		const stalePi = join(piSkill, "retired.md");
		await symlink(join(managedSkill, "retired.md"), stalePi);

		const pruned = await repairAgentSkillDeployment(homeDir);

		expect(pruned).toEqual([stalePi]);
		expect(await exists(stalePi)).toBe(false);

		// A home without the deployed roots at all is not an error; a fresh
		// machine simply has nothing to prune.
		expect(await repairAgentSkillDeployment(join(tempDir, "empty"))).toEqual(
			[],
		);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

import { expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exists } from "../lib/fs.ts";
import {
	installSlopperSkillsFromCheckout,
	SLOPPER_SKILLS,
	SLOPPER_SOURCE,
	verifySlopperSkillDeployment,
} from "../lib/slopper.ts";

const TEST_SHA = "0123456789abcdef0123456789abcdef01234567";

test("Slopper sync replaces the managed skill set and records its source", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "slopper-test-"));
	const checkoutDir = join(tempDir, "checkout");
	const dotfilesDir = join(tempDir, "dotfiles");
	const managedRoot = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);

	try {
		for (const skill of SLOPPER_SOURCE.skills) {
			const source = join(checkoutDir, skill.sourcePath);
			await mkdir(source, { recursive: true });
			await writeFile(
				join(source, "SKILL.md"),
				`---\nname: ${skill.name}\ndescription: test\n---\n`,
				"utf8",
			);
		}

		const oldSkill = join(managedRoot, SLOPPER_SKILLS[0]);
		await mkdir(oldSkill, { recursive: true });
		await writeFile(join(oldSkill, "stale.md"), "remove me", "utf8");

		await installSlopperSkillsFromCheckout(checkoutDir, dotfilesDir, TEST_SHA);

		for (const skill of SLOPPER_SKILLS) {
			expect(
				await exists(join(managedRoot, skill, "SKILL.md"), { isFile: true }),
			).toBe(true);
		}
		expect(await exists(join(oldSkill, "stale.md"))).toBe(false);

		const manifest = JSON.parse(
			await readFile(join(managedRoot, ".slopper-source.json"), "utf8"),
		) as { resolvedSha: string; skills: string[] };
		expect(manifest.resolvedSha).toBe(TEST_SHA);
		expect(manifest.skills).toEqual([...SLOPPER_SKILLS]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("Slopper sync rejects an incomplete checkout before changing skills", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "slopper-test-"));
	const checkoutDir = join(tempDir, "checkout");
	const dotfilesDir = join(tempDir, "dotfiles");
	const sentinel = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
		SLOPPER_SKILLS[0],
		"sentinel.md",
	);

	try {
		await mkdir(checkoutDir, { recursive: true });
		await mkdir(join(sentinel, ".."), { recursive: true });
		await writeFile(sentinel, "keep me", "utf8");

		await expect(
			installSlopperSkillsFromCheckout(checkoutDir, dotfilesDir, TEST_SHA),
		).rejects.toThrow("missing SKILL.md");
		expect(await readFile(sentinel, "utf8")).toBe("keep me");
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("Slopper deployment verification checks shared and Pi paths", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "slopper-test-"));
	const dotfilesDir = join(tempDir, "dotfiles");
	const homeDir = join(tempDir, "home");
	const managedRoot = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);
	const deployedRoot = join(homeDir, ".agents", "skills");
	const piRoot = join(homeDir, ".pi", "agent", "skills");

	try {
		await mkdir(deployedRoot, { recursive: true });
		await mkdir(piRoot, { recursive: true });

		for (const skill of SLOPPER_SKILLS) {
			const source = join(managedRoot, skill);
			await mkdir(source, { recursive: true });
			await writeFile(join(source, "SKILL.md"), skill, "utf8");

			for (const root of [deployedRoot, piRoot]) {
				await symlink(source, join(root, skill), "dir");
			}
		}

		expect(await verifySlopperSkillDeployment(dotfilesDir, homeDir)).toEqual(
			[],
		);

		await unlink(join(piRoot, SLOPPER_SKILLS[0]));
		expect(await verifySlopperSkillDeployment(dotfilesDir, homeDir)).toEqual([
			`.pi/agent/skills: ${SLOPPER_SKILLS[0]}/SKILL.md: missing`,
		]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

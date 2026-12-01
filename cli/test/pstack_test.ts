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
	installPstackSkillsFromCheckout,
	PSTACK_SKILLS,
	PSTACK_SOURCE,
	verifyPstackSkillDeployment,
} from "../lib/pstack.ts";

const TEST_SHA = "0123456789abcdef0123456789abcdef01234567";

test("P-Stack mirrors the whole upstream skills directory", () => {
	// Discovery is what keeps every skill Poteto ships arriving with
	// `dot rebuild --update`; the static list is only the pre-sync seed.
	expect(PSTACK_SOURCE.skillsDirectory).toBe("pstack/skills");
	expect(new Set(PSTACK_SKILLS).size).toBe(PSTACK_SKILLS.length);
	expect(PSTACK_SKILLS).toEqual([...PSTACK_SKILLS].toSorted());
});

test("P-Stack sync replaces the managed skill set and records its source", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "pstack-test-"));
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
		for (const skill of PSTACK_SKILLS) {
			const source = join(checkoutDir, "pstack", "skills", skill);
			await mkdir(source, { recursive: true });
			await writeFile(
				join(source, "SKILL.md"),
				`---\nname: ${skill}\ndescription: test\n---\n`,
				"utf8",
			);
		}

		const oldSkill = join(managedRoot, PSTACK_SKILLS[0]);
		await mkdir(oldSkill, { recursive: true });
		await writeFile(join(oldSkill, "stale.md"), "remove me", "utf8");

		await installPstackSkillsFromCheckout(
			checkoutDir,
			dotfilesDir,
			TEST_SHA,
		);

		for (const skill of PSTACK_SKILLS) {
			expect(
				await exists(join(managedRoot, skill, "SKILL.md"), { isFile: true }),
			).toBe(true);
		}
		expect(await exists(join(oldSkill, "stale.md"))).toBe(false);

		const manifest = JSON.parse(
			await readFile(join(managedRoot, ".pstack-source.json"), "utf8"),
		) as { resolvedSha: string; skills: string[] };
		expect(manifest.resolvedSha).toBe(TEST_SHA);
		expect(manifest.skills).toEqual([...PSTACK_SKILLS]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("P-Stack sync rejects an incomplete checkout before changing skills", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "pstack-test-"));
	const checkoutDir = join(tempDir, "checkout");
	const dotfilesDir = join(tempDir, "dotfiles");
	const sentinel = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
		PSTACK_SKILLS[0],
		"sentinel.md",
	);

	try {
		await mkdir(join(checkoutDir, "pstack", "skills"), {
			recursive: true,
		});
		await mkdir(join(sentinel, ".."), { recursive: true });
		await writeFile(sentinel, "keep me", "utf8");

		await expect(
			installPstackSkillsFromCheckout(
				checkoutDir,
				dotfilesDir,
				TEST_SHA,
			),
		).rejects.toThrow("missing SKILL.md");
		expect(await readFile(sentinel, "utf8")).toBe("keep me");
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("P-Stack deployment verification follows shared directory symlinks", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "pstack-test-"));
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

	try {
		await mkdir(deployedRoot, { recursive: true });
		for (const skill of PSTACK_SKILLS) {
			const source = join(managedRoot, skill);
			await mkdir(source, { recursive: true });
			await writeFile(join(source, "SKILL.md"), skill, "utf8");
			await symlink(source, join(deployedRoot, skill), "dir");
		}

		expect(await verifyPstackSkillDeployment(dotfilesDir, homeDir)).toEqual([]);

		await unlink(join(deployedRoot, PSTACK_SKILLS[0]));
		expect(await verifyPstackSkillDeployment(dotfilesDir, homeDir)).toEqual([
			`${PSTACK_SKILLS[0]}/SKILL.md: missing`,
		]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

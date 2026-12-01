import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MATT_POCOCK_SOURCE } from "../lib/matt_pocock.ts";
import { PSTACK_SOURCE } from "../lib/pstack.ts";
import { SECURITY_AUDIT_SOURCE } from "../lib/security_audit.ts";
import {
	disabledSkillNames,
	isCollectionDisabled,
	listSkillSelections,
	readSkillSelections,
	renderDisabledSkillsList,
	renderSkillSelections,
	resolveDisabledSkills,
	SKILL_COLLECTION_IDS,
	SKILL_COLLECTIONS,
	SKILL_SELECTIONS_RELATIVE,
	skillNamesForCollection,
	validateDisabledCollections,
	writeSkillSelections,
} from "../lib/skill_selections.ts";

test("collection ids are unique and cover every managed source", () => {
	const ids = SKILL_COLLECTIONS.map((collection) => collection.id);

	expect(new Set(ids).size).toBe(ids.length);
	expect(ids).toEqual([...SKILL_COLLECTION_IDS]);
});

test("collection ids resolve to their source skill names", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "skill-sel-names-"));

	try {
		// The temp dir holds no manifests, so the static lists answer.
		expect(await skillNamesForCollection("poteto", tempDir)).toEqual(
			PSTACK_SOURCE.skills.map((skill) => skill.name),
		);
		expect(await skillNamesForCollection("matt-pocock", tempDir)).toEqual(
			MATT_POCOCK_SOURCE.skills.map((skill) => skill.name),
		);
		expect(await skillNamesForCollection("security-audit", tempDir)).toEqual(
			SECURITY_AUDIT_SOURCE.skills.map((skill) => skill.name),
		);
		expect(await skillNamesForCollection("nope", tempDir)).toEqual([]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("a discovery collection reads its skills from the manifest", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "skill-sel-manifest-"));
	const managedRoot = join(tempDir, "Configs", "agents", ".agents", "skills");

	try {
		await mkdir(managedRoot, { recursive: true });
		await writeFile(
			join(managedRoot, ".pstack-source.json"),
			JSON.stringify({
				repository: "https://github.com/cursor/plugins",
				ref: "main",
				resolvedSha: "a".repeat(40),
				skills: ["how", "why"],
				version: 1,
			}),
			"utf8",
		);

		// The manifest is what every sync rewrites, so it — not the static
		// snapshot in pstack.ts — records what a discovery collection tracks.
		expect(await skillNamesForCollection("poteto", tempDir)).toEqual([
			"how",
			"why",
		]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("resolveDisabledSkills unions and sorts, ignoring duplicates", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "skill-sel-resolve-"));

	try {
		expect(await resolveDisabledSkills([], tempDir)).toEqual([]);

		const poteto = await resolveDisabledSkills(["poteto", "poteto"], tempDir);
		expect(poteto).toEqual(await resolveDisabledSkills(["poteto"], tempDir));
		expect(poteto.length).toBe(PSTACK_SOURCE.skills.length);
		expect(poteto).toEqual([...poteto].toSorted());

		const both = await resolveDisabledSkills(
			["poteto", "matt-pocock"],
			tempDir,
		);
		expect(both.length).toBe(
			PSTACK_SOURCE.skills.length + MATT_POCOCK_SOURCE.skills.length,
		);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("unknown collection ids are rejected", () => {
	expect(() => validateDisabledCollections(["typo"])).toThrow(
		"Unknown skill collection id",
	);
	expect(() => validateDisabledCollections([7])).toThrow(
		"must be an array of collection ids",
	);
	expect(() => validateDisabledCollections("poteto")).toThrow(
		"must be an array of collection ids",
	);
});

test("a missing config file means everything is enabled", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "skill-sel-missing-"));

	try {
		const config = await readSkillSelections(tempDir);
		expect(config.disabledCollections).toEqual([]);
		expect([...await disabledSkillNames(config, tempDir)]).toEqual([]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("writeSkillSelections round-trips through disk", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "skill-sel-round-"));

	try {
		await writeSkillSelections(tempDir, {
			disabledCollections: ["poteto", "matt-pocock"],
		});

		const config = await readSkillSelections(tempDir);
		expect(config.disabledCollections).toEqual(["matt-pocock", "poteto"]);

		const disabled = await disabledSkillNames(config, tempDir);
		expect(disabled.has("unslop")).toBe(true);
		expect(disabled.has("diagnosing-bugs")).toBe(true);
		// A skill outside the disabled collections stays enabled.
		expect(disabled.has("patrol-setup")).toBe(false);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("the rendered TOML survives a re-read", async () => {
	const rendered = renderSkillSelections({
		disabledCollections: ["poteto"],
	});
	const tempDir = await mkdtemp(join(tmpdir(), "skill-sel-toml-"));

	try {
		const path = join(tempDir, SKILL_SELECTIONS_RELATIVE);
		await mkdir(join(tempDir, "Configs/agents/.config/agents"), {
			recursive: true,
		});
		await writeFile(path, rendered, "utf8");

		const config = await readSkillSelections(tempDir);
		expect(config.disabledCollections).toEqual(["poteto"]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("the derived list has one bare name per line for the hook", () => {
	const rendered = renderDisabledSkillsList(["alpha", "beta"]);

	expect(rendered.includes("\nalpha\n")).toBe(true);
	expect(rendered.endsWith("beta\n")).toBe(true);
	// The hook compares whole lines, so a name must never be quoted, indented,
	// or otherwise decorated in a way that would stop matching.
	for (const line of rendered.split("\n")) {
		if (line === "" || line.startsWith("#")) continue;
		expect(line).toBe(line.trim());
		expect(/^[A-Za-z0-9._-]+$/.test(line)).toBe(true);
	}
});

test("an empty disabled list renders only the header", () => {
	const rendered = renderDisabledSkillsList([]);

	for (const line of rendered.split("\n")) {
		if (line === "") continue;
		expect(line.startsWith("#")).toBe(true);
	}
});

test("listSkillSelections reports the toggle state per collection", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "skill-sel-list-"));

	try {
		const states = await listSkillSelections(
			{ disabledCollections: ["patrol"] },
			tempDir,
		);

		expect(states.length).toBe(SKILL_COLLECTIONS.length);
		expect(
			states.filter((state) => !state.enabled).map((state) => state.id),
		).toEqual(["patrol"]);
		expect(
			states.find((state) => state.id === "patrol")?.skills,
		).toEqual(["patrol-setup", "patrol-write-test"]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("isCollectionDisabled reflects the config", () => {
	const config = { disabledCollections: ["poteto"] };

	expect(isCollectionDisabled(config, "poteto")).toBe(true);
	expect(isCollectionDisabled(config, "matt-pocock")).toBe(false);
});

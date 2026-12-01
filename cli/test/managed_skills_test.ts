import { expect, test } from "bun:test";
import { findManagedSkillConflicts } from "../lib/managed_skills.ts";
import { MATT_POCOCK_SOURCE } from "../lib/matt_pocock.ts";
import { PATROL_SOURCE } from "../lib/patrol.ts";
import { PSTACK_SOURCE } from "../lib/pstack.ts";
import { SECURITY_AUDIT_SOURCE } from "../lib/security_audit.ts";

test("managed external selections have no target-name conflicts", () => {
	expect(
		findManagedSkillConflicts([
			PSTACK_SOURCE,
			MATT_POCOCK_SOURCE,
			PATROL_SOURCE,
			SECURITY_AUDIT_SOURCE,
		]),
	).toEqual([]);
});

test("managed skill conflicts identify both sources", () => {
	expect(
		findManagedSkillConflicts([
			{
				...PSTACK_SOURCE,
				displayName: "first",
				skills: [{ name: "duplicate", sourcePath: "first/duplicate" }],
			},
			{
				...MATT_POCOCK_SOURCE,
				displayName: "second",
				skills: [{ name: "duplicate", sourcePath: "second/duplicate" }],
			},
		]),
	).toEqual(["duplicate: first, second"]);
});

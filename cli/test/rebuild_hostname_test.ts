import { expect, test } from "bun:test";
import { sanitizeHostname } from "../commands/rebuild.ts";

test("sanitizeHostname keeps clean names unchanged", () => {
	expect(sanitizeHostname("mini01")).toBe("mini01");
	expect(sanitizeHostname("mini03")).toBe("mini03");
	expect(sanitizeHostname("bring-the-heat-yo")).toBe("bring-the-heat-yo");
});

test("sanitizeHostname lowercases and replaces separators", () => {
	expect(sanitizeHostname("Mini 01")).toBe("mini-01");
	expect(sanitizeHostname("Bring the Heat Yo")).toBe("bring-the-heat-yo");
});

test("sanitizeHostname strips Setup Assistant punctuation", () => {
	expect(sanitizeHostname("mini01’s Mac mini")).toBe("mini01-s-mac-mini");
	expect(sanitizeHostname("ifiokjr's MacBook Pro")).toBe(
		"ifiokjr-s-macbook-pro",
	);
});

test("sanitizeHostname trims and collapses hyphens", () => {
	expect(sanitizeHostname("--mini--01--")).toBe("mini-01");
	expect(sanitizeHostname("  192  ")).toBe("192");
	expect(sanitizeHostname("''")).toBe("");
});

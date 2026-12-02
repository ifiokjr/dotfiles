import { expect, test } from "bun:test";
import { isYesAnswer } from "../lib/prompt.ts";

test("isYesAnswer accepts explicit yes forms", () => {
	expect(isYesAnswer("y")).toBe(true);
	expect(isYesAnswer(" Y ")).toBe(true);
	expect(isYesAnswer("yes")).toBe(true);
	expect(isYesAnswer("YES")).toBe(true);
});

test("isYesAnswer rejects other answers", () => {
	expect(isYesAnswer("n")).toBe(false);
	expect(isYesAnswer("no")).toBe(false);
	expect(isYesAnswer("approve")).toBe(false);
});

test("isYesAnswer treats an empty answer as the default", () => {
	expect(isYesAnswer("", false)).toBe(false);
	expect(isYesAnswer("", true)).toBe(true);
	expect(isYesAnswer("   ", false)).toBe(false);
});

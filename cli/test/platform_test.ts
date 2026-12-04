import { expect, test } from "bun:test";
import { join } from "node:path";
import {
	cacheHome,
	dataHome,
	dedupe,
	displayPath,
	homeDir,
} from "../lib/platform.ts";

test("homeDir prefers HOME and falls back to USERPROFILE on Windows", () => {
	expect(homeDir({ HOME: "/home/me" }, "linux")).toBe("/home/me");
	expect(homeDir({ HOME: "/home/me/" }, "linux")).toBe("/home/me");
	expect(homeDir({ USERPROFILE: "C:\\Users\\me" }, "win32")).toBe(
		"C:\\Users\\me",
	);
	// A drive root keeps its trailing separator.
	expect(homeDir({ USERPROFILE: "C:\\" }, "win32")).toBe("C:\\");
	// Neither variable: an explicit, predictable fallback.
	expect(homeDir({}, "linux")).toBe("/tmp");
});

test("displayPath shortens only paths under HOME", () => {
	expect(displayPath("/Users/me/code", "/Users/me")).toBe("~/code");
	expect(displayPath("/Users/me", "/Users/me")).toBe("~");
	expect(displayPath("/Users/me", "/Users/me/")).toBe("~");
	expect(displayPath("/opt/src", "/Users/me")).toBe("/opt/src");
	// Windows separators are preserved in the shortened form.
	expect(displayPath("C:\\Users\\me\\code", "C:\\Users\\me")).toBe(
		"~\\code",
	);
	// A sibling sharing the prefix is not under HOME.
	expect(displayPath("/Users/megan/code", "/Users/me")).toBe(
		"/Users/megan/code",
	);
});

test("dedupe trims, drops blanks, and preserves first-seen order", () => {
	expect(dedupe([" /a ", "/a/", "", "   ", "/b", "/b/"])).toEqual([
		"/a",
		"/b",
	]);
	expect(dedupe([])).toEqual([]);
});

test("cacheHome and dataHome fall back without LOCALAPPDATA", () => {
	expect(cacheHome("C:\\Users\\me", {}, "win32")).toBe(
		join("C:\\Users\\me", "AppData/Local"),
	);
	expect(dataHome("C:\\Users\\me", {}, "win32")).toBe(
		join("C:\\Users\\me", "AppData/Local"),
	);
});

import { expect, test } from "bun:test";
import {
	formatPendingPnpmPermission,
	parsePendingPnpmPermissions,
	pnpmGlobalDirs,
} from "../lib/pnpm_permissions.ts";

const LIST_OUTPUT = `Granted:
  esbuild                    build
  @anthropic-ai/claude-code  build

Awaiting approval:
  @playwright/cli  skills
  esbuild          build

Run "pnpm approve" to review the packages awaiting approval.
`;

test("parsePendingPnpmPermissions reads the awaiting approval rows", () => {
	expect(parsePendingPnpmPermissions(LIST_OUTPUT)).toEqual([
		{ package: "@playwright/cli", permissions: ["skills"] },
		{ package: "esbuild", permissions: ["build"] },
	]);
});

test("parsePendingPnpmPermissions ignores an empty awaiting section", () => {
	const output = `Granted:
  esbuild  build

Awaiting approval:

Run "pnpm approve" to review the packages awaiting approval.
`;
	expect(parsePendingPnpmPermissions(output)).toEqual([]);
});

test("parsePendingPnpmPermissions returns nothing without the heading", () => {
	expect(
		parsePendingPnpmPermissions("Granted:\n  esbuild  build\n"),
	).toEqual([]);
	expect(parsePendingPnpmPermissions("")).toEqual([]);
});

test("parsePendingPnpmPermissions strips ANSI color codes", () => {
	const output = `\x1b[1mAwaiting approval:\x1b[0m
  \x1b[0;36m@playwright/cli\x1b[0m  skills
`;
	expect(parsePendingPnpmPermissions(output)).toEqual([
		{ package: "@playwright/cli", permissions: ["skills"] },
	]);
});

test("formatPendingPnpmPermission renders a copyable row", () => {
	expect(
		formatPendingPnpmPermission({
			package: "@playwright/cli",
			permissions: ["skills"],
		}),
	).toBe("@playwright/cli  skills");
});

test("pnpmGlobalDirs resolves source and XDG runtime paths", () => {
	expect(pnpmGlobalDirs("/home/user", "")).toEqual({
		sourceDir: "/home/user/.config/pnpm-global",
		runtimeDir: "/home/user/.local/share/pnpm-global",
	});
	expect(pnpmGlobalDirs("/home/user", "/data")).toEqual({
		sourceDir: "/home/user/.config/pnpm-global",
		runtimeDir: "/data/pnpm-global",
	});
});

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
import {
	formatPendingPnpmPermission,
	parsePendingPnpmPermissions,
	persistApprovedPnpmWorkspace,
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

test("persistApprovedPnpmWorkspace copies pnpm's replacement file to the source", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pnpm-workspace-"));
	const sourceDir = join(dir, "source");
	const runtimeDir = join(dir, "runtime");
	const sourcePath = join(sourceDir, "pnpm-workspace.yaml");
	const runtimePath = join(runtimeDir, "pnpm-workspace.yaml");

	try {
		await mkdir(sourceDir, { recursive: true });
		await mkdir(runtimeDir, { recursive: true });
		await writeFile(sourcePath, "allowBuilds:\n  esbuild: true\n", "utf8");
		await symlink(sourcePath, runtimePath);

		// `pnpm approve --all` atomically replaces the symlink with a regular
		// file instead of writing through it.
		await unlink(runtimePath);
		const approved = `allowBuilds:
  esbuild: true
permissions:
  "@playwright/cli":
    skills: true
`;
		await writeFile(runtimePath, approved, "utf8");

		expect(await persistApprovedPnpmWorkspace(runtimeDir, sourceDir)).toBe(
			true,
		);
		expect(await readFile(sourcePath, "utf8")).toBe(approved);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("persistApprovedPnpmWorkspace leaves an identical source alone", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pnpm-workspace-"));
	const sourceDir = join(dir, "source");
	const runtimeDir = join(dir, "runtime");
	const sourcePath = join(sourceDir, "pnpm-workspace.yaml");
	const runtimePath = join(runtimeDir, "pnpm-workspace.yaml");
	const content = "allowBuilds:\n  esbuild: true\n";

	try {
		await mkdir(sourceDir, { recursive: true });
		await mkdir(runtimeDir, { recursive: true });
		await writeFile(sourcePath, content, "utf8");
		await writeFile(runtimePath, content, "utf8");

		expect(await persistApprovedPnpmWorkspace(runtimeDir, sourceDir)).toBe(
			true,
		);
		expect(await readFile(sourcePath, "utf8")).toBe(content);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	bunCandidatePaths,
	formatBunResolutionError,
	MINIMUM_BUN_VERSION,
	parseBunVersion,
	resolveBunBinary,
	supportsBunLockfile,
} from "../lib/config.ts";

async function writeFakeBun(path: string, body: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `#!/bin/sh\nset -eu\n${body}\n`, "utf8");
	await chmod(path, 0o755);
}

test("bunCandidatePaths prefers Nix installs over user-managed buns", () => {
	const paths = bunCandidatePaths("/Users/mini01", "mini01", "/opt/bun");

	expect(paths).toEqual([
		"/Users/mini01/.nix-profile/bin/bun",
		"/etc/profiles/per-user/mini01/bin/bun",
		"/Users/mini01/.local/state/nix/profiles/home-manager/home-path/bin/bun",
		"/run/current-system/sw/bin/bun",
		"/nix/var/nix/profiles/default/bin/bun",
		"/opt/bun/bin/bun",
		"/Users/mini01/.bun/bin/bun",
		"/opt/homebrew/bin/bun",
		"/usr/local/bin/bun",
	]);
});

test("bunCandidatePaths omits roots it cannot build", () => {
	const paths = bunCandidatePaths("", "");

	expect(paths).not.toContain("/etc/profiles/per-user//bin/bun");
	expect(paths).not.toContain("/.bun/bin/bun");
	expect(paths.some((path) => path === "")).toBe(false);
});

test("parseBunVersion accepts release and prerelease output", () => {
	expect(parseBunVersion("1.4.5")).toEqual([1, 4, 5]);
	expect(parseBunVersion("1.4.5\n")).toEqual([1, 4, 5]);
	expect(parseBunVersion("v1.4.0")).toEqual([1, 4, 0]);
	expect(parseBunVersion("1.4.5-canary.1")).toEqual([1, 4, 5]);
	expect(parseBunVersion("1.4.5+build.7")).toEqual([1, 4, 5]);
	expect(parseBunVersion("bun 1.4.5")).toBeNull();
	expect(parseBunVersion("")).toBeNull();
});

test("supportsBunLockfile accepts 1.4.x and rejects older buns", () => {
	expect(MINIMUM_BUN_VERSION).toBe("1.4.0");
	expect(supportsBunLockfile("1.4.0")).toBe(true);
	expect(supportsBunLockfile("1.4.4")).toBe(true);
	expect(supportsBunLockfile("1.4.5-canary.1")).toBe(true);
	expect(supportsBunLockfile("1.5.0")).toBe(true);
	expect(supportsBunLockfile("2.0.0")).toBe(true);
	expect(supportsBunLockfile("1.3.14")).toBe(false);
	expect(supportsBunLockfile("1.2.8")).toBe(false);
	expect(supportsBunLockfile("0.9.0")).toBe(false);
	expect(supportsBunLockfile("not-a-version")).toBe(false);
});

test("resolveBunBinary skips stale and broken candidates", async () => {
	const root = await mkdtemp(join(tmpdir(), "bun-resolve-"));
	const stale = join(root, "nix", "bin", "bun");
	const broken = join(root, "broken", "bin", "bun");
	const good = join(root, "bun-install", "bin", "bun");

	try {
		await writeFakeBun(stale, "echo 1.2.8");
		await writeFakeBun(broken, "exit 3");
		await writeFakeBun(good, "echo 1.4.5");

		const resolution = await resolveBunBinary([
			join(root, "missing", "bin", "bun"),
			stale,
			broken,
			good,
		]);

		expect(resolution.binary).toEqual({ path: good, version: "1.4.5" });
		expect(resolution.tooOld).toEqual([{ path: stale, version: "1.2.8" }]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("resolveBunBinary skips a hanging candidate after the probe timeout", async () => {
	const root = await mkdtemp(join(tmpdir(), "bun-resolve-hang-"));
	const hanging = join(root, "hanging", "bin", "bun");
	const good = join(root, "good", "bin", "bun");

	try {
		await writeFakeBun(hanging, "sleep 30");
		await writeFakeBun(good, "echo 1.4.4");

		const started = Date.now();
		const resolution = await resolveBunBinary([hanging, good]);

		expect(resolution.binary).toEqual({ path: good, version: "1.4.4" });
		expect(resolution.tooOld).toEqual([]);
		expect(Date.now() - started).toBeLessThan(5000);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("resolveBunBinary reports every too-old candidate when none qualifies", async () => {
	const root = await mkdtemp(join(tmpdir(), "bun-resolve-old-"));
	const oldBun = join(root, ".bun", "bin", "bun");
	const olderBun = join(root, "opt", "bin", "bun");

	try {
		await writeFakeBun(oldBun, "echo 1.2.8");
		await writeFakeBun(olderBun, "echo 1.3.14");

		const resolution = await resolveBunBinary([oldBun, olderBun]);

		expect(resolution.binary).toBeNull();
		expect(resolution.tooOld).toEqual([
			{ path: oldBun, version: "1.2.8" },
			{ path: olderBun, version: "1.3.14" },
		]);

		const message = formatBunResolutionError(resolution);
		expect(message).toContain("no Bun >= 1.4.0 found");
		expect(message).toContain(`${oldBun} (1.2.8)`);
		expect(message).toContain(`${olderBun} (1.3.14)`);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("formatBunResolutionError omits the too-old list when nothing was found", () => {
	const message = formatBunResolutionError({ binary: null, tooOld: [] });

	expect(message).toContain("no Bun >= 1.4.0 found");
	expect(message).toContain("Install Bun 1.4.0+");
	expect(message).not.toContain("too old");
});

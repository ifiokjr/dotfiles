import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunCandidatePaths, resolveBunBinary } from "../lib/config.ts";

test("bunCandidatePaths prefers BUN_INSTALL and includes nix-darwin profiles", () => {
	const paths = bunCandidatePaths("/Users/mini01", "mini01", "/opt/bun");

	expect(paths[0]).toBe("/opt/bun/bin/bun");
	expect(paths).toContain("/etc/profiles/per-user/mini01/bin/bun");
	expect(paths).toContain("/Users/mini01/.bun/bin/bun");
	expect(paths).toContain("/Users/mini01/.nix-profile/bin/bun");
});

test("bunCandidatePaths omits roots it cannot build", () => {
	const paths = bunCandidatePaths("", "");

	expect(paths).not.toContain("/etc/profiles/per-user//bin/bun");
	expect(paths).not.toContain("/.bun/bin/bun");
	expect(paths.some((path) => path === "")).toBe(false);
});

test("resolveBunBinary finds BUN_INSTALL before other locations", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "bun-install-"));
	const previousBunInstall = process.env.BUN_INSTALL;

	try {
		const fakeBin = join(tempDir, "bin", "bun");
		await mkdir(join(tempDir, "bin"), { recursive: true });
		await writeFile(fakeBin, "#!/bin/sh\necho 1.4.5\n", "utf8");
		await chmod(fakeBin, 0o755);

		process.env.BUN_INSTALL = tempDir;
		expect(await resolveBunBinary()).toBe(fakeBin);
	} finally {
		if (previousBunInstall === undefined) {
			delete process.env.BUN_INSTALL;
		} else {
			process.env.BUN_INSTALL = previousBunInstall;
		}
		await rm(tempDir, { recursive: true, force: true });
	}
});

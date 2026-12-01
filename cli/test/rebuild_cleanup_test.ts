import { expect, test } from "bun:test";
import {
	lstat,
	mkdir,
	mkdtemp,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupRemovedScripts } from "../commands/rebuild.ts";

async function link(path: string, target: string) {
	await symlink(target, path);
}

test("cleanupRemovedScripts removes only dangling symlinks", async () => {
	const home = await mkdtemp(join(tmpdir(), "rebuild-cleanup-"));
	await mkdir(`${home}/.local/bin`, { recursive: true });

	try {
		// Dangling link where the removed script used to be deployed.
		await link(`${home}/.local/bin/rebuild`, "/nonexistent/target/rebuild");
		// A working symlink must survive.
		const liveTarget = `${home}/live-target`;
		await writeFile(liveTarget, "", "utf8");
		await link(`${home}/.local/bin/tuckr:reload`, liveTarget);
		// A real file must survive even with the removed script's name.
		await writeFile(`${home}/.local/bin/dotfiles`, "#!/bin/sh\n", "utf8");

		expect(await cleanupRemovedScripts(home)).toBe(1);

		await expect(lstat(`${home}/.local/bin/rebuild`)).rejects.toThrow();
		await lstat(`${home}/.local/bin/tuckr:reload`);
		await lstat(`${home}/.local/bin/dotfiles`);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("cleanupRemovedScripts is a no-op without deployed links", async () => {
	const home = await mkdtemp(join(tmpdir(), "rebuild-cleanup-"));
	try {
		expect(await cleanupRemovedScripts(home)).toBe(0);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

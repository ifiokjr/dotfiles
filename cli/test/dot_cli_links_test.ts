import { expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readlink,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	ensureDotCliLinks,
	resolveDotCliBinary,
	resolveTuckrDir,
} from "../lib/config.ts";

/** Run a test body with HOME pointing at a throwaway directory. */
async function withTempHome(body: (home: string) => Promise<void> | void) {
	const previousHome = process.env.HOME;
	const home = await mkdtemp(join(tmpdir(), "dot-links-"));

	try {
		process.env.HOME = home;
		await body(home);
	} finally {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}

		await rm(home, { recursive: true, force: true });
	}
}

/** Create a stand-in for the compiled CLI binary in a checkout. */
async function writeBinary(dotfilesDir: string): Promise<string> {
	const binary = join(dotfilesDir, "Configs/scripts/.local/bin/dotfiles");
	await mkdir(dirname(binary), { recursive: true });
	await writeFile(binary, "#!/bin/sh\n", "utf8");
	return binary;
}

test("ensureDotCliLinks creates, keeps, and repairs the CLI links", async () => {
	await withTempHome(async (home) => {
		const checkout = join(home, "Developer/.dotfiles");
		const binary = await writeBinary(checkout);
		const dotfilesLink = join(home, ".local/bin/dotfiles");
		const dotLink = join(home, ".local/bin/dot");

		const created = await ensureDotCliLinks(binary);
		expect(created.changed).toBe(true);
		expect(created.dotfilesLink).toBe(dotfilesLink);
		expect(created.dotLink).toBe(dotLink);
		expect(await readlink(dotfilesLink)).toBe(binary);
		expect(await readlink(dotLink)).toBe(dotfilesLink);

		// A second run must not churn links that are already correct.
		const stable = await ensureDotCliLinks(binary);
		expect(stable.changed).toBe(false);
		expect(await readlink(dotfilesLink)).toBe(binary);

		// A link left behind by an older install (pointing into another
		// checkout) is a Tuckr conflict; it gets repointed, not just recreated.
		await unlink(dotfilesLink);
		await symlink(join(home, "elsewhere/dotfiles"), dotfilesLink);
		const repaired = await ensureDotCliLinks(binary);
		expect(repaired.changed).toBe(true);
		expect(await readlink(dotfilesLink)).toBe(binary);
	});
});

test("resolveDotCliBinary prefers the Tuckr checkout binary", async () => {
	await withTempHome(async (home) => {
		const checkout = join(home, "Developer/.dotfiles");
		const compiled = await writeBinary(checkout);

		// No Tuckr checkout yet: the compiled binary is the only option.
		expect(await resolveDotCliBinary(compiled)).toBe(compiled);

		// Standard layout: the Tuckr location is a symlink to the checkout.
		const tuckrDir = resolveTuckrDir();
		await mkdir(dirname(tuckrDir), { recursive: true });
		await symlink(checkout, tuckrDir);
		const deployed = join(tuckrDir, "Configs/scripts/.local/bin/dotfiles");
		expect(await resolveDotCliBinary(compiled)).toBe(deployed);

		// Separate checkout: the Tuckr location is a clone with its own binary.
		await unlink(tuckrDir);
		expect(await writeBinary(tuckrDir)).toBe(deployed);
		expect(await resolveDotCliBinary(compiled)).toBe(deployed);
	});
});

test("resolveTuckrDir stays inside HOME", async () => {
	await withTempHome((home) => {
		const tuckrDir = resolveTuckrDir();

		expect(tuckrDir.startsWith(home)).toBe(true);
	});
});

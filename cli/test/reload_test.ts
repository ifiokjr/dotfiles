import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { reloadGroupArgs, reloadSubcommand } from "../commands/reload.ts";

const cliDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repoDir = dirname(cliDir);

test("reload keeps the Nix group symlink-only", () => {
	expect(reloadSubcommand("nix")).toBe("add");
	expect(reloadSubcommand("agents")).toBe("set");
	expect(reloadGroupArgs("nix")).toEqual(["--only-files"]);
	expect(reloadSubcommand("nushell")).toBe("set");
	expect(reloadGroupArgs("nushell")).toEqual([]);
	expect(reloadSubcommand("git")).toBe("add");
	expect(reloadGroupArgs("git")).toEqual([]);
});

test("Nix post-hook does not touch the tracked flake lock", async () => {
	const hook = await readFile(join(repoDir, "Hooks/nix/post.sh"), "utf8");

	expect(hook.includes("flake.lock")).toBe(false);
});

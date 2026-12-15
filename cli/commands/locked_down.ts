import { Command } from "@jsr/cliffy__command";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
	resolveDeployedDotfilesDir,
	resolveDotfilesDir,
	runCommand,
} from "../lib/config.ts";

// Even a broken link or unreadable file must keep workstation commands out
// of the command tree. Nix validates the content before activation.
export function isLockedDown(): boolean {
	return [
		".config/dotfiles-local/machine.nix",
		".local/state/dotfiles/locked-down",
	].some((path) => {
		try {
			lstatSync(join(process.env.HOME ?? "~", path));
			return true;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code !== "ENOENT";
		}
	});
}

export async function runLockedDown(action: "rebuild" | "update" | "status") {
	const root = await resolveDeployedDotfilesDir() ?? await resolveDotfilesDir();
	console.log("Locked-Down Mode · nix · standalone Home Manager");
	const result = await runCommand([
		join(root, "lib/locked-down/run.sh"),
		action,
	]);
	if (!result.success) process.exit(result.code);
}

export function inventoryCommand() {
	return new Command()
		.description("Show Locked-Down Mode, selected packages and manual actions")
		.action(async () => {
			if (isLockedDown()) return await runLockedDown("status");
			console.log(
				"Locked-Down Mode inactive. Run dot setup --locked-down --dry-run to preview.",
			);
		});
}

export const lockedRebuild = new Command()
	.description(
		"Rebuild the minimal Home Manager generation without system changes",
	)
	.option("--update", "Update the Nix package and Home Manager inputs")
	.option(
		"--dry-run",
		"Preview package selection without writing or downloading",
	)
	.action(async (opts) => {
		if (opts.dryRun && opts.update) {
			console.log("Would update nixpkgs and home-manager before rebuilding.");
		}
		await runLockedDown(
			opts.dryRun ? "status" : opts.update ? "update" : "rebuild",
		);
	});

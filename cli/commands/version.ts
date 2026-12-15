/**
 * `dotfiles version` — Print CLI version and repo info
 */

import { Command } from "@jsr/cliffy__command";
import {
	detectArch,
	detectPlatform,
	resolveDotfilesDir,
	runCommand,
	VERSION,
} from "../lib/config.ts";
import { isLockedDown } from "./locked_down.ts";

export const versionCommand = new Command()
	.description("Print CLI version and environment info")
	.option("--verbose", "Show additional environment details")
	.action(async (opts) => {
		console.log(`dotfiles v${VERSION}`);
		console.log(`Platform: ${detectPlatform()}-${detectArch()}`);

		if (opts.verbose && isLockedDown()) {
			console.log("Locked-Down Mode");
			return;
		}
		if (opts.verbose) {
			try {
				const dotfilesDir = await resolveDotfilesDir();
				console.log(`Repo:     ${dotfilesDir}`);

				// Try to get git info
				try {
					const { stdout } = await runCommand(
						["git", "describe", "--tags", "--always", "--dirty"],
						{
							cwd: dotfilesDir,
							stdin: "null",
							stdout: "piped",
							stderr: "null",
						},
					);
					console.log(`Git:      ${(stdout ?? "").trim()}`);
				} catch {
					console.log("Git:      (not a git repo or git not available)");
				}

				// Try to check nix version
				try {
					const { stdout } = await runCommand(["nix", "--version"], {
						stdin: "null",
						stdout: "piped",
						stderr: "null",
					});
					const nixVersion = (stdout ?? "").split("\n")[0].trim();
					console.log(`Nix:      ${nixVersion}`);
				} catch {
					console.log("Nix:      (not installed)");
				}
			} catch (e) {
				console.log(`Repo:     (error: ${(e as Error).message})`);
			}
		}
	});

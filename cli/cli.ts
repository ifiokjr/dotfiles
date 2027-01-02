/**
 * dotfiles — Unified CLI for managing dotfiles
 *
 * Setup, rebuild, reload, doctor, and more — all from one command.
 */

import { Command } from "@jsr/cliffy__command";
import { HelpCommand } from "@jsr/cliffy__command/help";
import { cleanCommand } from "./commands/clean.ts";
import { cloudCommand } from "./commands/cloud.ts";
import { completionCommand } from "./commands/completion.ts";
import { doctorCommand } from "./commands/doctor.ts";
import { envCommand } from "./commands/env.ts";
import { fleetCommand } from "./commands/fleet.ts";
import { groupsCommand } from "./commands/groups.ts";
import {
	inventoryCommand,
	isLockedDown,
	lockedRebuild,
} from "./commands/locked_down.ts";
import { machineCommand } from "./commands/machine.ts";
import { modelsCommand } from "./commands/models.ts";
import { nixCommand } from "./commands/nix.ts";
import { pnpmCommand } from "./commands/pnpm.ts";
import { projectsCommand } from "./commands/projects.ts";
import { rebuildCommand } from "./commands/rebuild.ts";
import { reloadCommand } from "./commands/reload.ts";
import { resetCommand } from "./commands/reset.ts";
import { selfCommand } from "./commands/self.ts";
import { setupCommand } from "./commands/setup.ts";
import { skillsCommand } from "./commands/skills.ts";
import { uninstallCommand } from "./commands/uninstall.ts";
import { versionCommand } from "./commands/version.ts";
import { worktreesCommand } from "./commands/worktrees.ts";
import { VERSION } from "./lib/config.ts";

export { VERSION };

/** Construct the root dotfiles CLI command tree. */
export function createCli() {
	const root = new Command()
		.name("dotfiles")
		.version(VERSION)
		.description(
			"Manage your dotfiles — setup, rebuild, reload, and more.\n\n" +
				"Run 'dotfiles help <command>' for detailed usage of any subcommand.",
		)
		.command("status", inventoryCommand())
		.command("packages", inventoryCommand());
	if (isLockedDown()) {
		return root
			.command("setup", setupCommand)
			.command("rebuild", lockedRebuild)
			.command("doctor", inventoryCommand())
			.command("completion", completionCommand)
			.command("version", versionCommand)
			.command("help", new HelpCommand().global());
	}
	return root
		.command("clean", cleanCommand)
		.command("worktrees", worktreesCommand)
		.command("setup", setupCommand)
		.command("rebuild", rebuildCommand)
		.command("fleet", fleetCommand)
		.command("reload", reloadCommand)
		.command("doctor", doctorCommand)
		.command("groups", groupsCommand)
		.command("skills", skillsCommand)
		.command("models", modelsCommand)
		.command("cloud", cloudCommand)
		.command("machine", machineCommand)
		.command("nix", nixCommand)
		.command("env", envCommand)
		.command("pnpm", pnpmCommand)
		.command("projects", projectsCommand)
		.command("uninstall", uninstallCommand)
		.command("reset", resetCommand)
		.command("self", selfCommand)
		.command("completion", completionCommand)
		.command("version", versionCommand)
		.command("help", new HelpCommand().global());
}

if (import.meta.main) {
	await createCli().parse(process.argv.slice(2));
}

/**
 * `dotfiles self` — Manage the dotfiles CLI binary itself.
 */

import { Command } from "@jsr/cliffy__command";
import { symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { compileDotCli } from "../lib/compile.ts";
import {
	compiledDotCliBinary,
	ensureDotCliLinks,
	formatBunResolutionError,
	printError,
	printHeader,
	printInfo,
	printSuccess,
	printWarning,
	resolveBunBinary,
	resolveDotCliBinary,
	resolveDotfilesDir,
} from "../lib/config.ts";
import { ensureDir, isNotFoundError } from "../lib/fs.ts";
import { runProcess } from "../lib/process.ts";

/** Deadline for each shell completion generation subprocess. */
const COMPLETION_TIMEOUT_MS = 30_000;

export interface InstallDotfilesCliOptions {
	binDir?: string;
	dotfilesDir?: string;
	/**
	 * Throw on failure instead of printing and exiting. `dot rebuild` sets
	 * this so a self-install failure after a successful activation can be
	 * reported as DEGRADED without changing `dot self install` behavior.
	 */
	throwOnError?: boolean;
	/** Wall-clock budget for install + compile + smoke test. */
	timeoutMs?: number;
	/**
	 * Whether compileDotCli should install its own SIGINT/SIGTERM handlers.
	 * `dot rebuild` passes false because its own shutdown handler owns signals.
	 */
	manageSignals?: boolean;
}

export const selfCommand = new Command()
	.description("Manage the dotfiles CLI binary")
	.command(
		"install",
		new Command()
			.description("Compile and install dotfiles/dot into ~/.local/bin")
			.option("--bin-dir <dir:string>", "Installation directory", {
				default: defaultBinDir(),
			})
			.action(async (opts: { binDir: string }) => {
				await installDotfilesCli({ binDir: opts.binDir });
			}),
	);

export async function installDotfilesCli(opts: InstallDotfilesCliOptions = {}) {
	const dotfilesDir = opts.dotfilesDir ?? await resolveDotfilesDir();
	const binDir = opts.binDir ?? defaultBinDir();
	const cliDir = join(dotfilesDir, "cli");
	const repoBinary = compiledDotCliBinary(dotfilesDir);

	printHeader("Installing dotfiles CLI");
	printInfo("Compiling dotfiles binary from current source tree");

	const bun = await resolveBunBinary();
	if (!bun.binary) {
		if (opts.throwOnError) {
			throw new Error(formatBunResolutionError(bun));
		}
		printError(formatBunResolutionError(bun));
		printInfo(
			"Install Bun (it is part of the home packages) or re-run with its bin directory on PATH.",
		);
		process.exit(1);
	}

	try {
		await compileDotCli({
			bunBin: bun.binary.path,
			cliDir,
			manageSignals: opts.manageSignals,
			outputPath: repoBinary,
			timeoutMs: opts.timeoutMs,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (opts.throwOnError) {
			throw new Error(`Failed to compile dotfiles CLI: ${message}`, {
				cause: error,
			});
		}
		printError(`Failed to compile dotfiles CLI: ${message}`);
		process.exit(1);
	}

	// Prefer the binary inside the Tuckr checkout: the installed links must
	// match the path `tuckr add --force scripts` deploys, otherwise it treats
	// the link as a conflict and removes it without relinking. `dot rebuild`
	// compiles into that checkout, so the deployed binary is the current one.
	const linkTarget = await resolveDotCliBinary(repoBinary);
	const links = await ensureDotCliLinks(linkTarget, binDir);
	await installCompletions(links.dotLink);

	printSuccess(`Installed dotfiles: ${links.dotfilesLink} → ${linkTarget}`);
	printSuccess(`Installed dot alias: ${links.dotLink}`);
}

function defaultBinDir(): string {
	return join(process.env.HOME ?? ".", ".local/bin");
}

async function installCompletions(dotBinary: string) {
	await installBashCompletions(dotBinary);
	await installNushellCompletions(dotBinary);
}

async function installBashCompletions(dotBinary: string) {
	const home = process.env.HOME;
	if (!home) return;

	const completionDir = join(home, ".local/share/bash-completion/completions");
	const dotCompletion = join(completionDir, "dot");
	const dotfilesCompletion = join(completionDir, "dotfiles");

	await ensureDir(completionDir);
	const result = await runProcess([dotBinary, "completion", "bash"], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		timeoutMs: COMPLETION_TIMEOUT_MS,
	});

	if (!result.success) {
		printWarning("Could not generate bash completions");
		return;
	}

	await writeFile(dotCompletion, result.stdout, "utf8");
	await replaceSymlink(dotfilesCompletion, dotCompletion);
	printSuccess(`Updated bash completions: ${dotCompletion}`);
}

async function installNushellCompletions(dotBinary: string) {
	const result = await runProcess(
		["nu", "-c", '$nu.data-dir | path join "vendor/autoload"'],
		{
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeoutMs: COMPLETION_TIMEOUT_MS,
		},
	);

	if (!result.success) {
		printWarning("Could not resolve Nushell vendor autoload directory");
		return;
	}

	const autoloadDir = result.stdout.trim();
	if (!autoloadDir) return;

	const completions = await runProcess([dotBinary, "completion", "nushell"], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		timeoutMs: COMPLETION_TIMEOUT_MS,
	});

	if (!completions.success) {
		printWarning("Could not generate Nushell completions");
		return;
	}

	await ensureDir(autoloadDir);
	const completionFile = join(autoloadDir, "dot-completions.nu");
	await writeFile(completionFile, completions.stdout, "utf8");
	printSuccess(`Updated Nushell completions: ${completionFile}`);
}

async function replaceSymlink(path: string, target: string) {
	try {
		await unlink(path);
	} catch (error) {
		if (!isNotFoundError(error)) throw error;
	}

	await ensureDir(dirname(path));
	await symlink(target, path);
}

/**
 * CLI wrapper around `compileDotCli` for `bun run compile`, `setup`,
 * `Hooks/nix/post.sh`, and the temporary Deno migration bridge.
 *
 * Usage:
 *   bun scripts/compile.ts --output <path> [--bun <path>] [--entrypoint <path>] [--skip-install] [--stderr] [--quiet]
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	formatBunResolutionError,
	resolveBunBinary,
	supportsBunLockfile,
} from "../lib/config.ts";
import { compileDotCli } from "../lib/compile.ts";

function parseArgs(argv: string[]) {
	let outputPath = "../Configs/scripts/.local/bin/dotfiles";
	let bunBin: string | undefined;
	let entrypoint: string | undefined;
	let skipInstall = false;
	let stderrOnly = false;
	let quiet = false;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		switch (arg) {
			case "--output":
			case "-o": {
				const value = argv[++i];
				if (!value) throw new Error(`${arg} requires a path`);
				outputPath = value;
				break;
			}
			case "--bun": {
				const value = argv[++i];
				if (!value) throw new Error("--bun requires a path");
				bunBin = value;
				break;
			}
			case "--entrypoint": {
				const value = argv[++i];
				if (!value) throw new Error("--entrypoint requires a path");
				entrypoint = value;
				break;
			}
			case "--skip-install":
				skipInstall = true;
				break;
			case "--stderr":
				stderrOnly = true;
				break;
			case "--quiet":
				quiet = true;
				break;
			default:
				throw new Error(`Unknown argument: ${arg}`);
		}
	}

	return { bunBin, entrypoint, outputPath, quiet, skipInstall, stderrOnly };
}

/**
 * Bun used for `bun install` and `bun build --compile`. The runtime executing
 * this script is preferred, but a stale bun (for example 1.2.8 on PATH) cannot
 * read lockfileVersion 2, so fall back to the next usable install instead of
 * failing.
 */
async function resolveCompileBun(): Promise<string> {
	if (supportsBunLockfile(Bun.version)) return process.execPath;

	const resolution = await resolveBunBinary();
	if (resolution.binary) return resolution.binary.path;

	throw new Error(formatBunResolutionError(resolution));
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cliDir = dirname(scriptDir);

try {
	const parsed = parseArgs(process.argv.slice(2));
	const resolvedOutput = resolve(cliDir, parsed.outputPath);
	await compileDotCli({
		bunBin: parsed.bunBin ?? await resolveCompileBun(),
		cliDir,
		entrypoint: parsed.entrypoint,
		outputPath: resolvedOutput,
		quiet: parsed.quiet,
		skipInstall: parsed.skipInstall,
		stderrOnly: parsed.stderrOnly,
	});
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	process.stderr.write(`compile.ts: ${message}\n`);
	process.exit(1);
}

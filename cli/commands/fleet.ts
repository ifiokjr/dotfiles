/**
 * `dotfiles fleet` — Discover and orchestrate Tailscale fleet machines.
 */

import { Command } from "@jsr/cliffy__command";
import { printError } from "../lib/config.ts";
import {
	DEFAULT_CONCURRENCY,
	parseDurationMs,
	runFleetRebuild,
	validateConcurrency,
} from "../lib/fleet.ts";

interface FleetRebuildCliOptions {
	host?: string[];
	includeSelf?: boolean;
	concurrency: number;
	timeout: string;
	dryRun?: boolean;
	json?: boolean;
	plain?: boolean;
}

const fleetRebuildCommand = new Command()
	.description(
		"Discover online Tailscale machines running dot, check unattended sudo, and run `dot rebuild --latest` in parallel",
	)
	.option(
		"--host <name:string>",
		"Limit rebuild to a discovered Tailscale peer (repeatable)",
		{ collect: true },
	)
	.option(
		"--include-self",
		"Also rebuild the local machine (runs locally, not over SSH)",
	)
	.option(
		"--concurrency <n:number>",
		"Maximum number of hosts to rebuild in parallel",
		{ default: DEFAULT_CONCURRENCY },
	)
	.option(
		"--timeout <duration:string>",
		"Per-host rebuild timeout (e.g. 90s, 30m, 4h)",
		{ default: "4h" },
	)
	.option(
		"--dry-run",
		"Discover and probe hosts, print the plan, and exit without rebuilding",
	)
	.option(
		"--json",
		"Output machine-readable JSON result without the live dashboard",
	)
	.option(
		"--plain",
		"Disable the live dashboard and prefix each streamed line with [host]",
	)
	.action(async (opts: FleetRebuildCliOptions) => {
		let concurrency: number;
		let timeoutMs: number;
		try {
			concurrency = validateConcurrency(opts.concurrency);
			timeoutMs = parseDurationMs(opts.timeout);
		} catch (error) {
			printError(error instanceof Error ? error.message : String(error));
			process.exit(1);
		}

		try {
			const result = await runFleetRebuild(
				{
					hosts: opts.host,
					includeSelf: opts.includeSelf,
					concurrency,
					timeoutMs,
					dryRun: opts.dryRun,
					json: opts.json,
					plain: opts.plain,
				},
				{ handleSignals: true },
			);
			if (result.exitCode !== 0) {
				process.exit(result.exitCode);
			}
		} catch (error) {
			printError(error instanceof Error ? error.message : String(error));
			process.exit(1);
		}
	});

export const fleetCommand = new Command()
	.description("Manage and rebuild your Tailscale dotfiles fleet")
	.action(function () {
		this.showHelp();
	})
	.command("rebuild", fleetRebuildCommand);

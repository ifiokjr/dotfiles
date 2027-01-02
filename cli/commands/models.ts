/**
 * `dotfiles models` — Inspect live provider usage and resolve usage-aware model picks.
 *
 * Reads the declarative routing policy from `models.toml` (plus optional
 * `~/.config/agents/models.local.toml`) and evaluates every candidate against
 * T3 Code's live usage caches under `~/.t3/caches/*.json`.
 */

import { Command } from "@jsr/cliffy__command";
import { join } from "node:path";
import { pickCloudCandidate } from "../lib/cloud_policy.ts";
import {
	printError,
	printHeader,
	printInfo,
	printWarning,
	resolveDotfilesDir,
} from "../lib/config.ts";
import {
	formatCandidateOptions,
	type ModelsConfig,
	pickModelForTier,
	type ProviderUsageSnapshot,
	readModelsConfig,
	readProviderUsageSnapshots,
	renderStatusReport,
	resolveAllTiers,
	resolveCouncil,
	T3_CACHES_RELATIVE,
} from "../lib/models.ts";

interface SharedModelOptions {
	json?: boolean;
	cachesDir?: string;
	excludeProvider?: string[];
}

function defaultT3CachesDir(): string {
	const home = defaultHomeDir();
	return join(home, T3_CACHES_RELATIVE);
}

function defaultHomeDir(): string {
	return process.env.HOME ?? process.env.USERPROFILE ?? "";
}

async function loadState(opts: SharedModelOptions): Promise<{
	config: ModelsConfig;
	configPath: string;
	localOverridePath: string | null;
	snapshots: Map<string, ProviderUsageSnapshot>;
	now: Date;
}> {
	const dotfilesDir = await resolveDotfilesDir();
	let loaded: Awaited<ReturnType<typeof readModelsConfig>>;
	try {
		loaded = await readModelsConfig(dotfilesDir);
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}

	const now = new Date();
	const cachesDir = opts.cachesDir ?? defaultT3CachesDir();
	const snapshots = await readProviderUsageSnapshots(
		cachesDir,
		loaded.config.thresholds.staleMinutes,
		now,
	);

	return { ...loaded, snapshots, now };
}

async function runStatus(opts: SharedModelOptions) {
	const { config, configPath, localOverridePath, snapshots, now } =
		await loadState(opts);
	const excluded = opts.excludeProvider ?? [];
	const resolutions = resolveAllTiers(config, snapshots, excluded);

	if (opts.json) {
		console.log(
			JSON.stringify(
				{
					configPath,
					localOverridePath,
					thresholds: config.thresholds,
					providers: Object.fromEntries(snapshots),
					picks: Object.fromEntries(
						resolutions.map((resolution) => [resolution.tier, resolution]),
					),
				},
				null,
				2,
			),
		);
		return;
	}

	printHeader("Model usage and routing");
	printInfo(`Config: ${configPath}`);
	if (localOverridePath) {
		printInfo(`Local override: ${localOverridePath}`);
	}
	console.log("");
	console.log(renderStatusReport(config, snapshots, resolutions, now));
}

export const modelsCommand = new Command()
	.description(
		"Inspect live provider usage and resolve usage-aware model picks",
	)
	.option("--json", "Output machine-readable JSON")
	.option(
		"--caches-dir <dir:string>",
		"Override T3 Code provider caches directory",
	)
	.option(
		"--exclude-provider <provider:string>",
		"Temporarily exclude a provider instance (repeatable)",
		{ collect: true },
	)
	.action(async (opts: SharedModelOptions) => {
		await runStatus(opts);
	})
	.command(
		"status",
		new Command()
			.description(
				"Show live provider usage and the current winning model per tier",
			)
			.option("--json", "Output machine-readable JSON")
			.option(
				"--caches-dir <dir:string>",
				"Override T3 Code provider caches directory",
			)
			.option(
				"--exclude-provider <provider:string>",
				"Temporarily exclude a provider instance (repeatable)",
				{ collect: true },
			)
			.action(async (opts: SharedModelOptions) => {
				await runStatus(opts);
			}),
	)
	.command(
		"pick",
		new Command()
			.description("Pick the best available model for a single routing tier")
			.arguments("<tier:string>")
			.option(
				"--cloud",
				"Resolve against provider-hosted cloud VM targets (cloud-codex, cloud-claude, cloud-agy)",
			)
			.option("--json", "Output machine-readable JSON")
			.option(
				"--caches-dir <dir:string>",
				"Override T3 Code provider caches directory",
			)
			.option(
				"--exclude-provider <provider:string>",
				"Temporarily exclude a provider instance (repeatable)",
				{ collect: true },
			)
			.action(
				async (
					opts: SharedModelOptions & { cloud?: boolean },
					tier: string,
				) => {
					const { config, snapshots } = await loadState(opts);
					if (opts.cloud) {
						let cloudRes: ReturnType<typeof pickCloudCandidate>;
						try {
							cloudRes = pickCloudCandidate(
								tier,
								snapshots,
								opts.excludeProvider ?? [],
							);
						} catch (error) {
							printError(
								error instanceof Error ? error.message : String(error),
							);
							process.exit(1);
						}
						if (opts.json) {
							console.log(JSON.stringify(cloudRes, null, 2));
							if (!cloudRes.selected) process.exit(2);
							return;
						}
						printHeader(`Cloud Tier: ${cloudRes.tier}`);
						if (!cloudRes.selected) {
							printError("No available cloud VM candidates in this tier");
						} else {
							const { candidate, health, reason } = cloudRes.selected;
							console.log(
								`Selected: ${candidate.acpProviderId} (${candidate.provider}) / ${candidate.model} (effort=${candidate.effort}, task_class=${candidate.taskClass})`,
							);
							console.log(`Health:   ${health} — ${reason}`);
						}
						console.log("");
						console.log("Cloud chain:");
						for (const [idx, entry] of cloudRes.evaluations.entries()) {
							const marker = cloudRes.selected?.candidate === entry.candidate
								? "→"
								: " ";
							console.log(
								`  ${marker} ${
									idx + 1
								}. ${entry.candidate.acpProviderId} / ${entry.candidate.model} (effort=${entry.candidate.effort}) [${entry.health}: ${entry.reason}]`,
							);
						}
						if (!cloudRes.selected) process.exit(2);
						return;
					}

					let resolution: ReturnType<typeof pickModelForTier>;
					try {
						resolution = pickModelForTier(
							tier,
							config,
							snapshots,
							opts.excludeProvider ?? [],
						);
					} catch (error) {
						printError(error instanceof Error ? error.message : String(error));
						process.exit(1);
					}

					if (opts.json) {
						console.log(JSON.stringify(resolution, null, 2));
						if (!resolution.selected) process.exit(2);
						return;
					}

					printHeader(`Tier: ${resolution.tier}`);
					if (resolution.description) {
						printInfo(resolution.description);
					}
					console.log("");

					if (!resolution.selected) {
						printError("No available candidates in this tier");
					} else {
						const { candidate, health, reason } = resolution.selected;
						const optsText = formatCandidateOptions(candidate.options);
						console.log(
							`Selected: ${candidate.provider} / ${candidate.model} (${optsText})`,
						);
						console.log(`Health:   ${health} — ${reason}`);
						if (resolution.usedLowFallback) {
							printWarning(
								"All healthy candidates are low or exhausted; using highest-priority low candidate.",
							);
						}
					}

					console.log("");
					console.log("Chain:");
					for (const [idx, entry] of resolution.evaluations.entries()) {
						const marker = resolution.selected?.candidate === entry.candidate
							? "→"
							: " ";
						const optsText = formatCandidateOptions(entry.candidate.options);
						console.log(
							`  ${marker} ${
								idx + 1
							}. ${entry.candidate.provider} / ${entry.candidate.model} (${optsText}) [${entry.health}: ${entry.reason}]`,
						);
					}

					if (!resolution.selected) {
						process.exit(2);
					}
				},
			),
	)
	.command(
		"council",
		new Command()
			.description("Show the tri-provider review council with live usage")
			.option("--json", "Output machine-readable JSON")
			.option(
				"--caches-dir <dir:string>",
				"Override T3 Code provider caches directory",
			)
			.option(
				"--exclude-provider <provider:string>",
				"Temporarily exclude a provider instance (repeatable)",
				{ collect: true },
			)
			.action(async (opts: SharedModelOptions) => {
				const { config, snapshots } = await loadState(opts);
				const council = resolveCouncil(
					config,
					snapshots,
					opts.excludeProvider ?? [],
				);

				if (opts.json) {
					console.log(JSON.stringify(council, null, 2));
					return;
				}

				printHeader("Review council");
				if (council.description) {
					printInfo(council.description);
				}
				console.log("");
				for (const member of council.members) {
					const optsText = formatCandidateOptions(member.candidate.options);
					console.log(
						`  ${
							member.candidate.provider.padEnd(13)
						} ${member.candidate.model} (${optsText}) — ${member.health}: ${member.reason}`,
					);
				}
			}),
	)
	.command(
		"tiers",
		new Command()
			.description("List all configured routing tiers and fallback chains")
			.option("--json", "Output machine-readable JSON")
			.action(async (opts: { json?: boolean }) => {
				const dotfilesDir = await resolveDotfilesDir();
				const { config } = await readModelsConfig(dotfilesDir);

				if (opts.json) {
					console.log(
						JSON.stringify(
							{
								thresholds: config.thresholds,
								bans: config.bans,
								tiers: config.tiers,
							},
							null,
							2,
						),
					);
					return;
				}

				printHeader("Model routing tiers");
				for (const tier of Object.values(config.tiers)) {
					console.log(`\n${tier.name} — ${tier.description}`);
					for (const [idx, candidate] of tier.candidates.entries()) {
						const optsText = formatCandidateOptions(candidate.options);
						const note = candidate.note ? ` — ${candidate.note}` : "";
						console.log(
							`  ${
								idx + 1
							}. ${candidate.provider} / ${candidate.model} (${optsText})${note}`,
						);
					}
				}
			}),
	);

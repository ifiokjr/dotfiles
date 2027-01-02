/**
 * `dotfiles cloud` — Provider-hosted cloud VM ACP server, T3 registration,
 * post-acceptance auto-archiving, environment registry, and telemetry status.
 */

import { Command } from "@jsr/cliffy__command";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runCloudAcpStdio } from "../lib/cloud_acp.ts";
import {
	CLOUD_PROVIDERS,
	type CloudProvider,
	isCloudProvider,
} from "../lib/cloud_policy.ts";
import {
	archiveCloudRun,
	configureT3CloudProviders,
	createBunCommandRunner,
	listRunRecords,
	readEnvRegistry,
	resolveCloudStateDir,
	setEnvBinding,
	summarizeTelemetry,
} from "../lib/cloud_runtime.ts";
import {
	printError,
	printHeader,
	printInfo,
	printSuccess,
	VERSION,
} from "../lib/config.ts";

function resolveDotBinaryPath(): string {
	const home = process.env.HOME || homedir();
	const candidates = [
		join(home, ".local", "bin", "dot"),
		join(home, ".local", "bin", "dotfiles"),
		process.execPath,
	];
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate)) return candidate;
	}
	return join(home, ".local", "bin", "dot");
}

function parseProviderList(raw?: string): CloudProvider[] {
	if (!raw?.trim()) return ["codex", "claude", "agy"];
	const items = raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const out: CloudProvider[] = [];
	for (const item of items) {
		if (!isCloudProvider(item)) {
			throw new Error(
				`Invalid cloud provider '${item}' (expected: ${
					CLOUD_PROVIDERS.join(", ")
				})`,
			);
		}
		out.push(item);
	}
	return out;
}

export const cloudCommand = new Command()
	.description(
		"Manage provider-hosted cloud VM sessions, T3 ACP providers, archiving, and telemetry",
	)
	.action(async () => {
		const stateDir = resolveCloudStateDir();
		const [runs, telemetry] = await Promise.all([
			listRunRecords(stateDir, { includeArchived: false, limit: 10 }),
			summarizeTelemetry(stateDir),
		]);
		printHeader("Provider Cloud Status");
		printInfo(`State dir: ${stateDir}`);
		printInfo(
			`Telemetry: launched=${telemetry.totalLaunched} completed=${telemetry.totalCompleted} detached=${telemetry.totalDetached} archived=${telemetry.totalArchived} branches_deleted=${telemetry.branchesDeleted}`,
		);
		if (runs.length === 0) {
			console.log("\nActive cloud runs: (none)");
		} else {
			console.log("\nActive cloud runs:");
			for (const r of runs) {
				console.log(
					`  [${r.status}] ${r.run_id} ${r.provider}/${r.model} (${r.effort}, ${r.task_class}) session=${
						r.session_id || "none"
					}`,
				);
			}
		}
	})
	.command(
		"acp",
		new Command()
			.description(
				"Run the self-owned ACP v1 stdio server for a cloud provider (used by T3 Code)",
			)
			.arguments("<provider:string>")
			.action(async (_opts, provider: string) => {
				if (!isCloudProvider(provider)) {
					printError(
						`Unknown cloud provider '${provider}' (expected: ${
							CLOUD_PROVIDERS.join(", ")
						})`,
					);
					process.exit(1);
				}
				await runCloudAcpStdio(provider, VERSION);
			}),
	)
	.command(
		"setup-t3",
		new Command()
			.description(
				"Register self-owned cloud ACP providers (cloud-codex, cloud-claude, cloud-agy) in T3 Code settings.json",
			)
			.option("--t3-home <dir:string>", "Override T3 home directory (~/.t3)")
			.option(
				"--dot-bin <path:string>",
				"Override path to dot binary recorded in T3 settings.json",
			)
			.option(
				"--providers <list:string>",
				"Comma-separated providers to register (default: codex,claude,agy)",
			)
			.option("--dry-run", "Preview changes without modifying settings.json")
			.option("--json", "Output machine-readable JSON")
			.action(
				async (opts: {
					t3Home?: string;
					dotBin?: string;
					providers?: string;
					dryRun?: boolean;
					json?: boolean;
				}) => {
					let providers: CloudProvider[];
					try {
						providers = parseProviderList(opts.providers);
					} catch (error) {
						printError(error instanceof Error ? error.message : String(error));
						process.exit(1);
					}
					const result = await configureT3CloudProviders({
						t3Home: opts.t3Home,
						dotBinaryPath: opts.dotBin || resolveDotBinaryPath(),
						providers,
						dryRun: opts.dryRun,
					});
					if (opts.json) {
						console.log(JSON.stringify(result, null, 2));
						return;
					}
					printSuccess(
						`${
							result.written ? "Registered" : "Would register"
						} T3 cloud ACP providers [${
							result.registered.join(", ")
						}] in ${result.settingsPath}`,
					);
				},
			),
	)
	.command(
		"status",
		new Command()
			.description("Show active cloud runs and offload telemetry")
			.option("--all", "Include archived cloud runs")
			.option("--json", "Output machine-readable JSON")
			.action(async (opts: { all?: boolean; json?: boolean }) => {
				const stateDir = resolveCloudStateDir();
				const [runs, telemetry, envs] = await Promise.all([
					listRunRecords(stateDir, {
						includeArchived: Boolean(opts.all),
						limit: 25,
					}),
					summarizeTelemetry(stateDir),
					readEnvRegistry(stateDir),
				]);
				if (opts.json) {
					console.log(
						JSON.stringify(
							{ stateDir, telemetry, runs, environments: envs },
							null,
							2,
						),
					);
					return;
				}
				printHeader("Provider Cloud Status");
				printInfo(
					`Telemetry: launched=${telemetry.totalLaunched} completed=${telemetry.totalCompleted} detached=${telemetry.totalDetached} failed=${telemetry.totalFailed} archived=${telemetry.totalArchived} branches_deleted=${telemetry.branchesDeleted}`,
				);
				console.log("");
				if (runs.length === 0) {
					console.log("Runs: (none)");
				} else {
					for (const r of runs) {
						const arch = r.archived ? " [archived]" : "";
						console.log(
							`  [${r.status}]${arch} ${r.run_id} ${r.provider}/${r.model} (${r.effort}, ${r.task_class}) session=${
								r.session_id || "none"
							}`,
						);
					}
				}
			}),
	)
	.command(
		"accept",
		new Command()
			.description(
				"Accept a completed cloud run, auto-archive the remote session, and clean up temporary handoff branches",
			)
			.arguments("<runId:string>")
			.option("--note <note:string>", "Verification/acceptance note")
			.option(
				"--cwd <dir:string>",
				"Override repository path for git branch cleanup",
			)
			.option("--json", "Output machine-readable JSON")
			.action(
				async (
					opts: { note?: string; cwd?: string; json?: boolean },
					runId: string,
				) => {
					const stateDir = resolveCloudStateDir();
					const runner = createBunCommandRunner();
					try {
						const result = await archiveCloudRun(stateDir, runId, runner, {
							note: opts.note,
							cwd: opts.cwd,
						});
						if (opts.json) {
							console.log(JSON.stringify(result, null, 2));
							return;
						}
						printSuccess(
							`Accepted & archived ${result.runId} (${result.provider}): provider_archive=${result.providerArchiveStatus} (${result.providerArchiveDetail}), ephemeral_branch_deleted=${result.ephemeralBranchDeleted}`,
						);
					} catch (error) {
						printError(error instanceof Error ? error.message : String(error));
						process.exit(1);
					}
				},
			),
	)
	.command(
		"archive",
		new Command()
			.description(
				"Alias for `dot cloud accept`: archive a completed cloud run",
			)
			.arguments("<runId:string>")
			.option("--note <note:string>", "Archive note")
			.option(
				"--cwd <dir:string>",
				"Override repository path for git branch cleanup",
			)
			.option("--json", "Output machine-readable JSON")
			.action(
				async (
					opts: { note?: string; cwd?: string; json?: boolean },
					runId: string,
				) => {
					const stateDir = resolveCloudStateDir();
					const runner = createBunCommandRunner();
					try {
						const result = await archiveCloudRun(stateDir, runId, runner, {
							note: opts.note,
							cwd: opts.cwd,
						});
						if (opts.json) {
							console.log(JSON.stringify(result, null, 2));
							return;
						}
						printSuccess(
							`Archived ${result.runId} (${result.provider}): provider_archive=${result.providerArchiveStatus} (${result.providerArchiveDetail}), ephemeral_branch_deleted=${result.ephemeralBranchDeleted}`,
						);
					} catch (error) {
						printError(error instanceof Error ? error.message : String(error));
						process.exit(1);
					}
				},
			),
	)
	.command(
		"env",
		new Command()
			.description(
				"Manage reusable provider cloud environment / project bindings",
			)
			.command(
				"list",
				new Command()
					.description("List saved cloud environment bindings")
					.action(async () => {
						const registry = await readEnvRegistry(resolveCloudStateDir());
						console.log(JSON.stringify(registry, null, 2));
					}),
			)
			.command(
				"set",
				new Command()
					.description(
						"Save a verified cloud environment or project ID for a repo",
					)
					.option(
						"--provider <provider:string>",
						"Cloud provider (codex|claude|agy|grok)",
						{
							required: true,
						},
					)
					.option("--repo <repo:string>", "GitHub repo slug (owner/name)", {
						required: true,
					})
					.option("--env <id:string>", "Saved Codex/provider environment ID")
					.option("--project <id:string>", "Saved Antigravity project ID")
					.option("--note <note:string>", "Short environment note")
					.action(
						async (opts: {
							provider: string;
							repo: string;
							env?: string;
							project?: string;
							note?: string;
						}) => {
							if (!isCloudProvider(opts.provider)) {
								printError(`Invalid provider '${opts.provider}'`);
								process.exit(1);
							}
							if (!opts.env && !opts.project) {
								printError("Provide --env <id> or --project <id>");
								process.exit(1);
							}
							const saved = await setEnvBinding(resolveCloudStateDir(), {
								provider: opts.provider,
								repo: opts.repo,
								envId: opts.env ?? "",
								projectId: opts.project ?? "",
								note: opts.note ?? "",
							});
							printSuccess(
								`Saved binding ${saved.provider}:${saved.repo} (${
									saved.envId || saved.projectId
								})`,
							);
						},
					),
			),
	);

/**
 * `dotfiles rebuild` — Rebuild Nix configuration and redeploy groups
 *
 * Native TypeScript orchestration for the legacy rebuild flow. This command
 * still invokes system tools (`git`, `nix`, `nh`, `brew`) because those are the
 * actual rebuild backends, but it no longer shells out to the legacy `rebuild`
 * script.
 */

import { Command } from "@jsr/cliffy__command";
import {
	lstat,
	mkdir,
	open,
	readFile,
	readlink,
	realpath,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	detectArch,
	findExecutable,
	formatCommand,
	printError,
	printHeader,
	printInfo,
	printSuccess,
	printWarning,
	privilegedPathEnv,
	refreshShellIntegrations,
	resolveCommandPath,
	resolveDeployedDotfilesDir,
	resolveDotfilesDir,
	resolveMachineConfigPath,
	resolveNixConfigDir,
	runCommand,
	shellCommand,
	shellQuote,
} from "../lib/config.ts";
import { ensureDir, exists } from "../lib/fs.ts";
import { runProcess } from "../lib/process.ts";
import { runLockedRebuild } from "../lib/rebuild_lock.ts";
import {
	RebuildReporter,
	type RebuildStepStatus,
} from "../lib/rebuild_report.ts";
import {
	findManagedSkillConflicts,
	repairAgentSkillDeployment,
} from "../lib/managed_skills.ts";
import {
	MATT_POCOCK_SOURCE,
	syncMattPocockSkills,
	verifyMattPocockSkillDeployment,
} from "../lib/matt_pocock.ts";
import {
	MDT_SOURCE,
	syncMdtSkills,
	verifyMdtSkillDeployment,
} from "../lib/mdt.ts";
import {
	MONOCHANGE_SOURCE,
	syncMonochangeSkills,
	verifyMonochangeSkillDeployment,
} from "../lib/monochange.ts";
import {
	PATROL_SOURCE,
	syncPatrolSkills,
	verifyPatrolSkillDeployment,
} from "../lib/patrol.ts";
import {
	PINA_SOURCE,
	syncPinaSkills,
	verifyPinaSkillDeployment,
} from "../lib/pina.ts";
import {
	approveAllPnpmPermissions,
	formatPendingPnpmPermission,
	listPendingPnpmPermissions,
	persistApprovedPnpmWorkspace,
	pnpmGlobalDirs,
} from "../lib/pnpm_permissions.ts";
import { canPrompt, promptYesNo } from "../lib/prompt.ts";
import {
	PSTACK_SOURCE,
	syncPstackSkills,
	verifyPstackSkillDeployment,
} from "../lib/pstack.ts";
import { runLoggedRebuild } from "../lib/rebuild_log.ts";
import {
	SECURITY_AUDIT_SOURCE,
	syncSecurityAuditSkills,
	verifySecurityAuditSkillDeployment,
} from "../lib/security_audit.ts";
import {
	disabledSkillNames,
	readSkillSelections,
	writeSkillSelections,
} from "../lib/skill_selections.ts";
import {
	SLOPPER_SOURCE,
	syncSlopperSkills,
	verifySlopperSkillDeployment,
} from "../lib/slopper.ts";
import { installDotfilesCli } from "./self.ts";

export interface RebuildOptions {
	addPreset?: string;
	alwaysOn?: boolean;
	approve?: boolean;
	brew?: boolean;
	commit?: boolean;
	desktop?: boolean;
	dryRun?: boolean;
	force?: boolean;
	groups?: string;
	latest?: boolean;
	lite?: boolean;
	noAlwaysOn?: boolean;
	noDesktop?: boolean;
	noLite?: boolean;
	noUnattendedSudo?: boolean;
	rebuildOs?: boolean;
	removePreset?: string;
	skipCheck?: boolean;
	unattendedSudo?: boolean;
	update?: boolean;
}

interface MachineConfig {
	alwaysOn: boolean;
	isDesktop: boolean;
	lite: boolean;
	presets: string[];
	system: string;
	unattendedSudo: boolean;
	username: string;
}

export interface RebuildContext {
	dotfilesDir: string;
	flakeDir: string;
	nixConfigDir: string;
	rootOnlyNix: boolean;
}

interface CommandSpec {
	args: string[];
	cwd?: string;
	env?: Record<string, string>;
}

/**
 * Wall-clock budgets for rebuild subprocesses.
 *
 * These bound work that can hang indefinitely (network, Nix builds, package
 * managers) and are deliberately generous: a cold build may legitimately run
 * for hours. Activation has no budget because interrupting the switch can
 * leave the system half-activated.
 */
export const REBUILD_TIMEOUTS = {
	brewUpgradeMs: 30 * 60 * 1000,
	buildMs: 4 * 60 * 60 * 1000,
	cliInstallMs: 10 * 60 * 1000,
	determinateUpgradeMs: 15 * 60 * 1000,
	determinateVersionMs: 30 * 1000,
	flakeCheckMs: 10 * 60 * 1000,
	flakeUpdateMs: 10 * 60 * 1000,
	gitFetchMs: 2 * 60 * 1000,
	pnpmGlobalUpdateMs: 10 * 60 * 1000,
} as const;

/** Out-link holding the last successful build's store path. */
export function rebuildOutputLinkPath(home = process.env.HOME ?? ""): string {
	return join(home, ".local/state/dotfiles/last-build");
}

/** One rebuild step's outcome, as reported to the summary and JSON report. */
export interface StepOutcome {
	status: RebuildStepStatus;
	detail?: string;
	code?: number;
}

export const rebuildCommand = new Command()
	.description(
		"Rebuild system configuration (nix-darwin switch or home-manager switch)",
	)
	.option(
		"--groups <groups:string>",
		"Only deploy specific groups after rebuilding (reserved; not yet implemented natively)",
	)
	.option("--skip-check", "Skip flake check before rebuilding")
	.option("--update", "Update flake inputs before rebuilding")
	.option(
		"--approve",
		"Approve pending pnpm package permissions without prompting; with --update, also skip the Determinate Nix version change confirmation",
	)
	.option("--brew", "With --update on macOS, run brew upgrade --cask --greedy")
	.option(
		"--commit",
		"With --update, commit the files the update changed (flake.lock, the Determinate Nix pin, managed skills, pnpm globals) after rebuilding, so only a git push remains",
	)
	.option("--lite", "Set machine.nix lite = true before rebuilding")
	.option("--no-lite", "Set machine.nix lite = false before rebuilding")
	.option("--desktop", "Set machine.nix isDesktop = true before rebuilding")
	.option("--no-desktop", "Set machine.nix isDesktop = false before rebuilding")
	.option(
		"--latest",
		"Update dotfiles repo and align Determinate Nix with the tracked version pin before rebuilding",
	)
	.option("--force", "With --latest, hard-reset to origin/main")
	.option("--rebuild-os", "Install macOS software updates before rebuilding")
	.option("--always-on", "Set machine.nix alwaysOn = true before rebuilding")
	.option(
		"--no-always-on",
		"Set machine.nix alwaysOn = false before rebuilding",
	)
	.option(
		"--unattended-sudo",
		"Set machine.nix unattendedSudo = true before rebuilding (passwordless sudo for headless machines)",
	)
	.option(
		"--no-unattended-sudo",
		"Set machine.nix unattendedSudo = false before rebuilding",
	)
	.option(
		"--add-preset <preset:string>",
		"Add a machine preset before rebuilding",
	)
	.option(
		"--remove-preset <preset:string>",
		"Remove a machine preset before rebuilding",
	)
	.option("--dry-run", "Show the rebuild plan without executing")
	.action(async (opts: RebuildOptions) => {
		validateOptions(opts);

		// Hold one OS-level lock for the entire rebuild so a nightly run, an
		// SSH run, and an interactive run can never overlap. The lock is
		// acquired before the logged re-exec (and therefore before any
		// checkout or machine.nix mutation) and released by the OS when the
		// whole child tree exits. Dry runs skip it: they never build or
		// activate, and must remain usable while a real rebuild is running.
		const lockedExit = await runLockedRebuild({ skip: opts.dryRun === true });
		if (lockedExit !== null) process.exit(lockedExit);

		// Append this rebuild's full output to the rebuild log, success or
		// failure, so warnings and errors can be diagnosed after the fact.
		// Inside the already-logged child (and when the log is unavailable)
		// this returns null and the rebuild proceeds unwrapped below.
		const loggedExit = await runLoggedRebuild();
		if (loggedExit !== null) process.exit(loggedExit);

		// Prefer the checkout the deployed ~/.config/nix symlinks point into: on
		// deployed machines that is the checkout nix builds from, so updating,
		// evaluating, and compiling all target the same tree even when another
		// checkout (e.g. ~/Developer/.dotfiles) also exists.
		const deployedDir = await resolveDeployedDotfilesDir();
		const dotfilesDir = deployedDir ?? await resolveDotfilesDir();
		const nixConfigDir = await resolveNixConfigDir(dotfilesDir);
		const flakeDir = await realpath(nixConfigDir);
		const machinePath = await resolveMachineConfigPath(nixConfigDir);

		printInfo(`Using dotfiles checkout: ${dotfilesDir}`);
		prependBootstrapPath();
		const rootOnlyNix = await isRootOnlyNix();
		const context: RebuildContext = {
			dotfilesDir,
			flakeDir,
			nixConfigDir,
			rootOnlyNix,
		};

		const report = new RebuildReporter();
		await captureCheckout(report, dotfilesDir);

		printHeader("Rebuilding system configuration");

		if (opts.latest) {
			const startedAt = performance.now();
			const update = await updateDotfilesRepo(context, opts);
			report.record(
				"update",
				update.status,
				performance.now() - startedAt,
				update.detail,
			);
			if (update.status === "FAILED") {
				await finishAndExit(report, update.code ?? 1);
			}
			// A fast-forward changed HEAD and possibly the branch, so refresh
			// the revision the rest of the run reports.
			await captureCheckout(report, dotfilesDir);
		} else {
			report.record("update", "SKIPPED", 0, "not requested");
		}

		await updateMachineConfig(machinePath, opts);
		const config = await readMachineConfig(machinePath);
		printMachineConfig(config, machinePath);

		const homeMismatch = homeDirectoryMismatch(
			config.system,
			config.username,
			process.env.HOME,
		);
		if (homeMismatch) {
			printError(homeMismatch);
			printWarning(
				"home-manager activation requires the account's short name and home directory to match. Recreate the macOS account (System Settings → Users & Groups) so the username and home directory match, or update machine.nix.",
			);
			await finishAndExit(report, 1);
		}

		if (opts.dryRun) {
			printPlan(context, config, opts);
			return;
		}

		if (!await ensureNixAvailable()) {
			await finishAndExit(report, 1);
		}

		const keepalive = await ensureSudoSession();

		try {
			await syncDeterminateNixVersion(context, opts);
			await maybeInstallOsUpdates(opts);
			await maybeUpdateFlake(context, opts);

			const checkStartedAt = performance.now();
			const check = await maybeCheckFlake(context, opts);
			report.record(
				"check",
				check.status,
				performance.now() - checkStartedAt,
				check.detail,
			);
			if (check.status === "FAILED") {
				await finishAndExit(report, check.code ?? 1);
			}

			await runRebuild(context, config, report);
			// `--update` settles pnpm permissions right after the global
			// update; every other rebuild only reaches this check after the
			// home-manager activation synced the managed pnpm project.
			if (!opts.update) {
				await settlePendingPnpmPermissions(opts);
			}

			const selfInstallStartedAt = performance.now();
			try {
				await installDotfilesCli({
					dotfilesDir: context.dotfilesDir,
					throwOnError: true,
					timeoutMs: REBUILD_TIMEOUTS.cliInstallMs,
				});
				report.record(
					"self-install",
					"OK",
					performance.now() - selfInstallStartedAt,
				);
			} catch (error) {
				// Activation already succeeded, so a failed self-install is a
				// degraded rebuild, not a failed one: report it and continue
				// with shell integrations instead of rolling anything back.
				const message = error instanceof Error
					? error.message
					: String(error);
				report.record(
					"self-install",
					"DEGRADED",
					performance.now() - selfInstallStartedAt,
					message,
				);
				printWarning(
					`CLI self-install failed after activation (${message}); continuing`,
				);
			}

			// The rebuild may have changed the installed tool set, so regenerate or
			// clean the shell integrations to match (atuin/starship/...).
			const shellStartedAt = performance.now();
			const refreshed = await refreshShellIntegrations(context.dotfilesDir);
			report.record(
				"shell-integrations",
				refreshed ? "OK" : "SKIPPED",
				performance.now() - shellStartedAt,
				refreshed ? undefined : "refresh script unavailable or failed",
			);
			await cleanupRemovedScripts();
			await maybeCommitRebuildChanges(context, opts);
		} finally {
			stopSudoKeepalive(keepalive);
		}

		await report.finish(0);

		if (opts.groups) {
			printWarning(
				"Native --groups deployment is not implemented yet; rebuild completed without group redeploy filtering.",
			);
		}
	});

function validateOptions(opts: RebuildOptions) {
	if (opts.force && !opts.latest) {
		printError("--force requires --latest");
		process.exit(1);
	}

	if (opts.brew && !opts.update) {
		printError("--brew requires --update");
		process.exit(1);
	}

	if (opts.commit && !opts.update) {
		printError("--commit requires --update");
		process.exit(1);
	}

	if (opts.lite && opts.noLite) {
		printError("Cannot use both --lite and --no-lite");
		process.exit(1);
	}

	if (opts.desktop && opts.noDesktop) {
		printError("Cannot use both --desktop and --no-desktop");
		process.exit(1);
	}

	if (opts.alwaysOn && opts.noAlwaysOn) {
		printError("Cannot use both --always-on and --no-always-on");
		process.exit(1);
	}

	if (opts.unattendedSudo && opts.noUnattendedSudo) {
		printError("Cannot use both --unattended-sudo and --no-unattended-sudo");
		process.exit(1);
	}
}

/** Record the current checkout revision and branch on the report. */
async function captureCheckout(
	report: RebuildReporter,
	dotfilesDir: string,
): Promise<void> {
	const [rev, ref] = await Promise.all([
		captureCommand(["git", "rev-parse", "HEAD"], dotfilesDir),
		captureCommand(["git", "branch", "--show-current"], dotfilesDir),
	]);
	report.setCheckout(rev || null, ref || null);
}

/** Print the rebuild summary, persist it, and exit with `code`. */
async function finishAndExit(
	report: RebuildReporter,
	code: number,
): Promise<never> {
	await report.finish(code);
	process.exit(code);
}

/**
 * Update the dotfiles checkout for `--latest` without destroying local work.
 *
 * The safe path only fast-forwards a clean `main` that is an ancestor of the
 * fetched `origin/main`. Anything else (dirty tree including untracked files,
 * another branch, detached HEAD, local commits, or a diverged history) skips
 * the update, says why, and lets the rebuild continue on the current
 * checkout. Only `--force` may reset and clean, and that is announced.
 */
export async function updateDotfilesRepo(
	context: RebuildContext,
	opts: RebuildOptions,
): Promise<StepOutcome> {
	if (opts.force) return await forceUpdateDotfilesRepo(context);

	const fetched = await runProcess(["git", "fetch", "origin"], {
		cwd: context.dotfilesDir,
		timeoutMs: REBUILD_TIMEOUTS.gitFetchMs,
	});
	if (!fetched.success) {
		return skipUpdate(
			fetched.timedOut
				? `git fetch timed out after ${
					REBUILD_TIMEOUTS.gitFetchMs / 1000
				}s`
				: `git fetch failed (exit ${fetched.code})`,
		);
	}

	const branch = await captureCommand(
		["git", "branch", "--show-current"],
		context.dotfilesDir,
	);
	if (branch !== "main") {
		return skipUpdate(branch ? `on branch ${branch}` : "detached HEAD");
	}

	const dirty = await captureCommand(
		["git", "status", "--porcelain"],
		context.dotfilesDir,
	);
	if (dirty !== "") return skipUpdate("working tree has local changes");

	const target = await captureCommand(
		["git", "rev-parse", "origin/main"],
		context.dotfilesDir,
	);
	if (!target) {
		printError("Could not resolve origin/main after fetching");
		return { code: 1, detail: "origin/main is unresolvable", status: "FAILED" };
	}

	const head = await captureCommand(
		["git", "rev-parse", "HEAD"],
		context.dotfilesDir,
	);
	if (head === target) {
		return { detail: "already up to date", status: "OK" };
	}

	if (!await commandSucceeds(
		["git", "merge-base", "--is-ancestor", "HEAD", target],
		context.dotfilesDir,
	)) {
		const isAhead = await commandSucceeds(
			["git", "merge-base", "--is-ancestor", target, "HEAD"],
			context.dotfilesDir,
		);
		return skipUpdate(
			isAhead
				? "local main is ahead of origin/main"
				: "local main and origin/main diverged",
		);
	}

	const shortSha = target.slice(0, 12);
	printInfo(`Fast-forwarding dotfiles to ${shortSha}`);
	// A --ff-only merge of a verified ancestor cannot conflict, so no conflict
	// markers or partial merges are possible here.
	const merged = await runProcess(["git", "merge", "--ff-only", target], {
		cwd: context.dotfilesDir,
	});
	if (!merged.success) {
		printError(
			`git merge --ff-only ${shortSha} failed (exit ${merged.code})`,
		);
		return {
			code: merged.code || 1,
			detail: `git merge --ff-only failed (exit ${merged.code})`,
			status: "FAILED",
		};
	}
	return { detail: `fast-forwarded to ${shortSha}`, status: "OK" };
}

/** Announce a skipped update and let the rebuild continue on this checkout. */
function skipUpdate(reason: string): StepOutcome {
	printWarning(`update skipped (${reason}); preserving local work`);
	return { detail: reason, status: "SKIPPED" };
}

/** `--force` is the only path allowed to discard local work. */
async function forceUpdateDotfilesRepo(
	context: RebuildContext,
): Promise<StepOutcome> {
	printInfo("Hard-resetting dotfiles to origin/main (--force)");

	const steps: Array<{ args: string[]; timeoutMs?: number }> = [
		{ args: ["git", "fetch", "origin"], timeoutMs: REBUILD_TIMEOUTS.gitFetchMs },
		{ args: ["git", "checkout", "main"] },
		{ args: ["git", "reset", "--hard", "origin/main"] },
		{ args: ["git", "clean", "-fd"] },
	];

	for (const step of steps) {
		const result = await runProcess(step.args, {
			cwd: context.dotfilesDir,
			timeoutMs: step.timeoutMs,
		});
		if (!result.success) {
			const detail = result.timedOut
				? `timed out after ${step.timeoutMs ?? 0}ms`
				: `exit ${result.code}`;
			printError(
				`Command failed (${detail}): ${formatCommand(step.args)}`,
			);
			return {
				code: result.code || 1,
				detail: `${formatCommand(step.args)} (${detail})`,
				status: "FAILED",
			};
		}
	}

	return { detail: "hard-reset to origin/main (--force)", status: "OK" };
}

async function updateMachineConfig(machinePath: string, opts: RebuildOptions) {
	const updates: Array<[string, boolean]> = [];
	if (opts.lite) updates.push(["lite", true]);
	if (opts.noLite) updates.push(["lite", false]);
	if (opts.desktop) updates.push(["isDesktop", true]);
	if (opts.noDesktop) updates.push(["isDesktop", false]);
	if (opts.alwaysOn) updates.push(["alwaysOn", true]);
	if (opts.noAlwaysOn) updates.push(["alwaysOn", false]);
	if (opts.unattendedSudo) updates.push(["unattendedSudo", true]);
	if (opts.noUnattendedSudo) updates.push(["unattendedSudo", false]);

	// machine.nix is gitignored per machine, so a fresh checkout does not have
	// one. Bootstrap it the same way Hooks/nix/post.sh does instead of crashing.
	if (!await exists(machinePath, { isFile: true })) {
		await generateMachineNix(machinePath);
	}

	let content = await readFile(machinePath, "utf8");

	for (const [field, value] of updates) {
		content = setBooleanField(content, field, value);
		printSuccess(`Updated machine.nix default: ${field} = ${value}`);
	}

	if (opts.addPreset) {
		content = setPreset(content, opts.addPreset, true);
		printSuccess(`Added machine preset: ${opts.addPreset}`);
	}

	if (opts.removePreset) {
		content = setPreset(content, opts.removePreset, false);
		printSuccess(`Removed machine preset: ${opts.removePreset}`);
	}

	if (updates.length > 0 || opts.addPreset || opts.removePreset) {
		await writeFile(machinePath, content, "utf8");
	}
}

async function generateMachineNix(machinePath: string) {
	printInfo(`machine.nix not found; generating at ${machinePath}`);

	const username = process.env.USER ??
		(await captureCommand(["whoami"], process.cwd()) || "unknown");
	const system = `${detectArch()}-${
		process.platform === "darwin" ? "darwin" : "linux"
	}`;

	// Fleet convention: the machine hostname matches the account name (e.g.
	// mini01). The nix-darwin activation enforces ComputerName/HostName from
	// this value on every rebuild, correcting Setup Assistant defaults like
	// "mini01’s Mac mini" or DHCP-derived names like "192".
	const hostname = sanitizeHostname(username);

	await mkdir(dirname(machinePath), { recursive: true });
	await writeFile(
		machinePath,
		`# Machine-specific configuration
# Auto-generated by dotfiles rebuild
# This file is gitignored and will not be committed
{
  # Your username on this machine
  username = "${username}";

  # System architecture
  system = "${system}";

  # Machine hostname
  hostname = "${hostname}";

  # Optional: passwordless sudo for unattended administration over SSH on
  # headless fleet machines. Left off by default because it lets any code
  # running as this user escalate to root without a password; enable with
  # 'dot rebuild --unattended-sudo' or 'dot machine set-unattended-sudo on'.
  # unattendedSudo = false;
}
`,
		"utf8",
	);

	printSuccess(
		`Generated machine.nix  Username=${username}  System=${system}  Hostname=${hostname}`,
	);
}

function setBooleanField(
	content: string,
	field: string,
	value: boolean,
): string {
	const line = `  ${field} = ${value ? "true" : "false"};`;
	const pattern = new RegExp(`^\\s*${field}\\s*=\\s*(true|false);\\s*$`, "m");

	if (pattern.test(content)) {
		return content.replace(pattern, line);
	}

	return content.replace(/\n}\s*$/, `\n${line}\n}`);
}

function setPreset(content: string, preset: string, enabled: boolean): string {
	const presets = parsePresets(content);
	const next = enabled
		? Array.from(new Set([...presets, preset]))
		: presets.filter((entry) => entry !== preset);
	const line = `  presets = [${next.map((entry) => `"${entry}"`).join(" ")}];`;

	if (/^\s*presets\s*=\s*\[.*\];\s*$/m.test(content)) {
		return content.replace(/^\s*presets\s*=\s*\[.*\];\s*$/m, line);
	}

	return content.replace(/\n}\s*$/, `\n${line}\n}`);
}

async function readMachineConfig(machinePath: string): Promise<MachineConfig> {
	const content = await readFile(machinePath, "utf8");
	const username = readStringField(content, "username");
	const system = readStringField(content, "system");

	if (!username || !system) {
		printError("Failed to read username or system from machine.nix");
		printWarning("Please check that machine.nix is properly formatted");
		process.exit(1);
	}

	return {
		alwaysOn: readBooleanField(content, "alwaysOn"),
		isDesktop: readBooleanField(content, "isDesktop"),
		lite: readBooleanField(content, "lite"),
		presets: parsePresets(content),
		system,
		unattendedSudo: readBooleanField(content, "unattendedSudo"),
		username,
	};
}

/**
 * Lowercase a name and reduce it to a valid single-label hostname: every
 * character that is not [a-z0-9-] becomes a hyphen, with runs collapsed and
 * leading/trailing hyphens trimmed.
 */
export function sanitizeHostname(name: string): string {
	return name
		.toLowerCase()
		.replace(/['’`"._\s]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function readStringField(content: string, field: string): string {
	return content.match(new RegExp(`${field}\\s*=\\s*"([^"]+)"`))?.[1] ?? "";
}

/**
 * Returns an actionable error message when the account home directory cannot
 * satisfy home-manager, or null when it matches.
 *
 * home-manager resolves the user's home to /Users/<username> (macOS) or
 * /home/<username> (Linux). macOS Setup Assistant can create accounts whose
 * home directory differs from the short name (e.g. username "minione" with
 * home "/Users/mini01"), and such a mismatch aborts activation with a cryptic
 * error, so validate before building.
 */
export function homeDirectoryMismatch(
	system: string,
	username: string,
	homeDir: string | undefined,
): string | null {
	if (!username || !homeDir) return null;

	const expected = system.endsWith("darwin")
		? `/Users/${username}`
		: `/home/${username}`;

	if (homeDir === expected) return null;

	return `	$HOME (${homeDir}) does not match machine.nix username ${username} (expected home: ${expected})`;
}

function readBooleanField(content: string, field: string): boolean {
	return content.match(new RegExp(`${field}\\s*=\\s*(true|false)`))?.[1] ===
		"true";
}

function parsePresets(content: string): string[] {
	const body = content.match(/presets\s*=\s*\[([^\]]*)\]/s)?.[1] ?? "";
	return Array.from(body.matchAll(/"([^"]+)"/g), (match) => match[1]);
}

function printMachineConfig(config: MachineConfig, machinePath: string) {
	printInfo(`Reading machine configuration from: ${machinePath}`);
	printInfo("Configuration:");
	console.log(`  Username: ${config.username}`);
	console.log(`  System: ${config.system}`);
	console.log(`  Lite: ${config.lite}`);
	console.log(`  Desktop: ${config.isDesktop}`);
	console.log(`  Always On: ${config.alwaysOn}`);
	console.log(`  Unattended Sudo: ${config.unattendedSudo}`);
	if (config.presets.length > 0) {
		console.log(`  Presets: ${config.presets.join(", ")}`);
	}
	console.log("");
}

function prependBootstrapPath() {
	const home = process.env.HOME ?? "";
	const user = process.env.USER ?? "";
	const currentPath = process.env.PATH ?? "";
	const paths = [
		"/nix/var/nix/profiles/default/bin",
		"/run/current-system/sw/bin",
		`${home}/.nix-profile/bin`,
		// nix-darwin installs user packages here, not in ~/.nix-profile. Without
		// this a non-login SSH session cannot find tools like bun or nix itself.
		user ? `/etc/profiles/per-user/${user}/bin` : "",
		`${home}/.local/state/nix/profiles/home-manager/home-path/bin`,
		`${home}/.local/bin`,
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
		"/usr/sbin",
		"/sbin",
		...currentPath.split(":"),
	];
	process.env.PATH = Array.from(new Set(paths.filter(Boolean))).join(":");
}

async function isRootOnlyNix(): Promise<boolean> {
	if (process.platform !== "linux") return false;
	if (await exists("/run/systemd/system")) return false;
	if (await exists("/nix/var/nix/daemon-socket/socket")) return false;
	return process.getuid?.() !== 0;
}

/** Whether Nix is on PATH after bootstrapping; reports the error itself. */
async function ensureNixAvailable(): Promise<boolean> {
	const { success } = await runCommand(["nix", "--version"]);
	if (!success) {
		printError("nix not found after bootstrapping PATH");
		return false;
	}
	return true;
}

// Refresh interval for the sudo keepalive. It must stay well under the
// 15-minute `timestamp_timeout` nix-darwin configures (darwin.nix
// security.sudo.extraConfig) so the ticket never lapses mid-rebuild.
const SUDO_KEEPALIVE_INTERVAL_SECONDS = 5;

/**
 * Returns the shell loop that refreshes the sudo timestamp until the rebuild
 * process (`pid`) exits or the ticket becomes invalid.
 *
 * `sudo -nv` is non-interactive: it silently refreshes a valid ticket and
 * fails without prompting once the credentials are gone, so the loop can
 * never hang in the background waiting for input.
 */
export function sudoKeepaliveScript(pid: number): string {
	return `while kill -0 ${pid} 2>/dev/null && sudo -n true 2>/dev/null; do sleep ${SUDO_KEEPALIVE_INTERVAL_SECONDS}; done`;
}

/**
 * Authenticate sudo once and keep the cached credentials alive for the whole
 * rebuild.
 *
 * # Why This Exists
 *
 * nix-darwin's activation runs `brew bundle`, and brew resets the sudo
 * timestamp on every invocation (`sudo --reset-timestamp`), so any privileged
 * brew work re-prompts mid-activation. On headless machines that prompt can
 * hang until the terminal closes and then kills the entire rebuild. An upfront
 * `sudo -v` moves the prompt to a predictable moment before the long build,
 * and the keepalive keeps the ticket alive through long builds that would
 * otherwise outlive the 15-minute timestamp timeout and prompt again.
 *
 * Note: nothing but a password can re-cache credentials after brew's reset, so
 * the keepalive deliberately exits (without prompting) once the ticket is
 * invalidated. Prompting during privileged brew work is then unavoidable when
 * the Caskroom has drifted from the Brewfile (e.g. a manually installed cask).
 *
 * Returns the keepalive process, or null when there is nothing to keep alive
 * (non-macOS, authentication refused, or spawn failure).
 */
async function ensureSudoSession(): Promise<Bun.Subprocess | null> {
	if (process.platform !== "darwin") return null;

	// Test actual privilege instead of only the cached timestamp. With
	// `NOPASSWD: ALL` (unattendedSudo), `sudo -nv` reports "a password is
	// required" even though `sudo -n true` succeeds; testing -nv sent headless
	// rebuilds into an interactive prompt that hangs when stdin is not a TTY.
	if (await commandSucceeds(["sudo", "-n", "true"])) {
		printInfo("sudo access already available");
	} else {
		if (!process.stdin.isTTY) {
			printError("sudo needs a password but stdin is not a terminal");
			printInfo(
				"Enable `unattendedSudo = true` in machine.nix for headless machines, or run the rebuild with a TTY.",
			);
			process.exit(1);
		}

		printInfo(
			"Authenticating sudo (one password prompt for the whole rebuild)",
		);
		const auth = await runCommand(["sudo", "-v"]);

		if (!auth.success) {
			printWarning(
				"sudo authentication failed; later steps may prompt for a password again",
			);
			return null;
		}
	}

	try {
		return Bun.spawn(["bash", "-c", sudoKeepaliveScript(process.pid)], {
			env: { ...process.env },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
	} catch {
		printWarning("Could not start the sudo keepalive");
		return null;
	}
}

/** Stop the keepalive so it does not outlive the rebuild. */
export function stopSudoKeepalive(keepalive: Bun.Subprocess | null) {
	try {
		keepalive?.kill();
	} catch {
		// The keepalive deliberately exits on its own once the sudo ticket is
		// invalidated (see ensureSudoSession). Nothing left to stop if it has
		// already terminated.
	}
}

async function maybeInstallOsUpdates(opts: RebuildOptions) {
	if (!opts.rebuildOs) return;

	if (process.platform !== "darwin") {
		printWarning("--rebuild-os is only supported on macOS");
		return;
	}

	printInfo("Installing macOS software updates (this may take a while)");
	// Absolute path + sanitized PATH: sudo resolves bare names through the
	// caller's PATH, where user-writable ~/.local/bin is prepended.
	await runCommand(
		["sudo", "/usr/sbin/softwareupdate", "--install", "--all"],
		{ env: privilegedPathEnv() },
	);
}

interface DeterminateVersions {
	current: string;
	latest: string;
}

interface DeterminateInstallation {
	current: string;
	latest: string | null;
}

/**
 * Repo-relative path of the tracked Determinate Nix version pin. The file is
 * part of the deployed `nix` group, so the checkout and `~/.config/nix` always
 * agree on the version a machine should run.
 */
export const DETERMINATE_NIX_VERSION_PATH =
	"Configs/nix/.config/nix/determinate-nix-version";

/** Absolute path of the Determinate Nix version pin for a checkout. */
export function determinateNixVersionPath(dotfilesDir: string): string {
	return join(dotfilesDir, DETERMINATE_NIX_VERSION_PATH);
}

/**
 * Normalize a pinned version (`v3.24.1` -> `3.24.1`). Only dotted numeric
 * versions are accepted so a malformed pin can never be passed to the
 * privileged upgrade command.
 */
export function normalizeDeterminateVersion(value: string): string | null {
	const trimmed = value.trim();
	const withoutPrefix = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
	return /^\d+(?:\.\d+)*$/.test(withoutPrefix) ? withoutPrefix : null;
}

/** Read the tracked pin, or null when the file does not exist. */
export async function readDeterminateNixPin(
	dotfilesDir: string,
): Promise<string | null> {
	const pinPath = determinateNixVersionPath(dotfilesDir);
	if (!await exists(pinPath, { isFile: true })) return null;

	const content = await readFile(pinPath, "utf8");
	const pinned = normalizeDeterminateVersion(content);
	if (!pinned) {
		throw new Error(
			`Invalid Determinate Nix version pin in ${pinPath}: ${
				JSON.stringify(content.trim())
			}`,
		);
	}

	return pinned;
}

async function writeDeterminateNixPin(dotfilesDir: string, version: string) {
	await writeFile(
		determinateNixVersionPath(dotfilesDir),
		`${version}\n`,
		"utf8",
	);
}

/**
 * Parse the installed version from `determinate-nixd version` output. The
 * client line is preferred because that is the binary on PATH; the daemon line
 * is a fallback for outputs that only report one side. Unlike
 * parseDeterminateVersions this does not require a "Latest version" line,
 * which is absent when the installation is already current.
 */
export function parseDeterminateCurrentVersion(
	output: string,
): string | null {
	const daemon = output.match(
		/^Determinate Nixd daemon version:\s*(\S+)$/m,
	)?.[1];
	const client = output.match(
		/^Determinate Nixd client version:\s*(\S+)$/m,
	)?.[1];
	return client ?? daemon ?? null;
}

/**
 * Parse `determinate-nixd version` output into the installed and latest
 * advertised versions.
 */
export function parseDeterminateVersions(
	output: string,
): DeterminateVersions | null {
	const current = parseDeterminateCurrentVersion(output);
	const latest = output.match(/^Latest version:\s*(\S+)$/m)?.[1];

	if (!current || !latest) return null;
	return { current, latest };
}

/** Compare dotted numeric versions: -1 when a < b, 0 when equal, 1 when a > b. */
export function compareDeterminateVersions(a: string, b: string): number {
	const partsA = a.split(".");
	const partsB = b.split(".");
	const length = Math.max(partsA.length, partsB.length);

	for (let i = 0; i < length; i++) {
		const numA = Number.parseInt(partsA[i] ?? "0", 10);
		const numB = Number.parseInt(partsB[i] ?? "0", 10);
		if (numA !== numB) return numA < numB ? -1 : 1;
	}

	return 0;
}

/**
 * Choose the version to install. `--update` advances the pin to the newest
 * version it can see; every other flow (notably `--latest`) keeps the version
 * already recorded in the repo.
 *
 * When the installation is already current, `determinate-nixd version` omits
 * its "Latest version" line, so the installed version is the update candidate.
 * Falling back to the pin there would downgrade a machine that got ahead of
 * the repo.
 */
export function determinateTargetVersion(
	pinned: string,
	installed: Pick<DeterminateInstallation, "current" | "latest">,
	update: boolean,
): string {
	if (!update) return pinned;

	const candidate = installed.latest ?? installed.current;
	const normalized = normalizeDeterminateVersion(candidate);
	if (!normalized) return pinned;

	return compareDeterminateVersions(normalized, pinned) > 0
		? normalized
		: pinned;
}

/**
 * Whether an interactive confirmation is required before changing the
 * installed Determinate Nix.
 *
 * `--latest` already expresses intent to align the machine with the tracked
 * pin, so it proceeds without asking. `--update` may advance the pin to a new
 * upstream release, and changing the user's Nix installation deserves a
 * confirmation unless the caller passed `--approve`.
 */
export function determinateUpgradeNeedsConfirmation(
	opts: { approve?: boolean; update?: boolean },
	current: string,
	target: string,
): boolean {
	return opts.update === true && opts.approve !== true && current !== target;
}

/** Query the live installation, or null on plain Nix/offline machines. */
async function queryDeterminateInstallation(): Promise<
	DeterminateInstallation | null
> {
	let output: string | undefined;
	try {
		const check = await runProcess(["determinate-nixd", "version"], {
			stderr: "ignore",
			stdout: "pipe",
			timeoutMs: REBUILD_TIMEOUTS.determinateVersionMs,
		});
		output = check.success && check.stdout.trim()
			? check.stdout
			: undefined;
	} catch {
		// determinate-nixd is not installed; not a Determinate Nix machine.
	}

	if (!output) return null;

	const current = parseDeterminateCurrentVersion(output);
	if (!current) return null;

	return {
		current,
		latest: parseDeterminateVersions(output)?.latest ?? null,
	};
}

/**
 * Align the machine's Determinate Nix with the version pinned in the repo.
 *
 * `dot rebuild --latest` pulls the pin from the updated checkout and installs
 * exactly that version, so unattended fleet rebuilds converge on a known Nix
 * instead of drifting to whatever Determinate advertises. `dot rebuild
 * --update` first advances the pin to the newest advertised release, then
 * installs it. Plain Nix installs and offline version checks are skipped with
 * a warning instead of blocking the rebuild.
 */
async function syncDeterminateNixVersion(
	context: RebuildContext,
	opts: RebuildOptions,
) {
	if (!opts.latest && !opts.update) return;

	let pinned: string | null;
	try {
		pinned = await readDeterminateNixPin(context.dotfilesDir);
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}

	if (!pinned) {
		printWarning(
			`No Determinate Nix version pin at ${DETERMINATE_NIX_VERSION_PATH}; skipping the version check`,
		);
		return;
	}

	const installation = await queryDeterminateInstallation();
	if (!installation) {
		printInfo(
			"determinate-nixd not found; skipping the pinned Determinate Nix check",
		);
		return;
	}

	const latest = installation.latest
		? normalizeDeterminateVersion(installation.latest)
		: null;
	const target = determinateTargetVersion(
		pinned,
		installation,
		opts.update === true,
	);

	if (opts.update && latest && compareDeterminateVersions(latest, pinned) < 0) {
		printWarning(
			`Determinate Nix advertises ${latest}, older than the pinned ${pinned}; keeping the pin`,
		);
	}

	if (installation.current === target) {
		if (target !== pinned) {
			await writeDeterminateNixPin(context.dotfilesDir, target);
			printSuccess(
				`Updated Determinate Nix pin ${pinned} -> ${target} (already installed)`,
			);
		} else {
			printSuccess(`Determinate Nix ${target} matches the tracked pin`);
		}
		return;
	}

	if (
		determinateUpgradeNeedsConfirmation(
			opts,
			installation.current,
			target,
		)
	) {
		if (!canPrompt()) {
			printWarning(
				`Determinate Nix ${target} is available, but this session is not interactive; keeping ${installation.current}. Re-run with --approve to install it.`,
			);
			return;
		}

		printInfo(
			`Determinate Nix version change available: ${installation.current} -> ${target}`,
		);
		if (!await promptYesNo(`Install Determinate Nix ${target} now?`)) {
			printWarning(
				`Skipped Determinate Nix ${target}; staying on ${installation.current}`,
			);
			return;
		}
	}

	printInfo(
		`Aligning Determinate Nix with the tracked pin: ${installation.current} -> ${target}`,
	);
	// sudo is already cached by ensureSudoSession on macOS; on Linux this may
	// prompt once for the password. Sanitized PATH keeps the privileged
	// lookup inside root-owned bin directories.
	const upgrade = await runProcess(
		["sudo", "determinate-nixd", "upgrade", "--version", `v${target}`],
		{
			env: privilegedPathEnv(),
			timeoutMs: REBUILD_TIMEOUTS.determinateUpgradeMs,
		},
	);
	if (!upgrade.success) {
		printError(
			upgrade.timedOut
				? `Installing Determinate Nix ${target} timed out after ${
					REBUILD_TIMEOUTS.determinateUpgradeMs / 1000
				}s`
				: `Failed to install Determinate Nix ${target} (exit code ${upgrade.code})`,
		);
		process.exit(upgrade.code || 1);
	}

	const installed = await queryDeterminateInstallation();
	if (installed?.current !== target) {
		printError(
			`Determinate Nix version check failed after install: expected ${target}, found ${
				installed?.current ?? "unknown"
			}`,
		);
		process.exit(1);
	}

	if (target !== pinned) {
		await writeDeterminateNixPin(context.dotfilesDir, target);
		printSuccess(`Updated Determinate Nix pin ${pinned} -> ${target}`);
	}
	printSuccess(`Determinate Nix ${target} is installed`);
}

async function maybeUpdateFlake(context: RebuildContext, opts: RebuildOptions) {
	if (!opts.update) return;

	printInfo("Updating flake inputs");
	const updateCommand = withSudoIfNeeded(context, [
		"nix",
		"flake",
		"update",
		"--flake",
		context.flakeDir,
	]);
	const update = await runProcess(updateCommand.args, {
		cwd: context.dotfilesDir,
		env: nixEnv(context),
		timeoutMs: REBUILD_TIMEOUTS.flakeUpdateMs,
	});

	if (update.success) {
		printSuccess("Flake lock updated");
	} else if (update.timedOut) {
		printWarning(
			`Flake update timed out after ${
				REBUILD_TIMEOUTS.flakeUpdateMs / 1000
			}s (continuing)`,
		);
	} else {
		printWarning("Flake update failed (continuing)");
	}

	await maybeUpdatePnpmGlobals();
	// pnpm 12 records pending build-script and skill permissions during the
	// install above. Settle them before the activation sync so a rebuild does
	// not end with packages still awaiting approval.
	await settlePendingPnpmPermissions(opts);
	await updateManagedAgentSkills(context);
	await maybeUpdateBrew(opts);
}

async function updateManagedAgentSkills(context: RebuildContext) {
	const sources = [
		PSTACK_SOURCE,
		MDT_SOURCE,
		MATT_POCOCK_SOURCE,
		MONOCHANGE_SOURCE,
		PATROL_SOURCE,
		SECURITY_AUDIT_SOURCE,
		PINA_SOURCE,
		SLOPPER_SOURCE,
	];
	const conflicts = findManagedSkillConflicts(sources);

	if (conflicts.length > 0) {
		for (const conflict of conflicts) {
			printError(`Managed agent skill name conflict: ${conflict}`);
		}
		process.exit(1);
	}

	// Collections the user toggled off still sync (so their files stay current
	// in the repo) but are not expected in the deployed harness directories.
	const selections = await readSkillSelections(context.dotfilesDir);

	if (selections.disabledCollections.length > 0) {
		printInfo(
			`Disabled skill collections (not deployed): ${
				selections.disabledCollections.join(", ")
			}`,
		);
	}

	printInfo("Updating managed external agent skills");

	try {
		const pstack = await syncPstackSkills(context.dotfilesDir);
		printSuccess(
			`Updated ${pstack.skillCount} P-Stack skills at ${
				pstack.resolvedSha.slice(0, 12)
			}`,
		);

		const mattPocock = await syncMattPocockSkills(context.dotfilesDir);
		printSuccess(
			`Updated ${mattPocock.skillCount} Matt Pocock skills at ${
				mattPocock.resolvedSha.slice(0, 12)
			}`,
		);

		const patrol = await syncPatrolSkills(context.dotfilesDir);
		printSuccess(
			`Updated ${patrol.skillCount} Patrol skills at ${
				patrol.resolvedSha.slice(0, 12)
			}`,
		);

		const securityAudit = await syncSecurityAuditSkills(context.dotfilesDir);
		printSuccess(
			`Updated ${securityAudit.skillCount} Cloudflare security-audit skill at ${
				securityAudit.resolvedSha.slice(0, 12)
			}`,
		);

		const mdt = await syncMdtSkills(context.dotfilesDir);
		printSuccess(
			`Updated ${mdt.skillCount} mdt skill at ${mdt.resolvedRef} (${
				mdt.resolvedSha.slice(0, 12)
			})`,
		);

		const monochange = await syncMonochangeSkills(context.dotfilesDir);
		printSuccess(
			`Updated ${monochange.skillCount} monochange skill at ${monochange.resolvedRef} (${
				monochange.resolvedSha.slice(0, 12)
			})`,
		);

		const pina = await syncPinaSkills(context.dotfilesDir);
		printSuccess(
			`Updated ${pina.skillCount} pina skill at ${pina.resolvedRef} (${
				pina.resolvedSha.slice(0, 12)
			})`,
		);

		const slopper = await syncSlopperSkills(context.dotfilesDir);
		printSuccess(
			`Updated ${slopper.skillCount} Slopper skill at ${slopper.resolvedRef} (${
				slopper.resolvedSha.slice(0, 12)
			})`,
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		printError(`Managed agent skill update failed: ${message}`);
		process.exit(1);
	}

	// Regenerate the derived hook list after the syncs so it records what
	// upstream ships now: when a collection gains or loses a skill, the deploy
	// hook needs the updated names or a new skill would leak into the harness
	// dirs and a removed one would keep its links. Reading the manifests here
	// (rather than the static lists) is what makes a discovery collection safe
	// to disable while upstream keeps adding skills.
	await writeSkillSelections(context.dotfilesDir, selections);
	const skipSkills = await disabledSkillNames(
		selections,
		context.dotfilesDir,
	);

	printInfo("Deploying updated agent skill symlinks");
	const homeDir = process.env.HOME ?? process.env.USERPROFILE;
	if (!homeDir) {
		printError("Managed skill deployment failed: home directory is unknown");
		process.exit(1);
	}

	// Tuckr's linker skips existing destinations, so a managed skill that moved
	// inside the repo leaves its old deployed links dangling forever and the
	// verification below would report them "missing" on every run. Prune them
	// first so the deploy recreates them at the current location.
	const prunedLinks = await repairAgentSkillDeployment(homeDir);
	if (prunedLinks.length > 0) {
		printInfo(
			`Pruned ${prunedLinks.length} stale managed skill link(s)`,
		);
	}

	// --only-files makes tuckr create missing parent directories, which its
	// default mode does not: a freshly synced skill's new subdirectories and
	// the stripped directories of disabled skills would otherwise fail the
	// whole link pass with per-file errors.
	const deployment = await runCommand(
		["tuckr", "set", "--only-files", "agents"],
		{
			cwd: context.dotfilesDir,
		},
	);
	const deploymentIssues = [
		...(await verifyPstackSkillDeployment(context.dotfilesDir, homeDir, {
			skipSkills,
		})).map((issue) => `P-Stack: ${issue}`),
		...(await verifyMdtSkillDeployment(context.dotfilesDir, homeDir, {
			skipSkills,
		})).map((issue) => `mdt: ${issue}`),
		...(await verifyMattPocockSkillDeployment(
			context.dotfilesDir,
			homeDir,
			{ skipSkills },
		)).map((issue) => `Matt Pocock: ${issue}`),
		...(await verifyMonochangeSkillDeployment(
			context.dotfilesDir,
			homeDir,
			{ skipSkills },
		)).map((issue) => `monochange: ${issue}`),
		...(await verifyPatrolSkillDeployment(
			context.dotfilesDir,
			homeDir,
			{ skipSkills },
		)).map((issue) => `Patrol: ${issue}`),
		...(await verifySecurityAuditSkillDeployment(
			context.dotfilesDir,
			homeDir,
			{ skipSkills },
		)).map((issue) => `security-audit: ${issue}`),
		...(await verifyPinaSkillDeployment(context.dotfilesDir, homeDir, {
			skipSkills,
		})).map((issue) => `pina: ${issue}`),
		...(await verifySlopperSkillDeployment(context.dotfilesDir, homeDir, {
			skipSkills,
		})).map((issue) => `Slopper: ${issue}`),
	];
	if (deploymentIssues.length > 0) {
		for (const issue of deploymentIssues) {
			printError(`Managed skill deployment verification failed: ${issue}`);
		}
		process.exit(1);
	}
	if (!deployment.success) {
		printWarning(
			`Tuckr reported exit ${deployment.code}, but every managed agent skill file was deployed and verified`,
		);
	}
	printSuccess("Updated agent skill symlinks deployed");
}

async function maybeUpdatePnpmGlobals() {
	const found = await commandSucceeds([
		"bash",
		"-lc",
		"command -v pnpm:global:update",
	]);
	if (!found) {
		printWarning(
			"pnpm:global:update not found, skipping managed pnpm global dependency update",
		);
		return;
	}

	printInfo("Updating managed pnpm global dependencies");
	const result = await runProcess(["bash", "-lc", "pnpm:global:update"], {
		timeoutMs: REBUILD_TIMEOUTS.pnpmGlobalUpdateMs,
	});
	if (result.success) {
		printSuccess("Managed pnpm global dependencies updated");
	} else if (result.timedOut) {
		printWarning(
			`Managed pnpm global update timed out after ${
				REBUILD_TIMEOUTS.pnpmGlobalUpdateMs / 1000
			}s (continuing)`,
		);
	} else {
		printWarning("Managed pnpm global update failed (continuing)");
	}
}

/**
 * Approve pnpm 12 permissions the managed global project is waiting on.
 *
 * pnpm only exposes pending build scripts and skills from an installed
 * `node_modules`, so this inspects the runtime project. Approving writes into
 * the symlinked `pnpm-workspace.yaml` (repo-tracked `allowBuilds` and
 * `permissions`), then re-syncs so newly approved scripts and skill links are
 * applied instead of merely recorded. `--approve` answers yes; otherwise an
 * interactive run asks once and an unattended run leaves the decision for a
 * later invocation.
 */
async function settlePendingPnpmPermissions(
	opts: RebuildOptions,
): Promise<void> {
	const { runtimeDir, sourceDir } = pnpmGlobalDirs();
	if (!await exists(join(runtimeDir, "node_modules"), { isDirectory: true })) {
		return;
	}

	const pnpm = await findExecutable("pnpm");
	if (!pnpm) return;

	const pending = await listPendingPnpmPermissions(pnpm, runtimeDir);
	if (pending === null) {
		printWarning("Could not read pending pnpm package permissions");
		return;
	}
	if (pending.length === 0) return;

	printWarning("pnpm packages awaiting approval:");
	for (const entry of pending) {
		console.log(`    ${formatPendingPnpmPermission(entry)}`);
	}

	if (!opts.approve) {
		if (!canPrompt()) {
			printInfo(
				"This session is not interactive; leaving them unapproved. Re-run with --approve to approve them.",
			);
			return;
		}

		if (
			!await promptYesNo("Approve these package permissions now?")
		) {
			printInfo(
				"Leaving them unapproved; their build scripts and agent skills stay disabled.",
			);
			return;
		}
	}

	printInfo("Approving pending pnpm package permissions");
	if (!await approveAllPnpmPermissions(pnpm, runtimeDir)) {
		printWarning("Approving pnpm package permissions failed");
		return;
	}

	// pnpm replaces the runtime workspace symlink when it writes approvals.
	// Copy the approved manifest back to the tracked source before the sync
	// recreates the symlink, otherwise the approval is discarded.
	if (!await persistApprovedPnpmWorkspace(runtimeDir, sourceDir)) {
		printWarning(
			"Approved permissions in the runtime project, but could not persist them to the tracked pnpm workspace",
		);
		return;
	}

	printInfo("Re-syncing managed pnpm global packages");
	const sync = await runCommand(["bash", "-lc", "pnpm:global:sync"]);
	if (!sync.success) {
		printWarning("Managed pnpm global re-sync after approval failed");
		return;
	}

	const remaining = await listPendingPnpmPermissions(pnpm, runtimeDir);
	if (remaining === null) {
		printWarning("Could not verify the pnpm approval after re-syncing");
		return;
	}
	if (remaining.length > 0) {
		printWarning(
			`pnpm still reports pending permissions: ${
				remaining.map((entry) => entry.package).join(", ")
			}`,
		);
		return;
	}

	printSuccess(
		`Approved pnpm package permissions: ${
			pending.map((entry) => entry.package).join(", ")
		}`,
	);
}

async function maybeUpdateBrew(opts: RebuildOptions) {
	if (!opts.brew) return;

	if (process.platform !== "darwin") {
		printError("--brew is only supported on macOS");
		process.exit(1);
	}

	const found = await commandSucceeds(["bash", "-lc", "command -v brew"]);
	if (!found) {
		printWarning("brew not found, skipping Homebrew cask update");
		return;
	}

	printInfo("Updating Homebrew casks with --greedy (slow)");
	const result = await runProcess(["brew", "upgrade", "--cask", "--greedy"], {
		timeoutMs: REBUILD_TIMEOUTS.brewUpgradeMs,
	});
	if (result.success) {
		printSuccess("Homebrew casks updated");
	} else if (result.timedOut) {
		printWarning(
			`Homebrew cask upgrade timed out after ${
				REBUILD_TIMEOUTS.brewUpgradeMs / 1000
			}s (continuing)`,
		);
	} else {
		printWarning("Homebrew cask upgrade failed (continuing)");
	}
}

/** Files the rebuild --update flow can change and that --commit commits. */
export const UPDATE_COMMIT_PATHS = [
	"Configs/nix/.config/nix/flake.lock",
	DETERMINATE_NIX_VERSION_PATH,
	"Configs/agents/.agents/skills",
	"Configs/pnpm/.config/pnpm-global",
];

const UPDATE_COMMIT_MESSAGE = "chore: sync updates from dot rebuild --update";

/**
 * Commit the files the rebuild --update flow can change (flake.lock, the
 * Determinate Nix pin, managed agent skills, pnpm globals). Scoped strictly to
 * those paths so unrelated work in the repo — staged or not — is never swept
 * into the commit. Returns true when a commit was created.
 */
export async function commitRebuildChanges(
	dotfilesDir: string,
): Promise<boolean> {
	const status = await runCommand(
		["git", "status", "--porcelain", "--", ...UPDATE_COMMIT_PATHS],
		{ cwd: dotfilesDir, stdout: "piped" },
	);

	if (!status.success) {
		printWarning(
			`git status failed (exit ${status.code}); skipping the update commit`,
		);
		return false;
	}

	if ((status.stdout ?? "").trim() === "") {
		printInfo("No update files to commit");
		return false;
	}

	printInfo("Committing updated files");
	const add = await runCommand(
		["git", "add", "--", ...UPDATE_COMMIT_PATHS],
		{ cwd: dotfilesDir, stdout: "piped" },
	);
	if (!add.success) {
		printWarning(
			`git add failed (exit code ${add.code}); skipping the update commit`,
		);
		return false;
	}

	const commit = await runCommand(
		[
			"git",
			"commit",
			"-m",
			UPDATE_COMMIT_MESSAGE,
			"--",
			...UPDATE_COMMIT_PATHS,
		],
		{ cwd: dotfilesDir, stdout: "piped" },
	);
	if (!commit.success) {
		printWarning(`git commit failed (exit code ${commit.code})`);
		return false;
	}

	const sha = await runCommand(["git", "rev-parse", "--short", "HEAD"], {
		cwd: dotfilesDir,
		stdout: "piped",
	});
	const shortSha = (sha.stdout ?? "").trim();
	printSuccess(
		`Committed updated files as ${shortSha} — run git push to publish`,
	);
	return true;
}

async function maybeCommitRebuildChanges(
	context: RebuildContext,
	opts: RebuildOptions,
) {
	if (!opts.commit) return;
	await commitRebuildChanges(context.dotfilesDir);
}

/**
 * Scripts deleted from the repo whose symlinks tuckr deployed to
 * `~/.local/bin`. Only setup redeploys the scripts group, so nothing else
 * would ever prune them and the dead links would keep shadowing the command
 * name. Removes a link only when it is a symlink whose target no longer
 * resolves — real files and working links are never touched.
 */
export async function cleanupRemovedScripts(home?: string): Promise<number> {
	const removed = [
		"rebuild", // Replaced by `dot rebuild`
		"tuckr:reload", // Replaced by `dot reload`
	];
	const homeDir = home ?? process.env.HOME;
	if (!homeDir) return 0;

	let count = 0;
	for (const name of removed) {
		const path = `${homeDir}/.local/bin/${name}`;
		try {
			const stat = await lstat(path);
			if (!stat.isSymbolicLink()) continue;
			try {
				await realpath(path); // Resolves fine; the link still works.
				continue;
			} catch {
				await unlink(path);
				printInfo(`Removed stale script symlink: ${path}`);
				count++;
			}
		} catch {
			// Nothing deployed at this path; nothing to clean up.
		}
	}
	return count;
}

async function maybeCheckFlake(
	context: RebuildContext,
	opts: RebuildOptions,
): Promise<StepOutcome> {
	if (opts.skipCheck) {
		printInfo("Skipping flake check (--skip-check)");
		return { detail: "--skip-check", status: "SKIPPED" };
	}

	printInfo("Checking flake configuration");
	const checkCommand = withSudoIfNeeded(context, [
		"nix",
		"flake",
		"check",
		context.flakeDir,
		"--impure",
	]);
	const result = await runProcess(checkCommand.args, {
		cwd: context.dotfilesDir,
		env: nixEnv(context),
		timeoutMs: REBUILD_TIMEOUTS.flakeCheckMs,
	});

	if (result.timedOut) {
		const detail = `timed out after ${REBUILD_TIMEOUTS.flakeCheckMs / 1000}s`;
		printError(`Flake check ${detail}`);
		return { code: 1, detail, status: "FAILED" };
	}
	if (!result.success) {
		const detail = `exit ${result.code}`;
		printError(
			`Flake check failed with exit code ${result.code}: ${
				formatCommand(checkCommand.args)
			}`,
		);
		return { code: result.code || 1, detail, status: "FAILED" };
	}

	return { status: "OK" };
}

interface BuildExecutionBase {
	detail: string;
	code: number;
	timedOut: boolean;
	logPath: string;
}

/** Build outcome; an OK build always carries the store path it produced. */
export type BuildExecutionResult =
	& BuildExecutionBase
	& (
		| { outputPath: string; status: "OK" }
		| { outputPath: null; status: "FAILED" }
	);

/** Options for building a configuration without activating it. */
export interface BuildExecutionOptions {
	platform: NodeJS.Platform;
	/** Command prefix that invokes `nh` (absolute path, or `nix run ... --`). */
	nh: string[];
	flakeDir: string;
	dotfilesDir: string;
	machineConfig: Pick<MachineConfig, "system" | "username">;
	outputLink: string;
	/** Nix environment plus platform-specific HOME/USER values. */
	extraEnv: Record<string, string>;
	/** Override the build budget (tests use a small value). */
	timeoutMs?: number;
	/** Total build attempts, including the first. */
	attempts?: number;
}

/** Options for activating a previously built store path. */
export interface ActivationExecutionOptions {
	platform: NodeJS.Platform;
	dotfilesDir: string;
	outputPath: string;
	extraEnv: Record<string, string>;
	/** Root-only Nix hosts need sudo for the home-manager activation. */
	rootOnlyNix: boolean;
	/** Override privilege wrapping. Tests run without sudo. */
	privileged?: boolean;
	/** Path to nix-env used for the macOS system profile (tests). */
	nixEnvPath?: string;
	/** Activation script override (tests). */
	activatePath?: string;
}

/** Activation outcome; activation is never retried. */
export interface ActivationExecutionResult {
	status: "OK" | "FAILED";
	detail: string;
	code: number;
}

/** The `nh ... build` argv for a platform, without any sudo wrapper. */
export function nhBuildArgs(options: {
	platform: NodeJS.Platform;
	nh: string[];
	flakeDir: string;
	machineConfig: Pick<MachineConfig, "system" | "username">;
	outputLink: string;
}): string[] {
	if (options.platform === "darwin") {
		return [
			...options.nh,
			"darwin",
			"build",
			options.flakeDir,
			"-H",
			"default",
			"--impure",
			"-o",
			options.outputLink,
		];
	}
	return [
		...options.nh,
		"home",
		"build",
		options.flakeDir,
		"-c",
		`${options.machineConfig.username}@${options.machineConfig.system}`,
		"--impure",
		"-o",
		options.outputLink,
	];
}

/** Root-owned nix-darwin system profile. */
export const DARWIN_SYSTEM_PROFILE = "/nix/var/nix/profiles/system";

/**
 * Commands that activate one already-built store path, in order.
 *
 * `nh darwin switch <store-path>` cannot be used: nh 4.5.2 rejects
 * `Installable::Store` in `toplevel_for` ("Nix doesn't support nix store
 * installables") even though its help advertises a store path. These commands
 * are exactly what `darwin-rebuild switch` and nh's own activation do after
 * building: point the system profile at the path, then run its `activate`
 * script once. Home-manager has no separate profile step because its
 * activation script installs the generation itself, matching nh home switch.
 */
export function activationCommands(options: {
	platform: NodeJS.Platform;
	outputPath: string;
	/** Whether the commands need sudo (macOS always; root-only Linux). */
	privileged: boolean;
	nixEnvPath?: string;
	/** Activation script override for tests. */
	activatePath?: string;
}): string[][] {
	const sudo = options.privileged ? ["sudo"] : [];
	const activate = options.activatePath ?? join(options.outputPath, "activate");

	if (options.platform === "darwin") {
		return [
			[
				...sudo,
				options.nixEnvPath ?? "nix-env",
				"--profile",
				DARWIN_SYSTEM_PROFILE,
				"--set",
				options.outputPath,
			],
			[...sudo, activate],
		];
	}

	return [[...sudo, activate]];
}

/**
 * Build the configuration into a rooted out-link and return the store path.
 *
 * Build-only retries stay here: a check-phase failure is retried with
 * `DOT_DISABLE_CHECKS_PKGS` set so one flaky upstream test cannot block an
 * upgrade, while fixed-output hash mismatches are never retried (disabling a
 * check phase cannot fix a wrong hash). A timed-out or failed build returns
 * FAILED with no output path, which keeps activation unreachable.
 */
export async function buildConfiguration(
	options: BuildExecutionOptions,
): Promise<BuildExecutionResult> {
	const disabled = new Set<string>();
	const attempts = options.attempts ?? MAX_REBUILD_ATTEMPTS;
	const timeoutMs = options.timeoutMs ?? REBUILD_TIMEOUTS.buildMs;
	let lastLogPath = "";

	for (let attempt = 1; attempt <= attempts; attempt++) {
		const result = await runBuildAttempt(options, disabled, timeoutMs);
		lastLogPath = result.logPath;

		if (result.timedOut) {
			printError(
				`Build timed out after ${timeoutMs / 1000}s; activation skipped. Build log: ${result.logPath}`,
			);
			return {
				code: result.code || 1,
				detail: `timed out after ${timeoutMs / 1000}s`,
				logPath: result.logPath,
				outputPath: null,
				status: "FAILED",
				timedOut: true,
			};
		}

		if (result.success) {
			const outputPath = await readBuildOutput(options.outputLink);
			if (!outputPath) {
				printError(
					`Build finished without a /nix/store out-link at ${options.outputLink}`,
				);
				return {
					code: 1,
					detail: `no /nix/store out-link at ${options.outputLink}`,
					logPath: result.logPath,
					outputPath: null,
					status: "FAILED",
					timedOut: false,
				};
			}

			if (disabled.size > 0) {
				printWarning(
					`Build succeeded after disabling the check phase for: ${
						[...disabled].join(", ")
					}`,
				);
				printWarning(
					"These upstream tests fail in the Nix sandbox. Add a permanent workaround in darwinWorkaroundsOverlay (Configs/nix/.config/nix/flake.nix) so future rebuilds succeed on the first try. See the existing direnv/nushell entries as a template.",
				);
				printWarning(`Full build log retained at: ${result.logPath}`);
			} else {
				await unlink(result.logPath).catch(() => {});
			}

			return {
				code: 0,
				detail: `built ${outputPath}`,
				logPath: result.logPath,
				outputPath,
				status: "OK",
				timedOut: false,
			};
		}

		const log = await readFile(result.logPath, "utf8").catch(() => "");

		if (isFixedOutputMismatch(log)) {
			printError(
				`Build failed on a fixed-output hash mismatch (not retried). Build log: ${result.logPath}`,
			);
			return {
				code: result.code || 1,
				detail: "fixed-output hash mismatch (not retried)",
				logPath: result.logPath,
				outputPath: null,
				status: "FAILED",
				timedOut: false,
			};
		}

		const failedPackages = extractFailedPackageNames(log);
		const isCheckFailure = CHECK_FAILURE_MARKERS.some((marker) =>
			log.includes(marker)
		);

		if (!isCheckFailure || failedPackages.length === 0) {
			printError(
				`Build failed (not a recoverable check-phase failure). Build log: ${result.logPath}`,
			);
			return {
				code: result.code || 1,
				detail: `build failed (exit ${result.code})`,
				logPath: result.logPath,
				outputPath: null,
				status: "FAILED",
				timedOut: false,
			};
		}

		const newlyDiscovered = failedPackages.filter((name) =>
			!disabled.has(name)
		);
		if (newlyDiscovered.length === 0) {
			printError(
				`Build still failing after disabling checks for ${
					[...disabled].join(", ")
				}. Build log: ${result.logPath}`,
			);
			return {
				code: result.code || 1,
				detail: `check-phase failure persisted for ${
					[...disabled].join(", ")
				}`,
				logPath: result.logPath,
				outputPath: null,
				status: "FAILED",
				timedOut: false,
			};
		}

		for (const name of newlyDiscovered) disabled.add(name);
		printWarning(
			`Attempt ${attempt} hit upstream check-phase failures. Retrying with checks disabled for: ${
				[...disabled].join(", ")
			}`,
		);
	}

	printError(
		`Build failed after ${attempts} attempts. Build log: ${lastLogPath}`,
	);
	return {
		code: 1,
		detail: `build failed after ${attempts} attempts`,
		logPath: lastLogPath,
		outputPath: null,
		status: "FAILED",
		timedOut: false,
	};
}

/**
 * Activate one already-built store path exactly once.
 *
 * No retry and no timeout: a half-interrupted switch is worse than a clear
 * failure, and a build that finished is already a known-good store path.
 * macOS sets the system profile before running `activate`, mirroring
 * darwin-rebuild; Linux runs the home-manager activation script once.
 */
export async function activateConfiguration(
	options: ActivationExecutionOptions,
): Promise<ActivationExecutionResult> {
	const privileged = options.privileged ??
		(options.platform === "darwin" || options.rootOnlyNix);
	const commands = activationCommands({
		activatePath: options.activatePath,
		nixEnvPath: options.nixEnvPath,
		outputPath: options.outputPath,
		platform: options.platform,
		privileged,
	});

	printInfo(`Activating ${options.outputPath}`);
	for (const command of commands) {
		const result = await runProcess(command, {
			cwd: options.dotfilesDir,
			env: options.extraEnv,
		});
		if (!result.success) {
			printError(
				`Activation failed with exit code ${result.code}: ${
					formatCommand(command)
				}`,
			);
			return {
				code: result.code || 1,
				detail: `activation failed (exit ${result.code})`,
				status: "FAILED",
			};
		}
	}

	return {
		code: 0,
		detail: `activated ${options.outputPath}`,
		status: "OK",
	};
}

/** Build, then activate exactly the store path the build produced. */
async function runRebuild(
	context: RebuildContext,
	config: MachineConfig,
	report: RebuildReporter,
): Promise<void> {
	const darwin = process.platform === "darwin";
	const outputLink = rebuildOutputLinkPath();
	await ensureDir(dirname(outputLink));
	report.setOutputPath(outputLink);

	const nh = await nhCommand([]);
	const extraEnv = darwin ? nixEnv(context) : {
		...nixEnv(context),
		HOME: process.env.HOME ?? "",
		USER: config.username,
	};

	printInfo(
		`Building ${
			darwin ? "nix-darwin" : "home-manager"
		} configuration with nh (no activation yet)`,
	);
	const buildStartedAt = performance.now();
	const build = await buildConfiguration({
		dotfilesDir: context.dotfilesDir,
		extraEnv,
		flakeDir: context.flakeDir,
		machineConfig: config,
		nh,
		outputLink,
		platform: process.platform,
	});
	report.record(
		"build",
		build.status,
		performance.now() - buildStartedAt,
		build.detail,
	);

	if (build.status === "FAILED") {
		report.setActivation({
			detail: "build failed",
			generation: null,
			path: null,
			status: "SKIPPED",
		});
		printError(`Configuration build failed; nothing was activated.`);
		return await finishAndExit(report, build.code || 1);
	}

	const activationStartedAt = performance.now();
	const activation = await activateConfiguration({
		dotfilesDir: context.dotfilesDir,
		extraEnv,
		nixEnvPath: await resolveCommandPath("nix-env"),
		outputPath: build.outputPath,
		platform: process.platform,
		rootOnlyNix: context.rootOnlyNix,
	});
	report.record(
		"activate",
		activation.status,
		performance.now() - activationStartedAt,
		activation.detail,
	);

	const generation = await currentGeneration(darwin);
	if (activation.status === "FAILED") {
		report.setActivation({
			detail: activation.detail,
			generation,
			path: build.outputPath,
			status: "FAILED",
		});
		printError(
			`Activation failed after the build succeeded; the previous generation is still active.`,
		);
		return await finishAndExit(report, activation.code || 1);
	}

	report.setActivation({
		detail: activation.detail,
		generation,
		path: build.outputPath,
		status: "OK",
	});
	printSuccess("Configuration rebuilt successfully");
	printInfo(
		darwin
			? "Both system (darwin) and user (home-manager) configurations have been updated."
			: "Home-manager configuration has been updated.",
	);
}

/** Read the out-link and accept only a `/nix/store` target. */
async function readBuildOutput(outputLink: string): Promise<string | null> {
	try {
		const target = await readlink(outputLink);
		return target.startsWith("/nix/store/") ? target : null;
	} catch {
		return null;
	}
}

/** The active generation link target after activation, best effort. */
async function currentGeneration(darwin: boolean): Promise<string | null> {
	const link = darwin
		? "/run/current-system"
		: join(
			process.env.HOME ?? "",
			".local/state/nix/profiles/home-manager",
		);
	return await captureCommand(["readlink", link], process.cwd()) || null;
}

// Upper bound on how many times the build is retried while progressively
// disabling upstream check phases. Activation is never part of this loop.
const MAX_REBUILD_ATTEMPTS = 3;

// Markers that indicate a derivation failed inside its check phase (test
// suite) rather than the build/compile phase. Only check-phase failures are
// auto-recoverable by disabling checks.
const CHECK_FAILURE_MARKERS = [
	"test result: FAILED",
	"error: test failed",
	"panicked at",
	"--- FAIL",
	"FAIL:",
	"make: *** [check",
	"checkPhase failed",
];

// A fixed-output derivation produced a different hash than its definition
// expects. Disabling check phases cannot fix this, so it is never retried:
// retrying just burns another multi-hour build.
const FIXED_OUTPUT_FAILURE_MARKERS = [
	"hash mismatch in fixed-output derivation",
	"fixed-output derivation produced path",
	"has wrong hash",
];

// Drv-name fragments that belong to nix-darwin / home-manager activation
// plumbing rather than real nixpkgs packages. Disabling checks on these is
// pointless, so they are excluded from the DOT_DISABLE_CHECKS_PKGS set.
const NON_PACKAGE_HINTS = [
	"home-manager",
	"activation",
	"darwin-system",
	"user-environment",
	"hm_",
];

/** Whether a failed build log describes an unrecoverable FOD hash mismatch. */
export function isFixedOutputMismatch(log: string): boolean {
	return FIXED_OUTPUT_FAILURE_MARKERS.some((marker) => log.includes(marker));
}

async function createTempLogFile(): Promise<string> {
	const logPath = join(tmpdir(), `dot-rebuild-${crypto.randomUUID()}.log`);
	const handle = await open(logPath, "wx", 0o600);
	await handle.close();
	return logPath;
}

/**
 * Run one build attempt, streaming output live while teeing it into a temp
 * log. The whole pipeline runs in a detached process group so the wall-clock
 * budget can terminate `nh` and every child it started.
 */
async function runBuildAttempt(
	options: BuildExecutionOptions,
	disabled: Set<string>,
	timeoutMs: number,
): Promise<{
	success: boolean;
	code: number;
	logPath: string;
	timedOut: boolean;
}> {
	const logPath = await createTempLogFile();
	const args = nhBuildArgs({
		flakeDir: options.flakeDir,
		machineConfig: options.machineConfig,
		nh: options.nh,
		outputLink: options.outputLink,
		platform: options.platform,
	});
	const inner = shellCommand(args);
	const prelude = options.platform === "darwin" ? "ulimit -n 10240; " : "";
	const wrapped = `${prelude}set -o pipefail; ${inner} 2>&1 | tee ${
		shellQuote(logPath)
	}`;
	const result = await runProcess(["bash", "-lc", wrapped], {
		cwd: options.dotfilesDir,
		env: {
			...options.extraEnv,
			DOT_DISABLE_CHECKS_PKGS: [...disabled].join(" "),
		},
		timeoutMs,
	});
	return {
		code: result.code,
		logPath,
		success: result.success,
		timedOut: result.timedOut,
	};
}

function extractFailedPackageNames(log: string): string[] {
	const names = new Set<string>();
	// Match `/nix/store/<hash>-<name>-<version>.drv` on lines reporting a
	// build failure. `<name>` is greedy so multi-hyphen package names (e.g.
	// `kubernetes-helm`) are captured whole; the version is the trailing
	// hyphen-separated segment that starts with a digit.
	const drvNamePattern = /\/nix\/store\/[0-9a-z]+-(.+)-v?\d[^"'\s]*?\.drv/i;

	for (const line of log.split(/\r?\n/)) {
		if (!/cannot build/i.test(line)) continue;
		const match = line.match(drvNamePattern);
		if (match && match[1]) names.add(match[1]);
	}

	return [...names].filter((name) =>
		!NON_PACKAGE_HINTS.some((hint) => name.includes(hint))
	);
}

async function nhCommand(args: string[]): Promise<string[]> {
	if (await commandSucceeds(["bash", "-lc", "command -v nh"])) {
		// Absolute path: rebuilds run `sudo nh` on root-only-Nix Linux, and
		// sudo resolves bare names through the caller's PATH where
		// user-writable bin directories are prepended.
		return [await resolveCommandPath("nh"), ...args];
	}

	printInfo("nh not found, using nix run nixpkgs#nh for first-time setup");
	return ["nix", "run", "nixpkgs#nh", "--", ...args];
}

function withSudoIfNeeded(
	context: RebuildContext,
	args: string[],
): CommandSpec {
	return { args: context.rootOnlyNix ? ["sudo", ...args] : args };
}

function nixEnv(context: RebuildContext): Record<string, string> {
	return {
		NIX_USER_CONFIG_DIR: context.nixConfigDir,
	};
}

function printPlan(
	context: RebuildContext,
	config: MachineConfig,
	opts: RebuildOptions,
) {
	const commands: CommandSpec[] = [];

	if (opts.update) {
		commands.push(
			withSudoIfNeeded(context, [
				"nix",
				"flake",
				"update",
				"--flake",
				context.flakeDir,
			]),
		);
	}

	if (!opts.skipCheck) {
		commands.push(
			withSudoIfNeeded(context, [
				"nix",
				"flake",
				"check",
				context.flakeDir,
				"--impure",
			]),
		);
	}

	if (process.platform === "darwin") {
		commands.push({
			args: [
				"nh",
				"darwin",
				"build",
				context.flakeDir,
				"-H",
				"default",
				"--impure",
				"-o",
				rebuildOutputLinkPath(),
			],
		});
	} else {
		commands.push(withSudoIfNeeded(context, [
			"nh",
			"home",
			"build",
			context.flakeDir,
			"-c",
			`${config.username}@${config.system}`,
			"--impure",
			"-o",
			rebuildOutputLinkPath(),
		]));
	}

	printHeader("Rebuild plan");
	if (opts.latest) {
		console.log(
			opts.force
				? "--latest --force hard-resets dotfiles to origin/main (discards local work)"
				: "--latest fast-forwards a clean main; otherwise it skips and preserves local work",
		);
	}
	if (opts.latest || opts.update) {
		const updateNote = opts.update
			? " (advance the pin to the latest advertised release when newer)"
			: "";
		console.log(
			`sync Determinate Nix to the tracked pin ${DETERMINATE_NIX_VERSION_PATH}${updateNote}`,
		);
	}
	if (opts.update) {
		console.log(
			"sync managed external agent skills, then redeploy agents",
		);
		console.log(
			opts.approve
				? "auto-approve pending pnpm package permissions and Determinate Nix version changes"
				: "prompt before approving pending pnpm package permissions and Determinate Nix version changes",
		);
		if (opts.commit) {
			console.log(
				`commit changed files (${UPDATE_COMMIT_PATHS.join(", ")})`,
			);
		}
	}
	for (const command of commands) {
		console.log(formatCommand(command.args));
	}
	console.log(
		process.platform === "darwin"
			? `activate exactly the built out-link target: nix-env --profile ${DARWIN_SYSTEM_PROFILE} --set <store-path> && <store-path>/activate`
			: "activate exactly the built out-link target: <store-path>/activate",
	);
}

async function commandSucceeds(
	args: string[],
	cwd?: string,
): Promise<boolean> {
	try {
		const proc = Bun.spawn(args, {
			cwd,
			env: { ...process.env },
			stdin: "ignore",
			stderr: "ignore",
			stdout: "ignore",
		});
		return (await proc.exited) === 0;
	} catch {
		return false;
	}
}

async function captureCommand(args: string[], cwd: string): Promise<string> {
	const proc = Bun.spawn(args, {
		cwd,
		env: { ...process.env },
		stdin: "ignore",
		stderr: "inherit",
		stdout: "pipe",
	});
	const [code, stdout] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
	]);
	if (code !== 0) return "";
	return stdout.trim();
}

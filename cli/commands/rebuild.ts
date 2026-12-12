/**
 * `dotfiles rebuild` — Rebuild Nix configuration and redeploy groups
 *
 * Native TypeScript orchestration for the legacy rebuild flow. This command
 * still invokes system tools (`git`, `nix`, `nh`, `brew`) because those are the
 * actual rebuild backends, but it no longer shells out to the legacy `rebuild`
 * script.
 */

import { Command } from "@jsr/cliffy__command";
import { constants } from "node:fs";
import {
	access,
	lstat,
	mkdir,
	open,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	stat,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	sep,
} from "node:path";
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
	resolveDeployedDotfilesDir,
	resolveDotfilesDir,
	resolveMachineConfigPath,
	resolveNixConfigDir,
	resolveTrustedExecutable,
	runCommand,
	SHELL_REFRESH_TIMEOUT_MS,
	shellCommand,
	shellQuote,
} from "../lib/config.ts";
import { ensureDir, exists } from "../lib/fs.ts";
import {
	installProcessShutdownHandlers,
	runProcess,
} from "../lib/process.ts";
import {
	clearRebuildLockEnv,
	prepareLockHandoffForLogging,
	readLockWorkerPid,
	runLockedRebuild,
} from "../lib/rebuild_lock.ts";
import {
	type RebuildActivationRecovery,
	RebuildReporter,
	type RebuildStepName,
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
	gitLocalMs: 2 * 60 * 1000,
	pnpmGlobalUpdateMs: 10 * 60 * 1000,
	shellRefreshMs: SHELL_REFRESH_TIMEOUT_MS,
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

/**
 * Structured error routed through the single rebuild report finalizer so no
 * live failure can bypass sudo cleanup or leave yesterday's JSON report intact.
 */
export class RebuildStepError extends Error {
	readonly exitCode: number;
	readonly step?: RebuildStepName;
	readonly detail?: string;
	readonly alreadyPrinted: boolean;

	constructor(
		message: string,
		options: {
			exitCode?: number;
			step?: RebuildStepName;
			detail?: string;
			alreadyPrinted?: boolean;
		} = {},
	) {
		super(message);
		this.name = "RebuildStepError";
		this.exitCode = options.exitCode ?? 1;
		this.step = options.step;
		this.detail = options.detail;
		this.alreadyPrinted = options.alreadyPrinted ?? false;
	}
}

/** Optional runtime overrides used by resilience tests. */
export interface RebuildCommandOverrides {
	dotfilesDir?: string;
	lockPath?: string;
	logPath?: string;
	outputLink?: string;
	platform?: NodeJS.Platform;
	reportPath?: string;
	skipLock?: boolean;
	skipLogging?: boolean;
	wrapperPath?: string;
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
		const code = await runRebuildCommand(opts);
		if (code !== 0) process.exit(code);
	});

/**
 * Execute `dot rebuild` with a guaranteed read-only dry-run path and one
 * unified report finalizer on every live run.
 */
export async function runRebuildCommand(
	opts: RebuildOptions,
	overrides: RebuildCommandOverrides = {},
): Promise<number> {
	validateOptions(opts);

	// Dry-run returns BEFORE locking, logging, checkout updates, machine.nix
	// writes, or report persistence — zero filesystem or git writes.
	if (opts.dryRun) {
		return await runDryRun(opts, overrides);
	}

	const platform = overrides.platform ?? process.platform;
	// Enforce the single primary service account on Darwin: running as root
	// would acquire `/var/root`'s lock instead of the user's machine lock and
	// break home-manager user ownership.
	if (platform === "darwin" && process.getuid?.() === 0) {
		printError(
			"Do not run `dot rebuild` as root on macOS; run it as your primary user account so the rebuild lock and user profile stay consistent.",
		);
		return 1;
	}

	// Hold one OS-level lock for the entire rebuild so a nightly run, an SSH
	// run, and an interactive run can never overlap. The lock is acquired
	// before the logged re-exec and released by the OS only after the worker
	// has drained all detached child process groups and exited.
	if (!overrides.skipLock) {
		const lockedExit = await runLockedRebuild({
			lockPath: overrides.lockPath,
			platform,
			wrapperPath: overrides.wrapperPath,
		});
		if (lockedExit !== null) return lockedExit;
	}

	// Append this rebuild's full output to the rebuild log, success or failure,
	// so warnings and errors can be diagnosed after the fact. Inside the
	// already-logged child (and when the log is unavailable) this returns null
	// and the rebuild proceeds unwrapped below.
	if (!overrides.skipLogging) {
		await prepareLockHandoffForLogging();
		const loggedExit = await runLoggedRebuild({
			logPath: overrides.logPath,
			resolveSignalTargetPid: readLockWorkerPid,
		});
		if (loggedExit !== null) return loggedExit;
	}

	// Finalize lock ownership for this live worker and scrub lock handoff env
	// vars so build tools, activation scripts, and hooks never inherit them.
	await clearRebuildLockEnv();

	const report = new RebuildReporter({ path: overrides.reportPath });
	let keepalive: Bun.Subprocess | null = null;
	let finalized = false;

	const finalizeOnce = async (code: number, failureDetail?: string) => {
		if (finalized) return;
		finalized = true;
		stopSudoKeepalive(keepalive);
		keepalive = null;
		if (failureDetail) report.setFailure(failureDetail);
		await report.finish(code);
	};

	const removeShutdownHandlers = installProcessShutdownHandlers(
		async (signal, signalExitCode) => {
			await finalizeOnce(signalExitCode, `interrupted by ${signal}`);
		},
	);

	let exitCode = 0;
	try {
		// Prefer the checkout the deployed ~/.config/nix symlinks point into: on
		// deployed machines that is the checkout nix builds from, so updating,
		// evaluating, and compiling all target the same tree even when another
		// checkout (e.g. ~/Developer/.dotfiles) also exists.
		const dotfilesDir = overrides.dotfilesDir ??
			(await resolveDeployedDotfilesDir()) ??
			await resolveDotfilesDir();
		const nixConfigDir = await resolveNixConfigDir(dotfilesDir);
		const flakeDir = await realpath(nixConfigDir);
		const machinePath = await resolveMachineConfigPath(nixConfigDir);

		printInfo(`Using dotfiles checkout: ${dotfilesDir}`);
		prependBootstrapPath();
		const rootOnlyNix = await isRootOnlyNix(platform);
		const context: RebuildContext = {
			dotfilesDir,
			flakeDir,
			nixConfigDir,
			rootOnlyNix,
		};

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
				throw new RebuildStepError(
					update.detail ?? "dotfiles checkout update failed",
					{
						alreadyPrinted: true,
						detail: update.detail,
						exitCode: update.code ?? 1,
						step: "update",
					},
				);
			}
			// A fast-forward changed HEAD and possibly the branch, so refresh
			// the revision the rest of the run reports.
			await captureCheckout(report, dotfilesDir);
		} else {
			report.record("update", "SKIPPED", 0, "not requested");
		}

		await updateMachineConfig(machinePath, opts);
		const config = await readMachineConfig(machinePath);
		validateMachineIdentity(config);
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
			throw new RebuildStepError(homeMismatch.trim(), {
				alreadyPrinted: true,
				detail: "home directory mismatch",
				exitCode: 1,
			});
		}

		if (!await ensureNixAvailable()) {
			throw new RebuildStepError("nix not found after bootstrapping PATH", {
				alreadyPrinted: true,
				detail: "nix not found",
				exitCode: 1,
			});
		}

		keepalive = await ensureSudoSession(platform);

		await syncDeterminateNixVersion(context, opts);
		await maybeInstallOsUpdates(opts, platform);

		if (opts.update) {
			const flakeUpdateStartedAt = performance.now();
			const flakeUpdate = await maybeUpdateFlake(context, opts, platform);
			report.record(
				"flake-update",
				flakeUpdate.status,
				performance.now() - flakeUpdateStartedAt,
				flakeUpdate.detail,
			);
		} else {
			report.record("flake-update", "SKIPPED", 0, "not requested");
		}

		const checkStartedAt = performance.now();
		const check = await maybeCheckFlake(context, opts);
		report.record(
			"check",
			check.status,
			performance.now() - checkStartedAt,
			check.detail,
		);
		if (check.status === "FAILED") {
			throw new RebuildStepError(check.detail ?? "flake check failed", {
				alreadyPrinted: true,
				detail: check.detail,
				exitCode: check.code ?? 1,
				step: "check",
			});
		}

		await runRebuild(context, config, report, {
			outputLink: overrides.outputLink,
			platform,
		});
		// `--update` settles pnpm permissions right after the global update;
		// every other rebuild only reaches this check after the home-manager
		// activation synced the managed pnpm project.
		if (!opts.update) {
			await settlePendingPnpmPermissions(opts);
		}

		const selfInstallStartedAt = performance.now();
		try {
			await installDotfilesCli({
				dotfilesDir: context.dotfilesDir,
				manageSignals: false,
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
			// degraded rebuild, not a failed one: report it and continue with
			// shell integrations instead of rolling anything back.
			const message = error instanceof Error ? error.message : String(error);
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
		const refreshed = await refreshShellIntegrations(
			context.dotfilesDir,
			REBUILD_TIMEOUTS.shellRefreshMs,
		);
		report.record(
			"shell-integrations",
			refreshed ? "OK" : "SKIPPED",
			performance.now() - shellStartedAt,
			refreshed ? undefined : "refresh script unavailable or failed",
		);
		await cleanupRemovedScripts();
		await maybeCommitRebuildChanges(context, opts);

		if (opts.groups) {
			printWarning(
				"Native --groups deployment is not implemented yet; rebuild completed without group redeploy filtering.",
			);
		}
	} catch (error) {
		if (error instanceof RebuildStepError) {
			exitCode = error.exitCode;
			if (!error.alreadyPrinted) printError(error.message);
			await finalizeOnce(exitCode, error.detail ?? error.message);
		} else {
			exitCode = 1;
			const message = error instanceof Error ? error.message : String(error);
			printError(`Rebuild failed unexpectedly: ${message}`);
			await finalizeOnce(exitCode, message);
		}
		return exitCode;
	} finally {
		removeShutdownHandlers();
		stopSudoKeepalive(keepalive);
		keepalive = null;
	}

	await finalizeOnce(exitCode);
	return exitCode;
}

/**
 * Pure read-only dry-run path. Computes the machine configuration and rebuild
 * plan in memory without acquiring locks, opening logs, running git mutations,
 * generating `machine.nix`, or writing `last-rebuild.json`.
 */
async function runDryRun(
	opts: RebuildOptions,
	overrides: RebuildCommandOverrides = {},
): Promise<number> {
	const platform = overrides.platform ?? process.platform;
	const dotfilesDir = overrides.dotfilesDir ??
		(await resolveDeployedDotfilesDir()) ??
		await resolveDotfilesDir();
	const nixConfigDir = await resolveNixConfigDir(dotfilesDir);
	const flakeDir = await realpath(nixConfigDir).catch(() => nixConfigDir);
	const machinePath = await resolveMachineConfigPath(nixConfigDir);

	printInfo(`Using dotfiles checkout: ${dotfilesDir}`);
	const rootOnlyNix = await isRootOnlyNix(platform);
	const context: RebuildContext = {
		dotfilesDir,
		flakeDir,
		nixConfigDir,
		rootOnlyNix,
	};

	printHeader("Rebuilding system configuration (dry run)");

	const planned = await planMachineConfig(machinePath, opts, platform);
	if (!planned.ok) {
		printError(planned.error);
		return 1;
	}

	printMachineConfig(
		planned.config,
		planned.wouldGenerate
			? `${machinePath} (in-memory defaults; file does not exist yet)`
			: machinePath,
	);

	const homeMismatch = homeDirectoryMismatch(
		planned.config.system,
		planned.config.username,
		process.env.HOME,
	);
	if (homeMismatch) {
		printWarning(
			`Dry-run warning — live rebuild would abort: ${homeMismatch.trim()}`,
		);
	}

	printPlan(context, planned.config, opts, {
		outputLink: overrides.outputLink,
		plannedMachineChanges: planned.plannedChanges,
		platform,
	});
	return 0;
}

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
		runGitCapture(["git", "rev-parse", "HEAD"], dotfilesDir),
		runGitCapture(["git", "branch", "--show-current"], dotfilesDir),
	]);
	report.setCheckout(
		rev.ok && rev.stdout ? rev.stdout : null,
		ref.ok && ref.stdout ? ref.stdout : null,
	);
}

/** Optional hooks for deterministic race testing in `updateDotfilesRepo`. */
export interface UpdateDotfilesHooks {
	/** Called after pre-checks pass and immediately before pre-merge revalidation. */
	beforeMerge?: () => Promise<void> | void;
	/** Override the `git` binary path (used by tests simulating git failures). */
	gitBin?: string;
}

interface GitCaptureResult {
	ok: boolean;
	code: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

async function runGitCapture(
	args: string[],
	cwd: string,
	timeoutMs = REBUILD_TIMEOUTS.gitLocalMs,
): Promise<GitCaptureResult> {
	const result = await runProcess(args, {
		cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeoutMs,
	});
	return {
		code: result.code,
		ok: result.success,
		stderr: result.stderr.trim(),
		stdout: result.stdout.trim(),
		timedOut: result.timedOut,
	};
}

/**
 * Update the dotfiles checkout for `--latest` without destroying local work.
 *
 * The safe path fails closed on any git inspection error and only fast-forwards
 * a clean `main` that is an ancestor of the fetched `origin/main`. Anything
 * else (dirty tree including all untracked files, another branch, detached
 * HEAD, local commits, or diverged history) skips the update, says why, and
 * lets the rebuild continue on the current checkout. Branch, HEAD, and working
 * tree cleanliness are revalidated immediately before merging with
 * `--ff-only --no-autostash --no-overwrite-ignore`. Only `--force` may reset
 * and clean, and that is announced.
 */
export async function updateDotfilesRepo(
	context: RebuildContext,
	opts: RebuildOptions,
	hooks: UpdateDotfilesHooks = {},
): Promise<StepOutcome> {
	const git = hooks.gitBin ?? "git";
	if (opts.force) return await forceUpdateDotfilesRepo(context, git);

	const fetched = await runProcess([git, "fetch", "origin"], {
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

	const branchRes = await runGitCapture(
		[git, "branch", "--show-current"],
		context.dotfilesDir,
	);
	if (!branchRes.ok) {
		return failUpdate(
			`git branch --show-current failed (${
				branchRes.timedOut ? "timed out" : `exit ${branchRes.code}`
			})`,
			branchRes.code || 1,
		);
	}
	if (branchRes.stdout !== "main") {
		return skipUpdate(
			branchRes.stdout ? `on branch ${branchRes.stdout}` : "detached HEAD",
		);
	}

	// `--untracked-files=all` reports individual untracked files inside
	// directories; a failed status command MUST fail closed rather than looking
	// like empty (clean) output.
	const statusRes = await runGitCapture(
		[git, "status", "--porcelain", "--untracked-files=all"],
		context.dotfilesDir,
	);
	if (!statusRes.ok) {
		return failUpdate(
			`git status failed (${
				statusRes.timedOut ? "timed out" : `exit ${statusRes.code}`
			})`,
			statusRes.code || 1,
		);
	}
	if (statusRes.stdout !== "") {
		return skipUpdate("working tree has local changes");
	}

	const targetRes = await runGitCapture(
		[git, "rev-parse", "--verify", "refs/remotes/origin/main"],
		context.dotfilesDir,
	);
	if (!targetRes.ok || !targetRes.stdout) {
		return failUpdate("origin/main is unresolvable after fetching", 1);
	}
	const target = targetRes.stdout;

	const headRes = await runGitCapture(
		[git, "rev-parse", "HEAD"],
		context.dotfilesDir,
	);
	if (!headRes.ok || !headRes.stdout) {
		return failUpdate(
			`git rev-parse HEAD failed (${
				headRes.timedOut ? "timed out" : `exit ${headRes.code}`
			})`,
			headRes.code || 1,
		);
	}
	const head = headRes.stdout;

	if (head === target) {
		return { detail: "already up to date", status: "OK" };
	}

	const ancestorRes = await runGitCapture(
		[git, "merge-base", "--is-ancestor", head, target],
		context.dotfilesDir,
	);
	if (ancestorRes.timedOut || (ancestorRes.code !== 0 && ancestorRes.code !== 1)) {
		return failUpdate(
			`git merge-base --is-ancestor failed (${
				ancestorRes.timedOut ? "timed out" : `exit ${ancestorRes.code}`
			})`,
			ancestorRes.code || 1,
		);
	}
	if (ancestorRes.code === 1) {
		const aheadRes = await runGitCapture(
			[git, "merge-base", "--is-ancestor", target, head],
			context.dotfilesDir,
		);
		if (aheadRes.timedOut || (aheadRes.code !== 0 && aheadRes.code !== 1)) {
			return failUpdate(
				`git merge-base --is-ancestor failed (${
					aheadRes.timedOut ? "timed out" : `exit ${aheadRes.code}`
				})`,
				aheadRes.code || 1,
			);
		}
		return skipUpdate(
			aheadRes.code === 0
				? "local main is ahead of origin/main"
				: "local main and origin/main diverged",
		);
	}

	await hooks.beforeMerge?.();

	// Revalidate branch, HEAD, and working tree immediately before merging so a
	// concurrent checkout change cannot make `--ff-only` update the wrong ref.
	const [branchNow, headNow, statusNow] = await Promise.all([
		runGitCapture([git, "branch", "--show-current"], context.dotfilesDir),
		runGitCapture([git, "rev-parse", "HEAD"], context.dotfilesDir),
		runGitCapture(
			[git, "status", "--porcelain", "--untracked-files=all"],
			context.dotfilesDir,
		),
	]);
	if (!branchNow.ok || !headNow.ok || !statusNow.ok) {
		return failUpdate("pre-merge git validation failed", 1);
	}
	if (branchNow.stdout !== "main") {
		return skipUpdate(
			`checkout changed before merge (${
				branchNow.stdout ? `now on branch ${branchNow.stdout}` : "detached HEAD"
			})`,
		);
	}
	if (headNow.stdout !== head) {
		return skipUpdate("HEAD moved before merge");
	}
	if (statusNow.stdout !== "") {
		return skipUpdate("working tree changed before merge");
	}

	const shortSha = target.slice(0, 12);
	printInfo(`Fast-forwarding dotfiles to ${shortSha}`);
	// `--no-autostash` prevents user merge.autoStash from hiding dirty files;
	// `--no-overwrite-ignore` prevents newly tracked upstream files from
	// silently overwriting local gitignored files.
	const merged = await runProcess(
		[
			git,
			"merge",
			"--ff-only",
			"--no-autostash",
			"--no-overwrite-ignore",
			target,
		],
		{
			cwd: context.dotfilesDir,
			timeoutMs: REBUILD_TIMEOUTS.gitLocalMs,
		},
	);
	if (!merged.success) {
		return failUpdate(
			merged.timedOut
				? `git merge --ff-only ${shortSha} timed out`
				: `git merge --ff-only ${shortSha} failed (exit ${merged.code})`,
			merged.code || 1,
		);
	}
	return { detail: `fast-forwarded to ${shortSha}`, status: "OK" };
}

/** Announce a skipped update and let the rebuild continue on this checkout. */
function skipUpdate(reason: string): StepOutcome {
	printWarning(`update skipped (${reason}); preserving local work`);
	return { detail: reason, status: "SKIPPED" };
}

/** Announce a failed update so the rebuild fails closed without merging. */
function failUpdate(reason: string, code: number): StepOutcome {
	printError(`Checkout update failed: ${reason}`);
	return { code, detail: reason, status: "FAILED" };
}

/** `--force` is the only path allowed to discard local work. */
async function forceUpdateDotfilesRepo(
	context: RebuildContext,
	git = "git",
): Promise<StepOutcome> {
	printInfo("Hard-resetting dotfiles to origin/main (--force)");

	const steps: Array<{ args: string[]; timeoutMs: number }> = [
		{ args: [git, "fetch", "origin"], timeoutMs: REBUILD_TIMEOUTS.gitFetchMs },
		{
			args: [git, "rev-parse", "--verify", "refs/remotes/origin/main"],
			timeoutMs: REBUILD_TIMEOUTS.gitLocalMs,
		},
		{ args: [git, "checkout", "main"], timeoutMs: REBUILD_TIMEOUTS.gitLocalMs },
		{
			args: [git, "reset", "--hard", "refs/remotes/origin/main"],
			timeoutMs: REBUILD_TIMEOUTS.gitLocalMs,
		},
		{ args: [git, "clean", "-fd"], timeoutMs: REBUILD_TIMEOUTS.gitLocalMs },
	];

	for (const step of steps) {
		const result = await runProcess(step.args, {
			cwd: context.dotfilesDir,
			timeoutMs: step.timeoutMs,
		});
		if (!result.success) {
			const detail = result.timedOut
				? `timed out after ${step.timeoutMs / 1000}s`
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

function collectMachineUpdates(opts: RebuildOptions): Array<[string, boolean]> {
	const updates: Array<[string, boolean]> = [];
	if (opts.lite) updates.push(["lite", true]);
	if (opts.noLite) updates.push(["lite", false]);
	if (opts.desktop) updates.push(["isDesktop", true]);
	if (opts.noDesktop) updates.push(["isDesktop", false]);
	if (opts.alwaysOn) updates.push(["alwaysOn", true]);
	if (opts.noAlwaysOn) updates.push(["alwaysOn", false]);
	if (opts.unattendedSudo) updates.push(["unattendedSudo", true]);
	if (opts.noUnattendedSudo) updates.push(["unattendedSudo", false]);
	return updates;
}

function defaultMachineIdentity(platform: NodeJS.Platform): {
	hostname: string;
	system: string;
	username: string;
} {
	let username = process.env.USER ?? "";
	if (!username) {
		try {
			username = userInfo().username;
		} catch {
			username = "unknown";
		}
	}
	const system = `${detectArch()}-${platform === "darwin" ? "darwin" : "linux"}`;
	const hostname = sanitizeHostname(username);
	return { hostname, system, username };
}

function renderDefaultMachineNix(identity: {
	hostname: string;
	system: string;
	username: string;
}): string {
	return `# Machine-specific configuration
# Auto-generated by dotfiles rebuild
# This file is gitignored and will not be committed
{
  # Your username on this machine
  username = "${identity.username}";

  # System architecture
  system = "${identity.system}";

  # Machine hostname
  hostname = "${identity.hostname}";

  # Optional: passwordless sudo for unattended administration over SSH on
  # headless fleet machines. Left off by default because it lets any code
  # running as this user escalate to root without a password; enable with
  # 'dot rebuild --unattended-sudo' or 'dot machine set-unattended-sudo on'.
  # unattendedSudo = false;
}
`;
}

/**
 * Compute the effective `machine.nix` configuration in memory for `--dry-run`,
 * listing every write that a live run would perform without touching disk.
 */
async function planMachineConfig(
	machinePath: string,
	opts: RebuildOptions,
	platform: NodeJS.Platform,
): Promise<
	| {
		config: MachineConfig;
		ok: true;
		plannedChanges: string[];
		wouldGenerate: boolean;
	}
	| { error: string; ok: false }
> {
	const plannedChanges: string[] = [];
	const fileExists = await exists(machinePath, { isFile: true });
	let content: string;

	if (fileExists) {
		content = await readFile(machinePath, "utf8");
	} else {
		const identity = defaultMachineIdentity(platform);
		content = renderDefaultMachineNix(identity);
		plannedChanges.push(
			`would generate ${machinePath} (Username=${identity.username}, System=${identity.system}, Hostname=${identity.hostname})`,
		);
	}

	const updates = collectMachineUpdates(opts);
	for (const [field, value] of updates) {
		content = setBooleanField(content, field, value);
		plannedChanges.push(`would update ${machinePath}: ${field} = ${value}`);
	}

	if (opts.addPreset) {
		content = setPreset(content, opts.addPreset, true);
		plannedChanges.push(
			`would add preset to ${machinePath}: ${opts.addPreset}`,
		);
	}

	if (opts.removePreset) {
		content = setPreset(content, opts.removePreset, false);
		plannedChanges.push(
			`would remove preset from ${machinePath}: ${opts.removePreset}`,
		);
	}

	const parsed = parseMachineConfig(content);
	if (!parsed) {
		return {
			error:
				`Failed to read username or system from ${machinePath}; check that machine.nix is properly formatted`,
			ok: false,
		};
	}

	return {
		config: parsed,
		ok: true,
		plannedChanges,
		wouldGenerate: !fileExists,
	};
}

async function updateMachineConfig(machinePath: string, opts: RebuildOptions) {
	const updates = collectMachineUpdates(opts);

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

	const identity = defaultMachineIdentity(process.platform);

	await mkdir(dirname(machinePath), { recursive: true });
	await writeFile(machinePath, renderDefaultMachineNix(identity), "utf8");

	printSuccess(
		`Generated machine.nix  Username=${identity.username}  System=${identity.system}  Hostname=${identity.hostname}`,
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

function parseMachineConfig(content: string): MachineConfig | null {
	const username = readStringField(content, "username");
	const system = readStringField(content, "system");

	if (!username || !system) return null;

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

const VALID_USERNAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const VALID_SYSTEM_PATTERN = /^(aarch64|x86_64)-(darwin|linux)$/;

/** Validate machine.nix fields before placing them into flake refs or privileged env. */
function validateMachineIdentity(config: MachineConfig): void {
	if (!VALID_USERNAME_PATTERN.test(config.username)) {
		throw new RebuildStepError(
			`machine.nix username "${config.username}" contains unexpected characters (expected a lowercase unix account name)`,
			{ detail: "invalid machine.nix username", exitCode: 1 },
		);
	}
	if (!VALID_SYSTEM_PATTERN.test(config.system)) {
		throw new RebuildStepError(
			`machine.nix system "${config.system}" is not a supported nix platform string`,
			{ detail: "invalid machine.nix system", exitCode: 1 },
		);
	}
}

async function readMachineConfig(machinePath: string): Promise<MachineConfig> {
	const content = await readFile(machinePath, "utf8");
	const parsed = parseMachineConfig(content);

	if (!parsed) {
		printError("Failed to read username or system from machine.nix");
		printWarning("Please check that machine.nix is properly formatted");
		throw new RebuildStepError(
			"Failed to read username or system from machine.nix",
			{
				alreadyPrinted: true,
				detail: "invalid machine.nix",
				exitCode: 1,
			},
		);
	}

	return parsed;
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

async function isRootOnlyNix(
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	if (platform !== "linux") return false;
	if (await exists("/run/systemd/system")) return false;
	if (await exists("/nix/var/nix/daemon-socket/socket")) return false;
	return process.getuid?.() !== 0;
}

/** Resolve a required privileged binary strictly from trusted system directories. */
async function requireTrustedExecutable(name: string): Promise<string> {
	const resolved = await resolveTrustedExecutable(name);
	if (!resolved) {
		throw new RebuildStepError(
			`Required trusted system binary "${name}" was not found in root-owned system directories; refusing to fall back to user PATH`,
			{ detail: `missing trusted ${name}`, exitCode: 1 },
		);
	}
	return resolved;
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
async function ensureSudoSession(
	platform: NodeJS.Platform = process.platform,
): Promise<Bun.Subprocess | null> {
	if (platform !== "darwin") return null;

	const sudoBin = await requireTrustedExecutable("sudo");

	// Test actual privilege instead of only the cached timestamp. With
	// `NOPASSWD: ALL` (unattendedSudo), `sudo -nv` reports "a password is
	// required" even though `sudo -n true` succeeds; testing -nv sent headless
	// rebuilds into an interactive prompt that hangs when stdin is not a TTY.
	if (
		(await runProcess([sudoBin, "-n", "true"], {
			env: privilegedPathEnv(),
			stderr: "ignore",
			stdin: "ignore",
			stdout: "ignore",
			timeoutMs: 15_000,
		})).success
	) {
		printInfo("sudo access already available");
	} else {
		if (!process.stdin.isTTY) {
			printError("sudo needs a password but stdin is not a terminal");
			printInfo(
				"Enable `unattendedSudo = true` in machine.nix for headless machines, or run the rebuild with a TTY.",
			);
			throw new RebuildStepError(
				"sudo needs a password but stdin is not a terminal",
				{
					alreadyPrinted: true,
					detail: "sudo requires interactive password",
					exitCode: 1,
				},
			);
		}

		printInfo(
			"Authenticating sudo (one password prompt for the whole rebuild)",
		);
		const auth = await runCommand([sudoBin, "-v"], {
			env: privilegedPathEnv(),
		});

		if (!auth.success) {
			printWarning(
				"sudo authentication failed; later steps may prompt for a password again",
			);
			return null;
		}
	}

	try {
		const bashBin = await resolveTrustedExecutable("bash") ?? "/bin/bash";
		return Bun.spawn(
			[bashBin, "--noprofile", "--norc", "-c", sudoKeepaliveScript(process.pid)],
			{
				env: { ...process.env, ...privilegedPathEnv() },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			},
		);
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

async function maybeInstallOsUpdates(
	opts: RebuildOptions,
	platform: NodeJS.Platform = process.platform,
) {
	if (!opts.rebuildOs) return;

	if (platform !== "darwin") {
		printWarning("--rebuild-os is only supported on macOS");
		return;
	}

	const sudoBin = await requireTrustedExecutable("sudo");
	printInfo("Installing macOS software updates (this may take a while)");
	// Absolute path + sanitized PATH: sudo resolves bare names through the
	// caller's PATH, where user-writable ~/.local/bin is prepended.
	await runProcess(
		[sudoBin, "/usr/sbin/softwareupdate", "--install", "--all"],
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
		const message = error instanceof Error ? error.message : String(error);
		printError(message);
		throw new RebuildStepError(message, {
			alreadyPrinted: true,
			detail: "invalid Determinate Nix version pin",
			exitCode: 1,
		});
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

	const sudoBin = await requireTrustedExecutable("sudo");
	const determinateBin = await requireTrustedExecutable("determinate-nixd");
	printInfo(
		`Aligning Determinate Nix with the tracked pin: ${installation.current} -> ${target}`,
	);
	// sudo is already cached by ensureSudoSession on macOS; on Linux this may
	// prompt once for the password. Trusted absolute binary paths + sanitized
	// PATH keep privileged execution inside root-owned bin directories.
	const upgrade = await runProcess(
		[sudoBin, determinateBin, "upgrade", "--version", `v${target}`],
		{
			env: privilegedPathEnv(),
			timeoutMs: REBUILD_TIMEOUTS.determinateUpgradeMs,
		},
	);
	if (!upgrade.success) {
		const message = upgrade.timedOut
			? `Installing Determinate Nix ${target} timed out after ${
				REBUILD_TIMEOUTS.determinateUpgradeMs / 1000
			}s`
			: `Failed to install Determinate Nix ${target} (exit code ${upgrade.code})`;
		printError(message);
		throw new RebuildStepError(message, {
			alreadyPrinted: true,
			detail: message,
			exitCode: upgrade.code || 1,
		});
	}

	const installed = await queryDeterminateInstallation();
	if (installed?.current !== target) {
		const message =
			`Determinate Nix version check failed after install: expected ${target}, found ${
				installed?.current ?? "unknown"
			}`;
		printError(message);
		throw new RebuildStepError(message, {
			alreadyPrinted: true,
			detail: message,
			exitCode: 1,
		});
	}

	if (target !== pinned) {
		await writeDeterminateNixPin(context.dotfilesDir, target);
		printSuccess(`Updated Determinate Nix pin ${pinned} -> ${target}`);
	}
	printSuccess(`Determinate Nix ${target} is installed`);
}

async function maybeUpdateFlake(
	context: RebuildContext,
	opts: RebuildOptions,
	platform: NodeJS.Platform = process.platform,
): Promise<StepOutcome> {
	if (!opts.update) return { detail: "not requested", status: "SKIPPED" };

	const warnings: string[] = [];
	printInfo("Updating flake inputs");
	const updateCommand = await buildNixSubcommand(context, [
		"flake",
		"update",
		"--flake",
		context.flakeDir,
	]);
	const update = await runProcess(updateCommand.args, {
		cwd: context.dotfilesDir,
		env: updateCommand.env,
		timeoutMs: REBUILD_TIMEOUTS.flakeUpdateMs,
	});

	if (update.success) {
		printSuccess("Flake lock updated");
	} else if (update.timedOut) {
		const msg = `flake update timed out after ${
			REBUILD_TIMEOUTS.flakeUpdateMs / 1000
		}s`;
		printWarning(`Flake update timed out after ${
			REBUILD_TIMEOUTS.flakeUpdateMs / 1000
		}s (continuing)`);
		warnings.push(msg);
	} else {
		printWarning("Flake update failed (continuing)");
		warnings.push(`flake update failed (exit ${update.code})`);
	}

	const pnpmWarning = await maybeUpdatePnpmGlobals();
	if (pnpmWarning) warnings.push(pnpmWarning);
	// pnpm 12 records pending build-script and skill permissions during the
	// install above. Settle them before the activation sync so a rebuild does
	// not end with packages still awaiting approval.
	await settlePendingPnpmPermissions(opts);
	await updateManagedAgentSkills(context);
	const brewWarning = await maybeUpdateBrew(opts, platform);
	if (brewWarning) warnings.push(brewWarning);

	if (warnings.length > 0) {
		return { detail: warnings.join("; "), status: "DEGRADED" };
	}
	return { detail: "updated flake inputs and managed tooling", status: "OK" };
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
		throw new RebuildStepError(
			`Managed agent skill name conflict: ${conflicts.join("; ")}`,
			{
				alreadyPrinted: true,
				detail: "managed skill name conflict",
				exitCode: 1,
				step: "flake-update",
			},
		);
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
		throw new RebuildStepError(
			`Managed agent skill update failed: ${message}`,
			{
				alreadyPrinted: true,
				detail: `managed skill update failed: ${message}`,
				exitCode: 1,
				step: "flake-update",
			},
		);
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
		throw new RebuildStepError(
			"Managed skill deployment failed: home directory is unknown",
			{
				alreadyPrinted: true,
				detail: "home directory is unknown",
				exitCode: 1,
				step: "flake-update",
			},
		);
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
		throw new RebuildStepError(
			`Managed skill deployment verification failed: ${deploymentIssues[0]}`,
			{
				alreadyPrinted: true,
				detail: "managed skill deployment verification failed",
				exitCode: 1,
				step: "flake-update",
			},
		);
	}
	if (!deployment.success) {
		printWarning(
			`Tuckr reported exit ${deployment.code}, but every managed agent skill file was deployed and verified`,
		);
	}
	printSuccess("Updated agent skill symlinks deployed");
}

async function maybeUpdatePnpmGlobals(): Promise<string | null> {
	const bin = await findExecutable("pnpm:global:update");
	if (!bin) {
		printWarning(
			"pnpm:global:update not found, skipping managed pnpm global dependency update",
		);
		return null;
	}

	printInfo("Updating managed pnpm global dependencies");
	const result = await runProcess([bin], {
		timeoutMs: REBUILD_TIMEOUTS.pnpmGlobalUpdateMs,
	});
	if (result.success) {
		printSuccess("Managed pnpm global dependencies updated");
		return null;
	}
	if (result.timedOut) {
		printWarning(
			`Managed pnpm global update timed out after ${
				REBUILD_TIMEOUTS.pnpmGlobalUpdateMs / 1000
			}s (continuing)`,
		);
		return `pnpm global update timed out after ${
			REBUILD_TIMEOUTS.pnpmGlobalUpdateMs / 1000
		}s`;
	}
	printWarning("Managed pnpm global update failed (continuing)");
	return `pnpm global update failed (exit ${result.code})`;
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
	const syncBin = await findExecutable("pnpm:global:sync");
	if (!syncBin) {
		printWarning("pnpm:global:sync not found after approving permissions");
		return;
	}
	const sync = await runProcess([syncBin], {
		timeoutMs: REBUILD_TIMEOUTS.pnpmGlobalUpdateMs,
	});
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

async function maybeUpdateBrew(
	opts: RebuildOptions,
	platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
	if (!opts.brew) return null;

	if (platform !== "darwin") {
		printError("--brew is only supported on macOS");
		throw new RebuildStepError("--brew is only supported on macOS", {
			alreadyPrinted: true,
			detail: "--brew requires macOS",
			exitCode: 1,
			step: "flake-update",
		});
	}

	const brewBin = await findExecutable("brew") ??
		(await exists("/opt/homebrew/bin/brew", { isFile: true })
			? "/opt/homebrew/bin/brew"
			: null);
	if (!brewBin) {
		printWarning("brew not found, skipping Homebrew cask update");
		return null;
	}

	printInfo("Updating Homebrew casks with --greedy (slow)");
	const result = await runProcess([brewBin, "upgrade", "--cask", "--greedy"], {
		timeoutMs: REBUILD_TIMEOUTS.brewUpgradeMs,
	});
	if (result.success) {
		printSuccess("Homebrew casks updated");
		return null;
	}
	if (result.timedOut) {
		printWarning(
			`Homebrew cask upgrade timed out after ${
				REBUILD_TIMEOUTS.brewUpgradeMs / 1000
			}s (continuing)`,
		);
		return `brew upgrade timed out after ${
			REBUILD_TIMEOUTS.brewUpgradeMs / 1000
		}s`;
	}
	printWarning("Homebrew cask upgrade failed (continuing)");
	return `brew upgrade failed (exit ${result.code})`;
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
			const linkInfo = await lstat(path);
			if (!linkInfo.isSymbolicLink()) continue;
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

async function buildNixSubcommand(
	context: RebuildContext,
	nixArgs: string[],
): Promise<CommandSpec> {
	if (!context.rootOnlyNix) {
		return {
			args: ["nix", ...nixArgs],
			env: nixEnv(context),
		};
	}

	const sudoBin = await requireTrustedExecutable("sudo");
	const envBin = await requireTrustedExecutable("env");
	const nixBin = await requireTrustedExecutable("nix");
	const privEnv = privilegedPathEnv();
	return {
		args: [
			sudoBin,
			envBin,
			`PATH=${privEnv.PATH}`,
			`NIX_USER_CONFIG_DIR=${context.nixConfigDir}`,
			`HOME=${process.env.HOME ?? ""}`,
			nixBin,
			...nixArgs,
		],
		env: privEnv,
	};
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
	const checkCommand = await buildNixSubcommand(context, [
		"flake",
		"check",
		context.flakeDir,
		"--impure",
	]);
	const result = await runProcess(checkCommand.args, {
		cwd: context.dotfilesDir,
		env: checkCommand.env,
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
	/** Per-attempt GC root symlink kept alive during activation when requested. */
	rootLink?: string;
}

/** Build outcome; an OK build always carries the verified canonical store path. */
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
	/** Root-only Nix Linux host: build explicitly via elevated `nix build`. */
	rootOnlyNix?: boolean;
	/** Nix config directory passed explicitly to elevated root-only Linux builds. */
	nixConfigDir?: string;
	/** Target user home passed explicitly to elevated root-only Linux builds. */
	targetHome?: string;
	/** Override the build budget (tests use a small value). */
	timeoutMs?: number;
	/** Override the SIGTERM->SIGKILL grace period (tests use a small value). */
	killGraceMs?: number;
	/** Total build attempts, including the first. */
	attempts?: number;
	/** Nix store directory used to validate the out-link target (tests override). */
	storeDir?: string;
	/** Keep the fresh per-attempt GC root symlink until the caller cleans it up. */
	keepAttemptRoot?: boolean;
	/** Trusted binary overrides for root-only Linux and non-login shell tests. */
	sudoPath?: string;
	envPath?: string;
	nixPath?: string;
	bashPath?: string;
	teePath?: string;
}

/** Options for activating a previously built store path. */
export interface ActivationExecutionOptions {
	platform: NodeJS.Platform;
	dotfilesDir: string;
	outputPath: string;
	extraEnv: Record<string, string>;
	/** Root-only Nix hosts need sudo with preserved target-user identity. */
	rootOnlyNix: boolean;
	machineConfig?: Pick<MachineConfig, "system" | "username">;
	nixConfigDir?: string;
	targetHome?: string;
	xdgStateHome?: string;
	/** Override privilege wrapping. Tests run without sudo or pass fake sudo. */
	privileged?: boolean;
	sudoPath?: string;
	envPath?: string;
	/** Trusted path to `nix-env` used for the macOS system profile. */
	nixEnvPath?: string;
	/** System profile symlink path (defaults to `/nix/var/nix/profiles/system`). */
	systemProfilePath?: string;
	/** Live system symlink path (defaults to `/run/current-system`). */
	currentSystemPath?: string;
	/** Home Manager profile link path override for Linux tests. */
	homeProfilePath?: string;
	/** Activation script override (tests). */
	activatePath?: string;
	/** Previous generation's activation script override for live-recovery tests. */
	previousActivatePath?: string;
}

/** Activation outcome; activation is never retried. */
export interface ActivationExecutionResult {
	status: "OK" | "FAILED";
	detail: string;
	code: number;
	profileTarget: string | null;
	liveTarget: string | null;
	recovery?: RebuildActivationRecovery;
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

/**
 * Elevated Linux build argv for root-only Nix hosts (containers without
 * systemd or nix-daemon). Builds the explicit `activationPackage` attribute
 * with deliberate eval vars passed through `/usr/bin/env` so `sudo`'s
 * `env_reset` cannot strip `HOME`, `USER`, `NIX_USER_CONFIG_DIR`, or
 * `DOT_DISABLE_CHECKS_PKGS`.
 */
export function rootOnlyLinuxBuildArgs(options: {
	sudoPath?: string;
	envPath?: string;
	nixPath?: string;
	flakeDir: string;
	nixConfigDir: string;
	targetHome: string;
	machineConfig: Pick<MachineConfig, "system" | "username">;
	outputLink: string;
	disabledChecksPkgs?: string;
	privilegedPath?: string;
}): string[] {
	const hmConfig =
		`${options.machineConfig.username}@${options.machineConfig.system}`;
	return [
		options.sudoPath ?? "/usr/bin/sudo",
		options.envPath ?? "/usr/bin/env",
		`PATH=${options.privilegedPath ?? privilegedPathEnv().PATH}`,
		`HOME=${options.targetHome}`,
		`USER=${options.machineConfig.username}`,
		`LOGNAME=${options.machineConfig.username}`,
		`NIX_USER_CONFIG_DIR=${options.nixConfigDir}`,
		`DOT_DISABLE_CHECKS_PKGS=${options.disabledChecksPkgs ?? ""}`,
		options.nixPath ?? "/nix/var/nix/profiles/default/bin/nix",
		"build",
		`${options.flakeDir}#homeConfigurations.${hmConfig}.activationPackage`,
		"--impure",
		"--out-link",
		options.outputLink,
	];
}

/** Root-owned nix-darwin system profile. */
export const DARWIN_SYSTEM_PROFILE = "/nix/var/nix/profiles/system";

/** Live nix-darwin generation link. */
export const DARWIN_CURRENT_SYSTEM = "/run/current-system";

/**
 * Candidate Home Manager profile paths on Linux, ordered from the modern XDG
 * state location down to legacy per-user and `~/.nix-profile` paths.
 */
export function homeManagerProfileCandidates(
	home: string,
	username: string,
	xdgStateHome?: string,
): string[] {
	const stateRoot = xdgStateHome && xdgStateHome.trim().length > 0
		? xdgStateHome.trim()
		: join(home, ".local/state");
	const candidates = [
		join(stateRoot, "nix/profiles/home-manager"),
		username
			? `/nix/var/nix/profiles/per-user/${username}/home-manager`
			: "",
		home ? join(home, ".nix-profile") : "",
	];
	return Array.from(new Set(candidates.filter(Boolean)));
}

/** Resolve the first existing Home Manager profile link on Linux. */
export async function resolveHomeManagerProfilePath(
	home: string,
	username: string,
	xdgStateHome?: string,
): Promise<string | null> {
	for (const candidate of homeManagerProfileCandidates(home, username, xdgStateHome)) {
		try {
			await lstat(candidate);
			return candidate;
		} catch {
			continue;
		}
	}
	return null;
}

/**
 * Commands that activate one already-built store path, in order.
 *
 * `nh darwin switch <store-path>` cannot be used: nh 4.5.2 rejects
 * `Installable::Store` in `toplevel_for` ("Nix doesn't support nix store
 * installables") even though its help advertises a store path. On macOS,
 * activation performs the same two steps as `darwin-rebuild switch`: set the
 * system profile to the built store path, then run its `activate` script once.
 *
 * On ordinary Linux, the generation's own `<store-path>/activate` runs
 * unprivileged. On root-only Linux, `sudo` runs `/usr/bin/env` with explicit
 * target-user `HOME`, `USER`, `LOGNAME`, and `NIX_USER_CONFIG_DIR` so Home
 * Manager's user/home checks do not fail under root's reset environment.
 */
export function activationCommands(options: {
	platform: NodeJS.Platform;
	outputPath: string;
	/** Whether the commands need sudo (macOS always; root-only Linux). */
	privileged: boolean;
	rootOnlyNix?: boolean;
	sudoPath?: string;
	envPath?: string;
	nixEnvPath?: string;
	systemProfilePath?: string;
	targetHome?: string;
	username?: string;
	nixConfigDir?: string;
	xdgStateHome?: string;
	privilegedPath?: string;
	/** Activation script override for tests. */
	activatePath?: string;
}): string[][] {
	const sudoBin = options.sudoPath ?? "/usr/bin/sudo";
	const sudo = options.privileged ? [sudoBin] : [];
	const activate = options.activatePath ?? join(options.outputPath, "activate");

	if (options.platform === "darwin") {
		return [
			[
				...sudo,
				options.nixEnvPath ?? "/nix/var/nix/profiles/default/bin/nix-env",
				"--profile",
				options.systemProfilePath ?? DARWIN_SYSTEM_PROFILE,
				"--set",
				options.outputPath,
			],
			[...sudo, activate],
		];
	}

	if (options.rootOnlyNix || options.privileged) {
		const envBin = options.envPath ?? "/usr/bin/env";
		const envAssignments = [
			`PATH=${options.privilegedPath ?? privilegedPathEnv().PATH}`,
		];
		if (options.targetHome) envAssignments.push(`HOME=${options.targetHome}`);
		if (options.username) {
			envAssignments.push(`USER=${options.username}`);
			envAssignments.push(`LOGNAME=${options.username}`);
		}
		if (options.nixConfigDir) {
			envAssignments.push(`NIX_USER_CONFIG_DIR=${options.nixConfigDir}`);
		}
		if (
			options.xdgStateHome &&
			options.targetHome &&
			isWithinDirectory(options.targetHome, options.xdgStateHome)
		) {
			envAssignments.push(`XDG_STATE_HOME=${options.xdgStateHome}`);
		}
		return [[...sudo, envBin, ...envAssignments, activate]];
	}

	return [[activate]];
}

const NIX_STORE_ENTRY_PATTERN = /^[0-9a-z]{32}-[A-Za-z0-9+._?=-]+$/;

/**
 * Verify that a freshly created build out-link resolves to a real top-level
 * Nix store directory containing an executable `activate` script inside the
 * store. Rejects missing/stale links, non-symlinks, subpaths, non-store paths,
 * and targets lacking an executable activation script.
 */
export async function verifyBuildOutputLink(
	outLinkPath: string,
	storeDir = "/nix/store",
): Promise<{ ok: true; outputPath: string } | { ok: false; reason: string }> {
	let linkStat;
	try {
		linkStat = await lstat(outLinkPath);
	} catch {
		return {
			ok: false,
			reason: `out-link was not created at ${outLinkPath}`,
		};
	}
	if (!linkStat.isSymbolicLink()) {
		return {
			ok: false,
			reason: `out-link at ${outLinkPath} is not a symlink`,
		};
	}

	let canonicalStoreDir: string;
	try {
		canonicalStoreDir = await realpath(storeDir);
	} catch {
		return {
			ok: false,
			reason: `Nix store directory does not exist at ${storeDir}`,
		};
	}

	let canonicalTarget: string;
	try {
		canonicalTarget = await realpath(outLinkPath);
	} catch {
		return {
			ok: false,
			reason: `out-link at ${outLinkPath} does not resolve to an existing store path`,
		};
	}

	if (dirname(canonicalTarget) !== canonicalStoreDir) {
		return {
			ok: false,
			reason: `out-link target ${canonicalTarget} is not a top-level entry under ${canonicalStoreDir}`,
		};
	}

	const entryName = basename(canonicalTarget);
	if (!NIX_STORE_ENTRY_PATTERN.test(entryName)) {
		return {
			ok: false,
			reason: `out-link target ${canonicalTarget} is not a valid Nix store path`,
		};
	}

	let targetStat;
	try {
		targetStat = await stat(canonicalTarget);
	} catch {
		return {
			ok: false,
			reason: `store target ${canonicalTarget} does not exist`,
		};
	}
	if (!targetStat.isDirectory()) {
		return {
			ok: false,
			reason: `store target ${canonicalTarget} is not a directory`,
		};
	}

	const activatePath = join(canonicalTarget, "activate");
	let activateReal: string;
	try {
		const activateStat = await stat(activatePath);
		if (!activateStat.isFile()) {
			return {
				ok: false,
				reason: `expected activation executable ${activatePath} is not a file`,
			};
		}
		await access(activatePath, constants.X_OK);
		activateReal = await realpath(activatePath);
	} catch {
		return {
			ok: false,
			reason: `missing or non-executable activation script at ${activatePath}`,
		};
	}

	if (!isWithinDirectory(canonicalStoreDir, activateReal)) {
		return {
			ok: false,
			reason: `activation script ${activatePath} resolves outside ${canonicalStoreDir}`,
		};
	}

	return { ok: true, outputPath: canonicalTarget };
}

/**
 * Atomically update a symlink (`last-build`) to point at `target` via a
 * same-directory temporary symlink and `rename`.
 */
async function updateSymlinkAtomic(
	linkPath: string,
	target: string,
): Promise<void> {
	const dir = dirname(linkPath);
	await ensureDir(dir);
	const tempLink = join(
		dir,
		`.${basename(linkPath)}.${crypto.randomUUID()}.tmp`,
	);
	await symlink(target, tempLink);
	try {
		await rename(tempLink, linkPath);
	} catch (error) {
		await rm(tempLink, { force: true }).catch(() => {});
		throw error;
	}
}

/**
 * Build the configuration into a fresh per-attempt GC-rooted out-link and
 * return the verified canonical store path.
 *
 * Each attempt uses a brand-new out-link path so a stale `last-build` from an
 * earlier run combined with a zero-exit command can never be mistaken for a
 * fresh build. Build-only retries stay here (up to 3 attempts, 4h each): check-
 * phase failures are retried with `DOT_DISABLE_CHECKS_PKGS` only when tied to
 * the failing derivation, while fixed-output hash mismatches are never retried.
 */
export async function buildConfiguration(
	options: BuildExecutionOptions,
): Promise<BuildExecutionResult> {
	const disabled = new Set<string>();
	const attempts = options.attempts ?? MAX_REBUILD_ATTEMPTS;
	const timeoutMs = options.timeoutMs ?? REBUILD_TIMEOUTS.buildMs;
	const storeDir = options.storeDir ?? "/nix/store";
	let lastLogPath = "";

	await ensureDir(dirname(options.outputLink));

	for (let attempt = 1; attempt <= attempts; attempt++) {
		const attemptLink = join(
			dirname(options.outputLink),
			`.${basename(options.outputLink)}.attempt-${process.pid}-${attempt}-${crypto.randomUUID()}`,
		);
		await rm(attemptLink, { force: true }).catch(() => {});

		const result = await runBuildAttempt(
			options,
			attemptLink,
			disabled,
			timeoutMs,
		);
		lastLogPath = result.logPath;

		if (result.timedOut) {
			await rm(attemptLink, { force: true }).catch(() => {});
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
			const verified = await verifyBuildOutputLink(attemptLink, storeDir);
			if (!verified.ok) {
				await rm(attemptLink, { force: true }).catch(() => {});
				printError(`Build produced an invalid output: ${verified.reason}`);
				return {
					code: 1,
					detail: verified.reason,
					logPath: result.logPath,
					outputPath: null,
					status: "FAILED",
					timedOut: false,
				};
			}

			await updateSymlinkAtomic(options.outputLink, verified.outputPath);
			if (!options.keepAttemptRoot) {
				await rm(attemptLink, { force: true }).catch(() => {});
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
				detail: `built ${verified.outputPath}`,
				logPath: result.logPath,
				outputPath: verified.outputPath,
				...(options.keepAttemptRoot ? { rootLink: attemptLink } : {}),
				status: "OK",
				timedOut: false,
			};
		}

		await rm(attemptLink, { force: true }).catch(() => {});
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

		const failedPackages = extractCheckFailedPackageNames(log);
		if (failedPackages.length === 0) {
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
 * failure. On Darwin, the previous system profile generation and live
 * `/run/current-system` target are captured beforehand; if `<path>/activate`
 * fails or throws, the profile generation is restored while it still points at
 * this attempt and `/run/current-system` is recovered if it moved. Darwin
 * activation reports OK only when BOTH links resolve to the built store path.
 */
export async function activateConfiguration(
	options: ActivationExecutionOptions,
): Promise<ActivationExecutionResult> {
	const privileged = options.privileged ??
		(options.platform === "darwin" || options.rootOnlyNix);
	const systemProfilePath = options.systemProfilePath ?? DARWIN_SYSTEM_PROFILE;
	const currentSystemPath = options.currentSystemPath ?? DARWIN_CURRENT_SYSTEM;
	const canonicalOutput = await resolveCanonicalPath(options.outputPath) ??
		options.outputPath;
	const cmdEnv = privileged
		? { ...options.extraEnv, ...privilegedPathEnv() }
		: options.extraEnv;

	const commands = activationCommands({
		activatePath: options.activatePath,
		envPath: options.envPath,
		nixConfigDir: options.nixConfigDir,
		nixEnvPath: options.nixEnvPath,
		outputPath: canonicalOutput,
		platform: options.platform,
		privileged,
		rootOnlyNix: options.rootOnlyNix,
		sudoPath: options.sudoPath,
		systemProfilePath,
		targetHome: options.targetHome,
		username: options.machineConfig?.username,
		xdgStateHome: options.xdgStateHome,
	});

	if (options.platform !== "darwin") {
		printInfo(`Activating ${canonicalOutput}`);
		const [activateCmd] = commands;
		let failureDetail: string | null = null;
		let failureCode = 1;
		try {
			const result = await runProcess(activateCmd!, {
				cwd: options.dotfilesDir,
				env: cmdEnv,
			});
			if (!result.success) {
				failureCode = result.code || 1;
				failureDetail = `activation failed (exit ${result.code})`;
				printError(
					`Activation failed with exit code ${result.code}: ${
						formatCommand(activateCmd!)
					}`,
				);
			}
		} catch (error) {
			failureCode = 1;
			const msg = error instanceof Error ? error.message : String(error);
			failureDetail = `activation threw: ${msg}`;
			printError(`Activation threw an error: ${msg}`);
		}

		const profilePath = options.homeProfilePath ??
			await resolveHomeManagerProfilePath(
				options.targetHome ?? process.env.HOME ?? "",
				options.machineConfig?.username ?? "",
				options.xdgStateHome ?? process.env.XDG_STATE_HOME,
			);
		const liveTarget = profilePath
			? await resolveCanonicalPath(profilePath)
			: null;

		if (failureDetail) {
			return {
				code: failureCode,
				detail: failureDetail,
				liveTarget,
				profileTarget: liveTarget,
				status: "FAILED",
			};
		}

		return {
			code: 0,
			detail: `activated ${canonicalOutput}`,
			liveTarget,
			profileTarget: liveTarget,
			status: "OK",
		};
	}

	// Darwin: capture previous profile generation and live target before mutation.
	const previousProfileLink = await readlink(systemProfilePath).catch(
		() => null,
	);
	const previousGeneration = parseDarwinGenerationNumber(previousProfileLink);
	const previousProfileTarget = await resolveCanonicalPath(systemProfilePath);
	const previousLiveTarget = await resolveCanonicalPath(currentSystemPath);

	const [profileSetCmd, activateCmd] = commands;
	printInfo(`Activating ${canonicalOutput}`);

	// Step 1: set the system profile link to the built store path.
	let profileSetFailed: { code: number; detail: string } | null = null;
	try {
		const setResult = await runProcess(profileSetCmd!, {
			cwd: options.dotfilesDir,
			env: cmdEnv,
		});
		if (!setResult.success) {
			profileSetFailed = {
				code: setResult.code || 1,
				detail: `profile update failed (exit ${setResult.code})`,
			};
			printError(
				`System profile update failed with exit code ${setResult.code}: ${
					formatCommand(profileSetCmd!)
				}`,
			);
		}
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		profileSetFailed = { code: 1, detail: `profile update threw: ${msg}` };
		printError(`System profile update threw an error: ${msg}`);
	}

	if (profileSetFailed) {
		const recovery = await recoverDarwinActivation({
			canonicalOutput,
			cmdEnv,
			currentSystemPath,
			dotfilesDir: options.dotfilesDir,
			nixEnvPath: options.nixEnvPath,
			previousActivatePath: options.previousActivatePath,
			previousGeneration,
			previousLiveTarget,
			previousProfileTarget,
			privileged,
			sudoPath: options.sudoPath,
			systemProfilePath,
		});
		return {
			code: profileSetFailed.code,
			detail: profileSetFailed.detail,
			liveTarget: recovery.liveTarget,
			profileTarget: recovery.profileTarget,
			recovery: recovery.recovery,
			status: "FAILED",
		};
	}

	// Step 2: run `<store-path>/activate` once (never retried, no timeout).
	let activateFailed: { code: number; detail: string } | null = null;
	try {
		const actResult = await runProcess(activateCmd!, {
			cwd: options.dotfilesDir,
			env: cmdEnv,
		});
		if (!actResult.success) {
			activateFailed = {
				code: actResult.code || 1,
				detail: `activation failed (exit ${actResult.code})`,
			};
			printError(
				`Activation failed with exit code ${actResult.code}: ${
					formatCommand(activateCmd!)
				}`,
			);
		}
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		activateFailed = { code: 1, detail: `activation threw: ${msg}` };
		printError(`Activation threw an error: ${msg}`);
	}

	if (activateFailed) {
		const recovery = await recoverDarwinActivation({
			canonicalOutput,
			cmdEnv,
			currentSystemPath,
			dotfilesDir: options.dotfilesDir,
			nixEnvPath: options.nixEnvPath,
			previousActivatePath: options.previousActivatePath,
			previousGeneration,
			previousLiveTarget,
			previousProfileTarget,
			privileged,
			sudoPath: options.sudoPath,
			systemProfilePath,
		});
		return {
			code: activateFailed.code,
			detail: activateFailed.detail,
			liveTarget: recovery.liveTarget,
			profileTarget: recovery.profileTarget,
			recovery: recovery.recovery,
			status: "FAILED",
		};
	}

	// Step 3: verify BOTH the system profile and `/run/current-system` resolve
	// to the exact built store path before reporting Darwin success.
	const finalProfileTarget = await resolveCanonicalPath(systemProfilePath);
	const finalLiveTarget = await resolveCanonicalPath(currentSystemPath);

	if (
		finalProfileTarget !== canonicalOutput ||
		finalLiveTarget !== canonicalOutput
	) {
		const mismatch =
			`activation exited 0 but links did not converge on ${canonicalOutput} (profile=${
				finalProfileTarget ?? "missing"
			}, live=${finalLiveTarget ?? "missing"})`;
		printError(mismatch);
		const recovery = await recoverDarwinActivation({
			canonicalOutput,
			cmdEnv,
			currentSystemPath,
			dotfilesDir: options.dotfilesDir,
			nixEnvPath: options.nixEnvPath,
			previousActivatePath: options.previousActivatePath,
			previousGeneration,
			previousLiveTarget,
			previousProfileTarget,
			privileged,
			sudoPath: options.sudoPath,
			systemProfilePath,
		});
		return {
			code: 1,
			detail: mismatch,
			liveTarget: recovery.liveTarget,
			profileTarget: recovery.profileTarget,
			recovery: recovery.recovery,
			status: "FAILED",
		};
	}

	return {
		code: 0,
		detail: `activated ${canonicalOutput}`,
		liveTarget: finalLiveTarget,
		profileTarget: finalProfileTarget,
		status: "OK",
	};
}

/**
 * Recover from a failed or partial Darwin activation:
 * - Restore the previous profile generation ONLY while the system profile still
 *   points at this attempt (never clobber an unrelated profile target).
 * - Re-activate the previous live generation ONLY if `/run/current-system`
 *   moved away from `previousLiveTarget` during the failed attempt.
 */
async function recoverDarwinActivation(params: {
	canonicalOutput: string;
	cmdEnv: Record<string, string>;
	currentSystemPath: string;
	dotfilesDir: string;
	nixEnvPath?: string;
	previousActivatePath?: string;
	previousGeneration: number | null;
	previousLiveTarget: string | null;
	previousProfileTarget: string | null;
	privileged: boolean;
	sudoPath?: string;
	systemProfilePath: string;
}): Promise<{
	liveTarget: string | null;
	profileTarget: string | null;
	recovery: RebuildActivationRecovery;
}> {
	const sudo = params.privileged
		? [params.sudoPath ?? "/usr/bin/sudo"]
		: [];
	const nixEnvBin = params.nixEnvPath ??
		"/nix/var/nix/profiles/default/bin/nix-env";

	const profileBefore = await resolveCanonicalPath(params.systemProfilePath);
	const liveBefore = await resolveCanonicalPath(params.currentSystemPath);

	let attempted = false;
	let profileRestored: boolean | null = null;
	let liveRecoveryAttempted = false;
	let liveRecovered: boolean | null = null;
	const notes: string[] = [];

	if (
		profileBefore === params.canonicalOutput &&
		(params.previousGeneration !== null ||
			(params.previousProfileTarget !== null &&
				params.previousProfileTarget !== params.canonicalOutput))
	) {
		attempted = true;
		const restoreCmd = params.previousGeneration !== null
			? [
				...sudo,
				nixEnvBin,
				"--profile",
				params.systemProfilePath,
				"--switch-generation",
				String(params.previousGeneration),
			]
			: [
				...sudo,
				nixEnvBin,
				"--profile",
				params.systemProfilePath,
				"--set",
				params.previousProfileTarget!,
			];

		printWarning(
			`Restoring previous system profile generation (${
				params.previousGeneration !== null
					? `generation ${params.previousGeneration}`
					: params.previousProfileTarget
			})`,
		);
		try {
			const res = await runProcess(restoreCmd, {
				cwd: params.dotfilesDir,
				env: params.cmdEnv,
			});
			const profileAfter = await resolveCanonicalPath(params.systemProfilePath);
			profileRestored = res.success &&
				(params.previousProfileTarget === null ||
					profileAfter === params.previousProfileTarget);
			notes.push(
				profileRestored
					? "profile restored"
					: `profile restore failed (exit ${res.code})`,
			);
		} catch (error) {
			profileRestored = false;
			notes.push(
				`profile restore threw: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	} else if (profileBefore === params.previousProfileTarget) {
		notes.push("profile unchanged");
	} else {
		notes.push(
			`profile restore skipped (profile points at ${
				profileBefore ?? "missing"
			}, not this attempt)`,
		);
	}

	if (
		params.previousLiveTarget !== null &&
		liveBefore !== params.previousLiveTarget
	) {
		attempted = true;
		liveRecoveryAttempted = true;
		const prevActivate = params.previousActivatePath ??
			join(params.previousLiveTarget, "activate");
		printWarning(
			`Live system link moved to ${
				liveBefore ?? "missing"
			}; attempting recovery with ${prevActivate}`,
		);
		try {
			const res = await runProcess([...sudo, prevActivate], {
				cwd: params.dotfilesDir,
				env: params.cmdEnv,
			});
			const liveAfter = await resolveCanonicalPath(params.currentSystemPath);
			liveRecovered = res.success && liveAfter === params.previousLiveTarget;
			notes.push(
				liveRecovered
					? "live target recovered"
					: `live recovery failed (exit ${res.code})`,
			);
		} catch (error) {
			liveRecovered = false;
			notes.push(
				`live recovery threw: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	} else {
		notes.push("live target unchanged");
	}

	const finalProfileTarget = await resolveCanonicalPath(
		params.systemProfilePath,
	);
	const finalLiveTarget = await resolveCanonicalPath(params.currentSystemPath);

	return {
		liveTarget: finalLiveTarget,
		profileTarget: finalProfileTarget,
		recovery: {
			attempted,
			detail: notes.join("; "),
			liveRecovered,
			liveRecoveryAttempted,
			profileRestored,
		},
	};
}

/** Parse a nix-darwin profile symlink target like `system-42-link` -> `42`. */
export function parseDarwinGenerationNumber(
	linkTarget: string | null,
): number | null {
	if (!linkTarget) return null;
	const match = /(?:^|\/)system-(\d+)-link$/.exec(linkTarget);
	if (!match?.[1]) return null;
	const num = Number.parseInt(match[1], 10);
	return Number.isSafeInteger(num) && num > 0 ? num : null;
}

async function resolveCanonicalPath(path: string): Promise<string | null> {
	try {
		return await realpath(path);
	} catch {
		return null;
	}
}

function isWithinDirectory(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel !== "" &&
		rel !== "." &&
		!isAbsolute(rel) &&
		rel !== ".." &&
		!rel.startsWith(`..${sep}`);
}

/** Build, then activate exactly the store path the build produced. */
async function runRebuild(
	context: RebuildContext,
	config: MachineConfig,
	report: RebuildReporter,
	options: {
		outputLink?: string;
		platform?: NodeJS.Platform;
	} = {},
): Promise<void> {
	const platform = options.platform ?? process.platform;
	const darwin = platform === "darwin";
	const outputLink = options.outputLink ?? rebuildOutputLinkPath();
	await ensureDir(dirname(outputLink));
	report.setOutputPath(outputLink);

	const targetHome = process.env.HOME ?? "";
	const extraEnv = darwin ? nixEnv(context) : {
		...nixEnv(context),
		HOME: targetHome,
		USER: config.username,
	};

	const bashPath = await resolveTrustedExecutable("bash") ?? "/bin/bash";
	const teePath = await resolveTrustedExecutable("tee") ?? "/usr/bin/tee";

	let nh: string[] = [];
	let sudoPath: string | undefined;
	let envPath: string | undefined;
	let nixPath: string | undefined;

	if (context.rootOnlyNix) {
		sudoPath = await requireTrustedExecutable("sudo");
		envPath = await requireTrustedExecutable("env");
		nixPath = await requireTrustedExecutable("nix");
		printInfo(
			"Building home-manager activationPackage via elevated nix build (root-only Nix host; no activation yet)",
		);
	} else {
		nh = await nhCommand([]);
		printInfo(
			`Building ${
				darwin ? "nix-darwin" : "home-manager"
			} configuration with nh (no activation yet)`,
		);
	}

	const buildStartedAt = performance.now();
	const build = await buildConfiguration({
		bashPath,
		dotfilesDir: context.dotfilesDir,
		envPath,
		extraEnv,
		flakeDir: context.flakeDir,
		keepAttemptRoot: true,
		machineConfig: config,
		nh,
		nixConfigDir: context.nixConfigDir,
		nixPath,
		outputLink,
		platform,
		rootOnlyNix: context.rootOnlyNix,
		sudoPath,
		targetHome,
		teePath,
	});
	report.record(
		"build",
		build.status,
		performance.now() - buildStartedAt,
		build.detail,
	);

	if (build.status === "FAILED") {
		const liveTarget = darwin
			? await resolveCanonicalPath(DARWIN_CURRENT_SYSTEM)
			: await resolveLinuxLiveTarget(targetHome, config.username);
		const profileTarget = darwin
			? await resolveCanonicalPath(DARWIN_SYSTEM_PROFILE)
			: liveTarget;
		report.setActivation({
			detail: "build failed",
			generation: liveTarget,
			liveTarget,
			path: null,
			profileTarget,
			status: "SKIPPED",
		});
		printError("Configuration build failed; nothing was activated.");
		throw new RebuildStepError(build.detail, {
			alreadyPrinted: true,
			detail: build.detail,
			exitCode: build.code || 1,
			step: "build",
		});
	}

	// Hold the fresh per-attempt GC root alive until activation finishes setting
	// the system/home-manager profile (which is itself a permanent GC root).
	try {
		const activationSudo = darwin || context.rootOnlyNix
			? sudoPath ?? await requireTrustedExecutable("sudo")
			: undefined;
		const activationEnv = context.rootOnlyNix
			? envPath ?? await requireTrustedExecutable("env")
			: undefined;
		const activationNixEnv = darwin
			? await requireTrustedExecutable("nix-env")
			: undefined;

		const activationStartedAt = performance.now();
		const activation = await activateConfiguration({
			dotfilesDir: context.dotfilesDir,
			envPath: activationEnv,
			extraEnv,
			machineConfig: config,
			nixConfigDir: context.nixConfigDir,
			nixEnvPath: activationNixEnv,
			outputPath: build.outputPath,
			platform,
			rootOnlyNix: context.rootOnlyNix,
			sudoPath: activationSudo,
			targetHome,
			xdgStateHome: process.env.XDG_STATE_HOME,
		});
		report.record(
			"activate",
			activation.status,
			performance.now() - activationStartedAt,
			activation.detail,
		);

		if (activation.status === "FAILED") {
			report.setActivation({
				detail: activation.detail,
				generation: activation.liveTarget,
				liveTarget: activation.liveTarget,
				path: build.outputPath,
				profileTarget: activation.profileTarget,
				recovery: activation.recovery,
				status: "FAILED",
			});
			printError(
				`Activation failed after the build succeeded (profile=${
					activation.profileTarget ?? "unknown"
				}, live=${
					activation.liveTarget ?? "unknown"
				}${
					activation.recovery?.detail
						? `, recovery: ${activation.recovery.detail}`
						: ""
				}). Partial activation side effects or Tuckr checkout changes may remain; inspect last-rebuild.json.`,
			);
			throw new RebuildStepError(activation.detail, {
				alreadyPrinted: true,
				detail: activation.detail,
				exitCode: activation.code || 1,
				step: "activate",
			});
		}

		report.setActivation({
			detail: activation.detail,
			generation: activation.liveTarget,
			liveTarget: activation.liveTarget,
			path: build.outputPath,
			profileTarget: activation.profileTarget,
			status: "OK",
		});
		printSuccess("Configuration rebuilt successfully");
		printInfo(
			darwin
				? "Both system (darwin) and user (home-manager) configurations have been updated."
				: "Home-manager configuration has been updated.",
		);
	} finally {
		if (build.rootLink) {
			await rm(build.rootLink, { force: true }).catch(() => {});
		}
	}
}

async function resolveLinuxLiveTarget(
	home: string,
	username: string,
): Promise<string | null> {
	const profilePath = await resolveHomeManagerProfilePath(
		home,
		username,
		process.env.XDG_STATE_HOME,
	);
	return profilePath ? await resolveCanonicalPath(profilePath) : null;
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
	"installCheckPhase failed",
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
 * log. Uses a controlled non-login shell (`--noprofile --norc`) with an
 * explicit PATH rather than `bash -lc`, and runs inside a detached process
 * group so the wall-clock budget can terminate the build and every descendant.
 */
async function runBuildAttempt(
	options: BuildExecutionOptions,
	attemptLink: string,
	disabled: Set<string>,
	timeoutMs: number,
): Promise<{
	success: boolean;
	code: number;
	logPath: string;
	timedOut: boolean;
}> {
	const logPath = await createTempLogFile();
	const disabledList = [...disabled].join(" ");
	const args = options.rootOnlyNix && options.platform !== "darwin"
		? rootOnlyLinuxBuildArgs({
			disabledChecksPkgs: disabledList,
			envPath: options.envPath,
			flakeDir: options.flakeDir,
			machineConfig: options.machineConfig,
			nixConfigDir: options.nixConfigDir ??
				options.extraEnv.NIX_USER_CONFIG_DIR ?? "",
			nixPath: options.nixPath,
			outputLink: attemptLink,
			sudoPath: options.sudoPath,
			targetHome: options.targetHome ?? options.extraEnv.HOME ??
				process.env.HOME ?? "",
		})
		: nhBuildArgs({
			flakeDir: options.flakeDir,
			machineConfig: options.machineConfig,
			nh: options.nh,
			outputLink: attemptLink,
			platform: options.platform,
		});

	const bashBin = options.bashPath ?? "/bin/bash";
	const teeBin = options.teePath ?? "/usr/bin/tee";
	const inner = shellCommand(args);
	const prelude = options.platform === "darwin" ? "ulimit -n 10240; " : "";
	const wrapped = `${prelude}set -o pipefail; ${inner} 2>&1 | ${
		shellQuote(teeBin)
	} ${shellQuote(logPath)}`;
	const baseEnv = options.rootOnlyNix
		? { ...options.extraEnv, ...privilegedPathEnv() }
		: {
			...options.extraEnv,
			DOT_DISABLE_CHECKS_PKGS: disabledList,
			PATH: options.extraEnv.PATH ?? process.env.PATH ??
				privilegedPathEnv().PATH,
		};

	const result = await runProcess(
		[bashBin, "--noprofile", "--norc", "-c", wrapped],
		{
			cwd: options.dotfilesDir,
			env: baseEnv,
			killGraceMs: options.killGraceMs,
			timeoutMs,
		},
	);
	return {
		code: result.code,
		logPath,
		success: result.success,
		timedOut: result.timedOut,
	};
}

// Match modern Nix and nh failure diagnostics naming a failing `.drv`.
// `[^"'\s/]+` stays greedy within one store entry name (handling multi-hyphen
// names like `kubernetes-helm`) without crossing quotes or spaces to another drv.
const FAILING_DRV_LINE_PATTERN =
	/(?:cannot build|builder for|build of|derivation)\s+['"]?(\/nix\/store\/[0-9a-z]+-([^"'\s/]+)-v?\d[^"'\s/]*\.drv)['"]?/i;

/**
 * Extract failing nixpkgs package names whose OWN failure context shows a
 * check-phase failure (and not a fixed-output hash mismatch).
 *
 * Accepts current Nix / Determinate Nix diagnostics (`builder for '...drv'
 * failed`, `cannot build '...drv'`, `build of '...drv' failed`) and associates
 * check-phase markers with each failing derivation rather than scanning the
 * entire log globally, so an unrelated earlier warning cannot trigger retries
 * for a compile failure in a different package.
 */
export function extractCheckFailedPackageNames(log: string): string[] {
	const lines = log.split(/\r?\n/);
	const failingLines: Array<{ index: number; name: string }> = [];

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const match = line.match(FAILING_DRV_LINE_PATTERN);
		if (!match?.[2]) continue;
		// Require a failure verb on the same line when matching "derivation".
		if (
			!/cannot build|failed/i.test(line)
		) {
			continue;
		}
		failingLines.push({ index: i, name: match[2] });
	}

	const names = new Set<string>();
	for (let entryIdx = 0; entryIdx < failingLines.length; entryIdx++) {
		const { index, name } = failingLines[entryIdx]!;
		if (NON_PACKAGE_HINTS.some((hint) => name.includes(hint))) continue;

		const prevFailureIndex = entryIdx > 0
			? failingLines[entryIdx - 1]!.index
			: -1;
		const nextFailureIndex = entryIdx + 1 < failingLines.length
			? failingLines[entryIdx + 1]!.index
			: lines.length;

		// Check lines in this derivation's bounded context window (both before
		// for nh/nom logs and after for Nix's "last N log lines:" trailer),
		// stopping at neighboring failing derivations so errors never bleed
		// across packages.
		const start = Math.max(prevFailureIndex + 1, index - 40);
		const end = Math.min(nextFailureIndex, index + 40);
		const contextLines = lines.slice(start, end);

		// Also include lines prefixed with `<pkg>>` or `<pkg>-<ver>>` emitted
		// by nix-output-monitor / nh.
		const prefixedLines = lines.filter((line) => {
			const gt = line.indexOf(">");
			if (gt <= 0) return false;
			const prefix = line.slice(0, gt);
			return prefix === name || prefix.startsWith(`${name}-`);
		});
		const combined = [...contextLines, ...prefixedLines].join("\n");

		if (isFixedOutputMismatch(combined)) continue;
		if (CHECK_FAILURE_MARKERS.some((marker) => combined.includes(marker))) {
			names.add(name);
		}
	}

	return [...names];
}

async function nhCommand(args: string[]): Promise<string[]> {
	const nhBin = await findExecutable("nh");
	if (nhBin) {
		return [nhBin, ...args];
	}

	printInfo("nh not found, using nix run nixpkgs#nh for first-time setup");
	return ["nix", "run", "nixpkgs#nh", "--", ...args];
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
	options: {
		outputLink?: string;
		plannedMachineChanges?: string[];
		platform?: NodeJS.Platform;
	} = {},
) {
	const platform = options.platform ?? process.platform;
	const outputLink = options.outputLink ?? rebuildOutputLinkPath();
	const commands: CommandSpec[] = [];

	if (opts.update) {
		commands.push({
			args: context.rootOnlyNix
				? [
					"sudo",
					"env",
					`NIX_USER_CONFIG_DIR=${context.nixConfigDir}`,
					"nix",
					"flake",
					"update",
					"--flake",
					context.flakeDir,
				]
				: ["nix", "flake", "update", "--flake", context.flakeDir],
		});
	}

	if (!opts.skipCheck) {
		commands.push({
			args: context.rootOnlyNix
				? [
					"sudo",
					"env",
					`NIX_USER_CONFIG_DIR=${context.nixConfigDir}`,
					"nix",
					"flake",
					"check",
					context.flakeDir,
					"--impure",
				]
				: ["nix", "flake", "check", context.flakeDir, "--impure"],
		});
	}

	if (platform === "darwin") {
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
				outputLink,
			],
		});
	} else if (context.rootOnlyNix) {
		commands.push({
			args: rootOnlyLinuxBuildArgs({
				flakeDir: context.flakeDir,
				machineConfig: config,
				nixConfigDir: context.nixConfigDir,
				outputLink,
				targetHome: process.env.HOME ?? `/home/${config.username}`,
			}),
		});
	} else {
		commands.push({
			args: [
				"nh",
				"home",
				"build",
				context.flakeDir,
				"-c",
				`${config.username}@${config.system}`,
				"--impure",
				"-o",
				outputLink,
			],
		});
	}

	printHeader("Rebuild plan");
	for (const change of options.plannedMachineChanges ?? []) {
		console.log(`machine.nix: ${change}`);
	}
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
		platform === "darwin"
			? `activate exactly the built out-link target: sudo nix-env --profile ${DARWIN_SYSTEM_PROFILE} --set <store-path> && sudo <store-path>/activate`
			: context.rootOnlyNix
			? `activate exactly the built out-link target: sudo env HOME=${
				process.env.HOME ?? `/home/${config.username}`
			} USER=${config.username} NIX_USER_CONFIG_DIR=${context.nixConfigDir} <store-path>/activate`
			: "activate exactly the built out-link target: <store-path>/activate",
	);
}

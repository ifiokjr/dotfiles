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
	realpath,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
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
import { exists } from "../lib/fs.ts";
import {
	findManagedSkillConflicts,
	type ManagedSkillSource,
	type ManagedSkillSyncResult,
	manifestSkillNames,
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
	SCULTA_SOURCE,
	syncScultaSkills,
	verifyScultaSkillDeployment,
} from "../lib/sculta.ts";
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

interface RebuildOptions {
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

export interface MachineConfig {
	alwaysOn: boolean;
	isDesktop: boolean;
	lite: boolean;
	presets: string[];
	system: string;
	unattendedSudo: boolean;
	username: string;
}

interface RebuildContext {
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
		"Fast-forward the dotfiles checkout when it is safe, and align Determinate Nix with the tracked version pin before rebuilding",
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

		// `--dry-run` is strictly read-only: it returns before the logged
		// re-exec, the checkout update, and any machine.nix write.
		if (opts.dryRun) {
			await runDryRun(opts);
			return;
		}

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

		prependBootstrapPath();
		const rootOnlyNix = await isRootOnlyNix();
		const context: RebuildContext = {
			dotfilesDir,
			flakeDir,
			nixConfigDir,
			rootOnlyNix,
		};

		printHeader("Rebuilding system configuration");

		if (opts.latest) {
			await updateDotfilesRepo(context, opts);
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
			process.exit(1);
		}

		await ensureNixAvailable();

		const keepalive = await ensureSudoSession();
		let updateOutcome: RebuildUpdateOutcome | null = null;

		try {
			await syncDeterminateNixVersion(context, opts);
			await maybeInstallOsUpdates(opts);
			updateOutcome = await maybeUpdateFlake(context, config, opts);
			await maybeCheckFlake(
				context,
				opts,
				updateOutcome?.flake.checked === true,
			);
			await runRebuild(
				context,
				config,
				updateOutcome?.flake.disabledChecks,
			);
			// `--update` settles pnpm permissions right after the global
			// update; every other rebuild only reaches this check after the
			// home-manager activation synced the managed pnpm project.
			if (!opts.update) {
				await settlePendingPnpmPermissions(opts);
			}
			await installDotfilesCli({ dotfilesDir: context.dotfilesDir });
			// The rebuild may have changed the installed tool set, so regenerate or
			// clean the shell integrations to match (atuin/starship/...).
			await refreshShellIntegrations(context.dotfilesDir);
			await cleanupRemovedScripts();
			await maybeCommitRebuildChanges(context, opts);
		} finally {
			stopSudoKeepalive(keepalive);
		}

		if (opts.groups) {
			printWarning(
				"Native --groups deployment is not implemented yet; rebuild completed without group redeploy filtering.",
			);
		}
		if (updateOutcome?.flake.status === "ROLLED_BACK") {
			printWarning(
				`Flake update rolled back: ${updateOutcome.flake.detail}. Re-run dot rebuild --update after fixing the error above.`,
			);
		}
		if (updateOutcome && updateOutcome.failedSkillSources.length > 0) {
			printWarning(
				`Managed agent skill sync failed for: ${
					updateOutcome.failedSkillSources.join(", ")
				}; kept their previously committed files. Re-run dot rebuild --update after fixing the error above.`,
			);
		}
	});

/**
 * Read-only dry run: resolve paths and compute the machine configuration and
 * rebuild plan in memory without re-execing through the log, fetching or
 * merging git, generating `machine.nix`, or building anything.
 */
async function runDryRun(opts: RebuildOptions) {
	const deployedDir = await resolveDeployedDotfilesDir();
	const dotfilesDir = deployedDir ?? await resolveDotfilesDir();
	const nixConfigDir = await resolveNixConfigDir(dotfilesDir);
	const flakeDir = await realpath(nixConfigDir).catch(() => nixConfigDir);
	const machinePath = await resolveMachineConfigPath(nixConfigDir);

	printInfo(`Using dotfiles checkout: ${dotfilesDir}`);
	const rootOnlyNix = await isRootOnlyNix();
	const context: RebuildContext = {
		dotfilesDir,
		flakeDir,
		nixConfigDir,
		rootOnlyNix,
	};

	printHeader("Rebuilding system configuration (dry run)");

	const planned = await planMachineConfig(machinePath, opts);
	if (!planned.ok) {
		printError(planned.error);
		process.exit(1);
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

	printPlan(context, planned.config, opts, planned.plannedChanges);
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

/** Result of the `--latest` checkout update. */
export interface CheckoutUpdate {
	detail: string;
	status: "OK" | "SKIPPED";
}

/** Optional hooks for deterministic race testing in `updateDotfilesRepo`. */
export interface UpdateDotfilesHooks {
	/** Called after the pre-checks pass and immediately before the merge. */
	beforeMerge?: () => Promise<void> | void;
	/** Override the `git` binary (tests simulate a failing git). */
	gitBin?: string;
}

interface GitCapture {
	code: number;
	ok: boolean;
	stdout: string;
}

/** Run a read-only git command, treating a spawn failure as a failed check. */
async function captureGit(args: string[], cwd: string): Promise<GitCapture> {
	try {
		const result = await runCommand(args, {
			cwd,
			stdin: "null",
			stdout: "piped",
			stderr: "null",
		});
		return {
			code: result.code,
			ok: result.success,
			stdout: (result.stdout ?? "").trim(),
		};
	} catch {
		return { code: -1, ok: false, stdout: "" };
	}
}

/**
 * Update the dotfiles checkout for `--latest` without destroying local work.
 *
 * The ordinary path only fast-forwards a clean `main` that is an ancestor of
 * the fetched `origin/main`. Any other state (dirty tree, another branch,
 * detached HEAD, local commits, diverged history, or a failed git check) skips
 * the update, says why, and lets the rebuild continue on the current checkout.
 * Only `--force` may reset and clean, and that is announced.
 */
export async function updateDotfilesRepo(
	context: RebuildContext,
	opts: RebuildOptions,
	hooks: UpdateDotfilesHooks = {},
): Promise<CheckoutUpdate> {
	const git = hooks.gitBin ?? "git";
	if (opts.force) return await forceUpdateDotfilesRepo(context, git);

	const fetched = await captureGit([git, "fetch", "origin"], context.dotfilesDir);
	if (!fetched.ok) {
		return skipUpdate(`git fetch failed (exit ${fetched.code})`);
	}

	const branch = await captureGit(
		[git, "branch", "--show-current"],
		context.dotfilesDir,
	);
	if (!branch.ok) {
		return skipUpdate(
			`git branch --show-current failed (exit ${branch.code})`,
		);
	}
	if (branch.stdout !== "main") {
		return skipUpdate(
			branch.stdout ? `on branch ${branch.stdout}` : "detached HEAD",
		);
	}

	// `--untracked-files=all` reports individual files inside untracked
	// directories, and a failed status command must fail safe rather than look
	// like an empty (clean) tree.
	const status = await captureGit(
		[git, "status", "--porcelain", "--untracked-files=all"],
		context.dotfilesDir,
	);
	if (!status.ok) {
		return skipUpdate(`git status failed (exit ${status.code})`);
	}
	if (status.stdout !== "") {
		return skipUpdate("working tree has local changes");
	}

	const targetRes = await captureGit(
		[git, "rev-parse", "--verify", "refs/remotes/origin/main"],
		context.dotfilesDir,
	);
	if (!targetRes.ok || !targetRes.stdout) {
		return skipUpdate("origin/main is unresolvable after fetching");
	}
	const target = targetRes.stdout;

	const headRes = await captureGit(
		[git, "rev-parse", "HEAD"],
		context.dotfilesDir,
	);
	if (!headRes.ok || !headRes.stdout) {
		return skipUpdate(`git rev-parse HEAD failed (exit ${headRes.code})`);
	}
	const head = headRes.stdout;

	if (head === target) {
		printSuccess("Dotfiles checkout is already up to date");
		return { detail: "already up to date", status: "OK" };
	}

	const ancestor = await captureGit(
		[git, "merge-base", "--is-ancestor", head, target],
		context.dotfilesDir,
	);
	if (ancestor.code !== 0 && ancestor.code !== 1) {
		return skipUpdate(
			`git merge-base --is-ancestor failed (exit ${ancestor.code})`,
		);
	}
	if (ancestor.code === 1) {
		const ahead = await captureGit(
			[git, "merge-base", "--is-ancestor", target, head],
			context.dotfilesDir,
		);
		if (ahead.code !== 0 && ahead.code !== 1) {
			return skipUpdate(
				`git merge-base --is-ancestor failed (exit ${ahead.code})`,
			);
		}
		return skipUpdate(
			ahead.code === 0
				? "local main is ahead of origin/main"
				: "local main and origin/main diverged",
		);
	}

	await hooks.beforeMerge?.();

	// Revalidate branch, HEAD, and the working tree immediately before
	// merging, so a concurrent checkout change cannot make `--ff-only` update
	// the wrong ref.
	const [branchNow, headNow, statusNow] = await Promise.all([
		captureGit([git, "branch", "--show-current"], context.dotfilesDir),
		captureGit([git, "rev-parse", "HEAD"], context.dotfilesDir),
		captureGit(
			[git, "status", "--porcelain", "--untracked-files=all"],
			context.dotfilesDir,
		),
	]);
	if (!branchNow.ok || !headNow.ok || !statusNow.ok) {
		return skipUpdate("pre-merge git validation failed");
	}
	if (branchNow.stdout !== "main") {
		return skipUpdate(
			`checkout changed before merge (${
				branchNow.stdout ? `now on branch ${branchNow.stdout}` : "detached HEAD"
			})`,
		);
	}
	if (headNow.stdout !== head) return skipUpdate("HEAD moved before merge");
	if (statusNow.stdout !== "") {
		return skipUpdate("working tree changed before merge");
	}

	const shortSha = target.slice(0, 12);
	printInfo(`Fast-forwarding dotfiles to ${shortSha}`);
	// `--no-autostash` stops a user's merge.autoStash setting from hiding a
	// dirty tree, and `--no-overwrite-ignore` stops newly tracked upstream
	// files from silently clobbering local gitignored files.
	const merged = await runCommand(
		[
			git,
			"merge",
			"--ff-only",
			"--no-autostash",
			"--no-overwrite-ignore",
			target,
		],
		{ cwd: context.dotfilesDir, stdout: "piped", stderr: "null" },
	);
	if (!merged.success) {
		return skipUpdate(
			`git merge --ff-only ${shortSha} failed (exit ${merged.code})`,
		);
	}
	printSuccess(`Fast-forwarded dotfiles to ${shortSha}`);
	return { detail: `fast-forwarded to ${shortSha}`, status: "OK" };
}

/** Announce a skipped update and let the rebuild continue on this checkout. */
function skipUpdate(reason: string): CheckoutUpdate {
	printWarning(`update skipped (${reason}); preserving local work`);
	return { detail: reason, status: "SKIPPED" };
}

/** `--force` is the only path allowed to discard local work. */
async function forceUpdateDotfilesRepo(
	context: RebuildContext,
	git = "git",
): Promise<CheckoutUpdate> {
	printInfo("Hard-resetting dotfiles to origin/main (--force)");
	await runRequired({
		args: [git, "fetch", "origin"],
		cwd: context.dotfilesDir,
	});
	await runRequired({
		args: [git, "checkout", "main"],
		cwd: context.dotfilesDir,
	});
	await runRequired({
		args: [git, "reset", "--hard", "origin/main"],
		cwd: context.dotfilesDir,
	});
	await runRequired({
		args: [git, "clean", "-fd"],
		cwd: context.dotfilesDir,
	});
	return { detail: "hard-reset to origin/main (--force)", status: "OK" };
}

function collectMachineUpdates(
	opts: RebuildOptions,
): Array<[string, boolean]> {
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

interface MachineIdentity {
	hostname: string;
	system: string;
	username: string;
}

async function defaultMachineIdentity(): Promise<MachineIdentity> {
	const username = process.env.USER ??
		(await captureCommand(["whoami"], process.cwd()) || "unknown");
	const system = `${detectArch()}-${
		process.platform === "darwin" ? "darwin" : "linux"
	}`;
	// Fleet convention: the machine hostname matches the account name (e.g.
	// mini01). The nix-darwin activation enforces ComputerName/HostName from
	// this value on every rebuild, correcting Setup Assistant defaults like
	// "mini01’s Mac mini" or DHCP-derived names like "192".
	return { hostname: sanitizeHostname(username), system, username };
}

function renderDefaultMachineNix(identity: MachineIdentity): string {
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
 * listing every write a live run would perform without touching disk.
 */
export async function planMachineConfig(
	machinePath: string,
	opts: RebuildOptions,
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
		const identity = await defaultMachineIdentity();
		content = renderDefaultMachineNix(identity);
		plannedChanges.push(
			`would generate ${machinePath} (Username=${identity.username}, System=${identity.system}, Hostname=${identity.hostname})`,
		);
	}

	const updates = collectMachineUpdates(opts);
	for (const [field, value] of updates) {
		content = setBooleanField(content, field, value);
		plannedChanges.push(`would set ${field} = ${value} in ${machinePath}`);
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

	const config = parseMachineConfig(content);
	if (!config) {
		return {
			error:
				`Failed to read username or system from ${machinePath}; check that machine.nix is properly formatted`,
			ok: false,
		};
	}

	return {
		config,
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

	const identity = await defaultMachineIdentity();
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

async function readMachineConfig(machinePath: string): Promise<MachineConfig> {
	const content = await readFile(machinePath, "utf8");
	const config = parseMachineConfig(content);

	if (!config) {
		printError("Failed to read username or system from machine.nix");
		printWarning("Please check that machine.nix is properly formatted");
		process.exit(1);
	}

	return config;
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

async function ensureNixAvailable() {
	const { success } = await runCommand(["nix", "--version"]);
	if (!success) {
		printError("nix not found after bootstrapping PATH");
		process.exit(1);
	}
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
		const check = await runCommand(["determinate-nixd", "version"], {
			stderr: "null",
			stdout: "piped",
		});
		output = check.stdout?.trim() ? check.stdout : undefined;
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
 * a warning instead of blocking the rebuild. A failed `determinate-nixd
 * upgrade` command (for example a transient download error) also warns,
 * keeps the installed version, leaves the pin unchanged, and continues; a
 * version mismatch after a successful install command remains fatal.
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
	const upgrade = await runCommand(
		["sudo", "determinate-nixd", "upgrade", "--version", `v${target}`],
		{ env: privilegedPathEnv() },
	);
	if (!upgrade.success) {
		printWarning(
			`Failed to install Determinate Nix ${target} (exit code ${upgrade.code}); keeping ${installation.current} and the existing pin`,
		);
		return;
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

/** Result of one `nix flake update` validation attempt. */
export interface FlakeUpdateResult {
	/** True when the lock changed and passed `nix flake check` and the build. */
	checked: boolean;
	/** Packages whose check phases the validation build had to disable. */
	disabledChecks: ReadonlySet<string>;
	detail: string;
	status: "OK" | "ROLLED_BACK" | "SKIPPED";
}

/** Optional hooks for deterministic command testing in `updateFlakeInputs`. */
export interface FlakeUpdateHooks {
	nixBin?: string;
	/** Run `nix flake check` as part of validation (default true). */
	validateCheck?: boolean;
}

/**
 * Flake attribute path for the target system closure, without `.drvPath`.
 *
 * `nix flake check` alone does not force these derivations: it reports
 * `homeConfigurations` and `darwinConfigurations` as evaluated while a
 * removed package attribute (e.g. a `throw` in nixpkgs' aliases) or a broken
 * upstream build stays unevaluated until `nh switch` builds the toplevel.
 * Building this attribute here catches those failures before keeping or
 * committing the lock.
 */
export function systemDerivationAttr(
	config: Pick<MachineConfig, "system" | "username">,
): string {
	if (config.system.endsWith("-darwin")) {
		return "darwinConfigurations.default.config.system.build.toplevel";
	}
	return `homeConfigurations."${config.username}@${config.system}".activationPackage`;
}

async function runFlakeCheck(
	context: RebuildContext,
	nix = "nix",
): Promise<{ code: number; ok: boolean }> {
	const args = withSudoIfNeeded(context, [
		nix,
		"flake",
		"check",
		context.flakeDir,
		"--impure",
	]).args;
	const result = await runCommand(args, {
		cwd: context.dotfilesDir,
		env: nixEnv(context),
	});
	return { code: result.code, ok: result.success };
}

async function restoreFlakeLock(
	lockPath: string,
	previousLock: string | null,
): Promise<void> {
	if (previousLock === null) return;
	const current = await readFile(lockPath, "utf8").catch(() => null);
	if (current === previousLock) return;
	await writeFile(lockPath, previousLock, "utf8");
}

/** Read the committed flake.lock, or null when unavailable or untracked. */
async function readCommittedFlakeLock(
	context: RebuildContext,
): Promise<string | null> {
	const result = await runCommand(
		["git", "-C", context.flakeDir, "show", "HEAD:./flake.lock"],
		{
			cwd: context.dotfilesDir,
			stdin: "null",
			stdout: "piped",
			stderr: "null",
		},
	).catch(() => null);
	if (!result?.success) return null;
	return result.stdout ?? null;
}

function validationBuildSpec(
	context: RebuildContext,
	config: Pick<MachineConfig, "system" | "username">,
	nix: string,
): RebuildAttemptSpec {
	return {
		args: withSudoIfNeeded(context, [
			nix,
			"build",
			"--no-link",
			"--impure",
			"--no-write-lock-file",
			`${context.flakeDir}#${systemDerivationAttr(config)}`,
		]).args,
		context,
		extraEnv: nixEnv(context),
		ulimit: process.platform === "darwin",
	};
}

/** Restore the pre-update lock and report why the update was discarded. */
async function rollbackFlakeUpdate(
	context: RebuildContext,
	config: Pick<MachineConfig, "system" | "username">,
	nix: string,
	lockPath: string,
	previousLock: string | null,
	reason: string,
): Promise<FlakeUpdateResult> {
	if (previousLock === null) {
		printWarning(
			`Updated flake inputs ${reason}; no previous flake.lock is available to restore`,
		);
		return {
			checked: false,
			detail: `updated flake inputs ${reason}`,
			disabledChecks: new Set(),
			status: "SKIPPED",
		};
	}

	await restoreFlakeLock(lockPath, previousLock);
	const committedLock = await readCommittedFlakeLock(context);
	if (committedLock === null || committedLock === previousLock) {
		printWarning(
			`Updated flake inputs ${reason}; restored the previous flake.lock and continuing with the existing inputs. Fix the error above, then re-run dot rebuild --update.`,
		);
		return {
			checked: false,
			detail: `updated flake inputs ${reason}; restored previous flake.lock`,
			disabledChecks: new Set(),
			status: "ROLLED_BACK",
		};
	}

	printWarning(
		`Updated flake inputs ${reason}; the restored previous flake.lock differs from the committed one, so validating it before continuing`,
	);
	const build = await runWithCheckRetry(
		validationBuildSpec(context, config, nix),
	);
	if (build.ok) {
		return {
			checked: false,
			detail:
				`updated flake inputs ${reason}; kept the restored uncommitted flake.lock (validated)`,
			disabledChecks: build.disabled,
			status: "ROLLED_BACK",
		};
	}

	const savedPath = join(
		tmpdir(),
		`dot-rebuild-flake.lock-${crypto.randomUUID()}.bak`,
	);
	await writeFile(savedPath, previousLock, "utf8");
	await writeFile(lockPath, committedLock, "utf8");
	printWarning(
		`The restored uncommitted flake.lock also failed to build (exit ${build.code}); replaced it with the committed flake.lock and saved the previous content to ${savedPath}`,
	);
	return {
		checked: false,
		detail: `updated flake inputs ${reason}; the restored uncommitted flake.lock also failed to build (exit ${build.code}), so the committed flake.lock is now in place (previous lock saved to ${savedPath})`,
		disabledChecks: new Set(),
		status: "ROLLED_BACK",
	};
}

/**
 * Refresh flake.lock and verify the updated inputs still build the target
 * system closure.
 *
 * Upstream nixpkgs removes and renames packages every week, and upstream
 * builds can break or a fixed-output hash can go stale, so an unguarded
 * `nix flake update` regularly leaves a lock that fails at `nh switch`. When
 * the updated lock fails `nix flake check` or the target-closure build,
 * restore the previous flake.lock and let the rebuild continue on the last
 * known-good inputs instead of failing the whole run; the error above tells
 * the user what to fix before updating again. The validation build shares the
 * check-phase retry handling with the rebuild so one flaky upstream test does
 * not discard the whole update.
 */
export async function updateFlakeInputs(
	context: RebuildContext,
	config: Pick<MachineConfig, "system" | "username">,
	hooks: FlakeUpdateHooks = {},
): Promise<FlakeUpdateResult> {
	const nix = hooks.nixBin ?? "nix";
	const lockPath = join(context.flakeDir, "flake.lock");
	const previousLock = await readFile(lockPath, "utf8").catch(() => null);

	printInfo("Updating flake inputs");
	const updateCommand = withSudoIfNeeded(context, [
		nix,
		"flake",
		"update",
		"--flake",
		context.flakeDir,
	]);
	const update = await runCommand(updateCommand.args, {
		cwd: context.dotfilesDir,
		env: nixEnv(context),
	});

	if (!update.success) {
		await restoreFlakeLock(lockPath, previousLock);
		printWarning(
			`Flake update failed (exit ${update.code}); keeping the previous flake.lock`,
		);
		return {
			checked: false,
			detail: `nix flake update failed (exit ${update.code})`,
			disabledChecks: new Set(),
			status: "SKIPPED",
		};
	}

	const currentLock = await readFile(lockPath, "utf8").catch(() => null);
	if (currentLock === previousLock) {
		printSuccess("Flake lock is already up to date");
		return {
			checked: false,
			detail: "flake lock unchanged",
			disabledChecks: new Set(),
			status: "OK",
		};
	}

	printSuccess("Flake lock updated");
	if (hooks.validateCheck !== false) {
		const check = await runFlakeCheck(context, nix);
		if (!check.ok) {
			return await rollbackFlakeUpdate(
				context,
				config,
				nix,
				lockPath,
				previousLock,
				`failed flake check (exit ${check.code})`,
			);
		}
	}

	printInfo("Building the updated target configuration");
	const build = await runWithCheckRetry(
		validationBuildSpec(context, config, nix),
	);
	if (!build.ok) {
		return await rollbackFlakeUpdate(
			context,
			config,
			nix,
			lockPath,
			previousLock,
			`failed to build (exit ${build.code}); build log: ${build.logPath}`,
		);
	}

	return {
		checked: hooks.validateCheck !== false,
		detail: hooks.validateCheck !== false
			? "flake lock updated and validated"
			: "flake lock updated and built",
		disabledChecks: build.disabled,
		status: "OK",
	};
}

interface RebuildUpdateOutcome {
	failedSkillSources: string[];
	flake: FlakeUpdateResult;
}

async function maybeUpdateFlake(
	context: RebuildContext,
	config: MachineConfig,
	opts: RebuildOptions,
): Promise<RebuildUpdateOutcome | null> {
	if (!opts.update) return null;

	const flake = await updateFlakeInputs(context, config, {
		validateCheck: !opts.skipCheck,
	});

	await maybeUpdatePnpmGlobals();
	// pnpm 12 records pending build-script and skill permissions during the
	// install above. Settle them before the activation sync so a rebuild does
	// not end with packages still awaiting approval.
	await settlePendingPnpmPermissions(opts);
	const failedSkillSources = await updateManagedAgentSkills(context);
	await maybeUpdateBrew(opts);
	return { failedSkillSources, flake };
}

export interface ManagedSkillSyncStep {
	/** Human-readable message printed after this source syncs successfully. */
	successMessage: (result: ManagedSkillSyncResult) => string;
	source: ManagedSkillSource;
	sync: (dotfilesDir: string) => Promise<ManagedSkillSyncResult>;
}

/** Every externally managed skill source and its sync operation. */
export function managedSkillSyncSteps(): ManagedSkillSyncStep[] {
	return [
		{
			source: PSTACK_SOURCE,
			sync: syncPstackSkills,
			successMessage: (result) =>
				`Updated ${result.skillCount} P-Stack skills at ${
					result.resolvedSha.slice(0, 12)
				}`,
		},
		{
			source: MATT_POCOCK_SOURCE,
			sync: syncMattPocockSkills,
			successMessage: (result) =>
				`Updated ${result.skillCount} Matt Pocock skills at ${
					result.resolvedSha.slice(0, 12)
				}`,
		},
		{
			source: PATROL_SOURCE,
			sync: syncPatrolSkills,
			successMessage: (result) =>
				`Updated ${result.skillCount} Patrol skills at ${
					result.resolvedSha.slice(0, 12)
				}`,
		},
		{
			source: SECURITY_AUDIT_SOURCE,
			sync: syncSecurityAuditSkills,
			successMessage: (result) =>
				`Updated ${result.skillCount} Cloudflare security-audit skill at ${
					result.resolvedSha.slice(0, 12)
				}`,
		},
		{
			source: MDT_SOURCE,
			sync: syncMdtSkills,
			successMessage: (result) =>
				`Updated ${result.skillCount} mdt skill at ${result.resolvedRef} (${
					result.resolvedSha.slice(0, 12)
				})`,
		},
		{
			source: MONOCHANGE_SOURCE,
			sync: syncMonochangeSkills,
			successMessage: (result) =>
				`Updated ${result.skillCount} monochange skill at ${result.resolvedRef} (${
					result.resolvedSha.slice(0, 12)
				})`,
		},
		{
			source: PINA_SOURCE,
			sync: syncPinaSkills,
			successMessage: (result) =>
				`Updated ${result.skillCount} pina skill at ${result.resolvedRef} (${
					result.resolvedSha.slice(0, 12)
				})`,
		},
		{
			source: SLOPPER_SOURCE,
			sync: syncSlopperSkills,
			successMessage: (result) =>
				`Updated ${result.skillCount} Slopper skill at ${result.resolvedRef} (${
					result.resolvedSha.slice(0, 12)
				})`,
		},
		{
			source: SCULTA_SOURCE,
			sync: syncScultaSkills,
			successMessage: (result) =>
				`Updated ${result.skillCount} Sculta skill at ${result.resolvedRef} (${
					result.resolvedSha.slice(0, 12)
				})`,
		},
	];
}

/**
 * Sync every managed skill source independently.
 *
 * A failed fetch or install warns with the source name and error, keeps that
 * source's previously committed files (syncManagedSkills installs atomically
 * and rolls back on failure), and lets the remaining sources continue. Name
 * conflicts are checked before this runs and stay fatal.
 */
export async function syncManagedSkillSources(
	dotfilesDir: string,
	steps: readonly ManagedSkillSyncStep[] = managedSkillSyncSteps(),
): Promise<string[]> {
	const failed: string[] = [];

	for (const step of steps) {
		try {
			const result = await step.sync(dotfilesDir);
			printSuccess(step.successMessage(result));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			printWarning(
				`Managed agent skill update failed for ${step.source.displayName}: ${message}; keeping its previously committed files and continuing`,
			);
			failed.push(step.source.displayName);
			await refreshDiscoverySourceFromManifest(step.source, dotfilesDir);
		}
	}

	return failed;
}

/**
 * A discovery source only refreshes its in-memory `skills` list after a
 * successful sync. When its sync fails, reload the list from the committed
 * manifest so deployment verification covers the files actually on disk
 * instead of a stale static seed (which can name retired skills whose
 * directories no longer exist).
 */
async function refreshDiscoverySourceFromManifest(
	source: ManagedSkillSource,
	dotfilesDir: string,
): Promise<void> {
	if (!source.skillsDirectory) return;

	const names = await manifestSkillNames(source, dotfilesDir);
	source.skills = names.map((name) => ({
		name,
		sourcePath: `${source.skillsDirectory}/${name}`,
	}));
}

async function updateManagedAgentSkills(
	context: RebuildContext,
): Promise<string[]> {
	const steps = managedSkillSyncSteps();
	const sources = steps.map((step) => step.source);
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
	const failedSources = await syncManagedSkillSources(
		context.dotfilesDir,
		steps,
	);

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
		...(await verifyScultaSkillDeployment(context.dotfilesDir, homeDir, {
			skipSkills,
		})).map((issue) => `Sculta: ${issue}`),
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
	return failedSources;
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
	const result = await runCommand(["bash", "-lc", "pnpm:global:update"]);
	if (result.success) {
		printSuccess("Managed pnpm global dependencies updated");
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
	const result = await runCommand(["brew", "upgrade", "--cask", "--greedy"]);
	if (result.success) {
		printSuccess("Homebrew casks updated");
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
	alreadyValidated = false,
) {
	if (opts.skipCheck || alreadyValidated) return;

	printInfo("Checking flake configuration");
	const checkCommand = withSudoIfNeeded(context, [
		"nix",
		"flake",
		"check",
		context.flakeDir,
		"--impure",
	]);
	await runRequired({
		args: checkCommand.args,
		cwd: context.dotfilesDir,
		env: nixEnv(context),
	});
}

async function exitFailedBuild(
	context: RebuildContext,
	result: CheckRetryResult,
): Promise<never> {
	printError(
		`Rebuild failed (exit code ${result.code}). Build log: ${result.logPath}`,
	);
	const lockPath = join(context.flakeDir, "flake.lock");
	const [currentLock, committedLock] = await Promise.all([
		readFile(lockPath, "utf8").catch(() => null),
		readCommittedFlakeLock(context),
	]);
	if (
		currentLock !== null && committedLock !== null &&
		currentLock !== committedLock
	) {
		const relativeLockPath = relative(context.dotfilesDir, lockPath);
		printWarning(
			`flake.lock differs from the committed version; restore it with: git -C ${
				shellQuote(context.dotfilesDir)
			} restore ${shellQuote(relativeLockPath)}`,
		);
	}
	printInfo(
		"dot self install rebuilds the dot CLI from the checkout without needing a successful rebuild",
	);
	process.exit(result.code || 1);
}

async function runRebuild(
	context: RebuildContext,
	config: MachineConfig,
	disabledChecks: ReadonlySet<string> = new Set(),
) {
	if (process.platform === "darwin") {
		printInfo("Rebuilding nix-darwin configuration with nh");
		const nhArgs = await nhCommand([
			"darwin",
			"switch",
			context.flakeDir,
			"-H",
			"default",
			"--impure",
		]);

		const result = await runWithCheckRetry({
			context,
			args: nhArgs,
			ulimit: true,
			extraEnv: nixEnv(context),
		}, disabledChecks);
		if (!result.ok) await exitFailedBuild(context, result);
		printSuccess("Configuration rebuilt successfully");
		printInfo(
			"Both system (darwin) and user (home-manager) configurations have been updated.",
		);
		return;
	}

	printInfo("Rebuilding home-manager configuration with nh");
	const hmConfiguration = `${config.username}@${config.system}`;
	const nhArgs = await nhCommand([
		"home",
		"switch",
		context.flakeDir,
		"-c",
		hmConfiguration,
		"--impure",
	]);
	const rebuildArgs = withSudoIfNeeded(context, nhArgs).args;

	const result = await runWithCheckRetry({
		context,
		args: rebuildArgs,
		ulimit: false,
		extraEnv: {
			...nixEnv(context),
			HOME: process.env.HOME ?? "",
			USER: config.username,
		},
	}, disabledChecks);
	if (!result.ok) await exitFailedBuild(context, result);
	printSuccess("Configuration rebuilt successfully");
	printInfo("Home-manager configuration has been updated.");
}

interface RebuildAttemptSpec {
	args: string[];
	context: RebuildContext;
	extraEnv: Record<string, string>;
	ulimit: boolean;
}

export interface CheckRetryResult {
	code: number;
	disabled: Set<string>;
	logPath: string;
	ok: boolean;
}

// Upper bound on how many times we re-try the rebuild while progressively
// disabling upstream check phases.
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

/**
 * Runs a build or rebuild command, streaming output live to the terminal while
 * also capturing it to a temp log. If it fails in a check phase, re-runs with
 * `DOT_DISABLE_CHECKS_PKGS` set so the `disableChecksOverlay` in flake.nix
 * skips the test suite for the offending package(s). This stops a single
 * flaky upstream test from blocking the entire upgrade or discarding a valid
 * lock update.
 *
 * The outcome is returned instead of exiting so callers can decide: the
 * update validation build rolls the lock back, while activation exits.
 * `initialDisabled` preserves packages disabled by an earlier validation
 * build so activation reuses the built closure.
 */
async function runWithCheckRetry(
	spec: RebuildAttemptSpec,
	initialDisabled: Iterable<string> = [],
): Promise<CheckRetryResult> {
	const disabled = new Set(initialDisabled);
	let lastLogPath = "";
	let lastCode = 1;

	for (let attempt = 1; attempt <= MAX_REBUILD_ATTEMPTS; attempt++) {
		const { success, code, logPath } = await runRebuildAttempt(spec, disabled);
		lastLogPath = logPath;
		lastCode = code;

		if (success) {
			if (disabled.size > 0) {
				printWarning(
					`Build succeeded after disabling the check phase for: ${
						[...disabled].join(", ")
					}`,
				);
				printWarning(
					"These upstream tests fail in the Nix sandbox. Add a permanent workaround in darwinWorkaroundsOverlay (Configs/nix/.config/nix/flake.nix) so future rebuilds succeed on the first try. See the existing direnv/nushell entries as a template.",
				);
				printWarning(`Full build log retained at: ${logPath}`);
			} else {
				await unlink(logPath).catch(() => {});
			}
			return { ok: true, code, logPath, disabled };
		}

		const log = await readFile(logPath, "utf8").catch(() => "");
		const failedPackages = extractFailedPackageNames(log);
		const isCheckFailure = CHECK_FAILURE_MARKERS.some((marker) =>
			log.includes(marker)
		);

		if (!isCheckFailure || failedPackages.length === 0) {
			return { ok: false, code, logPath, disabled };
		}

		const newlyDiscovered = failedPackages.filter((name) =>
			!disabled.has(name)
		);
		if (newlyDiscovered.length === 0) {
			return { ok: false, code, logPath, disabled };
		}

		for (const name of newlyDiscovered) disabled.add(name);
		printWarning(
			`Attempt ${attempt} hit upstream check-phase failures. Retrying with checks disabled for: ${
				[...disabled].join(", ")
			}`,
		);
	}

	return { ok: false, code: lastCode, logPath: lastLogPath, disabled };
}

async function createTempLogFile(): Promise<string> {
	const logPath = join(tmpdir(), `dot-rebuild-${crypto.randomUUID()}.log`);
	const handle = await open(logPath, "wx", 0o600);
	await handle.close();
	return logPath;
}

async function runRebuildAttempt(
	spec: RebuildAttemptSpec,
	disabled: Set<string>,
): Promise<{ success: boolean; code: number; logPath: string }> {
	const logPath = await createTempLogFile();
	// When the rebuild runs under `sudo` (rootOnlyNix linux), sudo's env_reset
	// would strip DOT_DISABLE_CHECKS_PKGS; preserve just that one var so the
	// overlay sees it during evaluation.
	const finalArgs = spec.args[0] === "sudo"
		? ["sudo", "--preserve-env=DOT_DISABLE_CHECKS_PKGS", ...spec.args.slice(1)]
		: spec.args;
	const inner = shellCommand(finalArgs);
	const prelude = spec.ulimit ? "ulimit -n 10240; " : "";
	const wrapped = `${prelude}set -o pipefail; ${inner} 2>&1 | tee ${
		shellQuote(logPath)
	}`;
	const result = await runCommand(["bash", "-lc", wrapped], {
		cwd: spec.context.dotfilesDir,
		env: {
			...spec.extraEnv,
			DOT_DISABLE_CHECKS_PKGS: [...disabled].join(" "),
		},
	});
	return { success: result.success, code: result.code, logPath };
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
	plannedMachineChanges: string[] = [],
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

	if (opts.update) {
		commands.push(
			withSudoIfNeeded(context, [
				"nix",
				"build",
				"--no-link",
				"--impure",
				"--no-write-lock-file",
				`${context.flakeDir}#${systemDerivationAttr(config)}`,
			]),
		);
	}

	if (process.platform === "darwin") {
		commands.push({
			args: [
				"nh",
				"darwin",
				"switch",
				context.flakeDir,
				"-H",
				"default",
				"--impure",
			],
		});
	} else {
		commands.push(withSudoIfNeeded(context, [
			"nh",
			"home",
			"switch",
			context.flakeDir,
			"-c",
			`${config.username}@${config.system}`,
			"--impure",
		]));
	}

	printHeader("Rebuild plan");
	for (const change of plannedMachineChanges) {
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
			"restore the previous flake.lock if updated inputs fail flake check or build",
		);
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
}

async function runRequired(spec: CommandSpec) {
	const result = await runCommand(spec.args, { cwd: spec.cwd, env: spec.env });
	if (!result.success) {
		printError(
			`Command failed with exit code ${result.code}: ${
				formatCommand(spec.args)
			}`,
		);
		process.exit(result.code);
	}
}

async function commandSucceeds(args: string[]): Promise<boolean> {
	try {
		const proc = Bun.spawn(args, {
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

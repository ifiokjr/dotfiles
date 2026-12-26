/**
 * `dotfiles clean` — reclaim disk space
 *
 * Deletes stale AI session transcripts, regenerable caches, git-ignored build
 * artifacts in dormant projects (node_modules, build, Pods, …), Rust target
 * directories, and runs store garbage collection (nh). Dry-run by default;
 * pass --apply to delete.
 *
 * Stale git worktrees are deliberately NOT part of this command —
 * `dotfiles worktrees` handles them separately, because deleting a worktree
 * loses uncommitted work rather than something regenerable.
 *
 * It runs when invoked and from scheduled fleet cleanup jobs that call
 * `dot clean --apply`. Dependency download caches are kept while their
 * filesystem has ample free space or their tool is running, because wiping
 * ~/.gradle/caches under a live Gradle daemon or ~/.pub-cache under globally
 * activated Dart tools breaks builds mid-session.
 */

import { Command } from "@jsr/cliffy__command";
import type { Dirent } from "node:fs";
import {
	lstat,
	readdir,
	readFile,
	realpath,
	statfs,
	unlink,
} from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	commandExists,
	printError,
	printHeader,
	printInfo,
	printSuccess,
	printWarning,
	resolveCommandPath,
	runCommand,
} from "../lib/config.ts";
import {
	type AdbEmulator,
	DEFAULT_DEVICE_IDLE_HOURS,
	discoverBootedSimulators,
	discoverRunningEmulators,
	formatDeviceAge,
	FSEVENTSD_WARN_BYTES,
	fseventsdBytes,
	planDeviceCleanup,
	type ProcessEntry,
	queryAdbAvdName,
	readProcessTable,
	shutdownEmulator,
	shutdownSimulator,
	type SimulatorDevice,
} from "../lib/devices.ts";
import {
	type ArtifactHit,
	duBytes,
	existingProjectRoots,
	pathExists,
	planStaleArtifacts,
	projectRoots,
} from "../lib/devscan.ts";
import { isPermissionError, removeTree } from "../lib/fs.ts";
import {
	cacheHome,
	dataHome,
	displayPath,
	homeDir,
	privilegedRmPath,
	trashRoots,
} from "../lib/platform.ts";

const HOME = homeDir();

/** Default age threshold for AI session transcripts: one year. */
export const DEFAULT_SESSION_RETENTION_DAYS = 365;
/** Minimum age threshold for AI session transcripts: 6 months. */
export const MIN_SESSION_RETENTION_DAYS = 183;
export { DEFAULT_DEVICE_IDLE_HOURS };
/** Pi session worktrees are regenerable, so they keep their original sweep age. */
const SESSION_WORKTREE_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Keep dependency download caches while at least this fraction of their filesystem is free. */
export const CACHE_AMPLE_FREE_SPACE_RATIO = 0.25;

interface CleanOptions {
	apply?: boolean;
	days?: number;
	only?: string[];
	/** Delete dependency caches even when free space is ample. */
	allCaches?: boolean;
	/** Keep cargo target dirs of projects compiled within the last N days. */
	cargoKeepDays?: number;
	/** Keep build artifacts of projects whose source changed in the last N days. */
	projectsKeepDays?: number;
	/** Shut down simulators/emulators idle for more than N hours (macOS, opt-in). */
	deviceHours?: number;
}

export interface Target {
	label: string;
	path: string;
	/** Estimate the size from one sample dir instead of walking every file. */
	estimate?: boolean;
	/** Dependency download cache: kept when space is ample or its tool is running. */
	dependencyCache?: boolean;
	/** Process name patterns that mean this cache's tool is active. */
	toolProcesses?: string[];
	/** Process name patterns to ignore even if a tool pattern matches. */
	excludeProcesses?: string[];
}

interface CleanCategoryResult {
	freed: number;
	failed: boolean;
}

const cleanSuccess = (freed = 0): CleanCategoryResult => ({
	freed,
	failed: false,
});

const cleanFailure = (freed = 0): CleanCategoryResult => ({
	freed,
	failed: true,
});

/**
 * Maximum number of `du` children spawned at once while sizing a batch.
 * Sizing every cache, artifact, trash entry, and toolchain sequentially is a
 * large part of `dot clean`'s wall time; unbounded `du` would saturate I/O.
 */
const SIZE_SCAN_CONCURRENCY = 4;

/** Map over `items` with at most `limit` pending promises, preserving order. */
export async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results: R[] = [];
	results.length = items.length;
	let next = 0;
	const workers = Math.min(items.length, Math.max(1, Math.floor(limit)));
	await Promise.all(
		Array.from({ length: workers }, async () => {
			while (true) {
				const index = next++;
				if (index >= items.length) return;
				results[index] = await fn(items[index], index);
			}
		}),
	);
	return results;
}

async function measureSizes(
	paths: readonly string[],
): Promise<(number | null)[]> {
	return await mapWithConcurrency(
		paths,
		SIZE_SCAN_CONCURRENCY,
		(path) => duBytes(path),
	);
}

function sumSizes(sizes: readonly (number | null)[]): number {
	let total = 0;
	for (const size of sizes) total += size ?? 0;
	return total;
}

export function fmtBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

/** Parse the "Available" 1K-blocks column of `df -k` output. */
export function parseDfAvailableKilobytes(stdout: string): number | null {
	const lines = stdout.trim().split("\n");
	if (lines.length < 2) return null;
	const columns = lines[lines.length - 1].trim().split(/\s+/);
	// Both macOS and Linux `df -k` put Available in the 4th column.
	const kb = Number.parseInt(columns[3], 10);
	return Number.isFinite(kb) ? kb * 1024 : null;
}

/** Default path whose volume is reported: the system drive on Windows. */
function freeSpacePath(): string {
	if (process.platform !== "win32") return "/";
	const drive = process.env.SystemDrive;
	if (!drive) return process.cwd();
	return /[\\/]$/.test(drive) ? drive : `${drive}/`;
}

/**
 * Bytes still available on the volume containing `path`, or null.
 *
 * `statfs` is the portable first choice and works on Windows too; `df -k` is
 * the fallback for POSIX systems where the syscall is unavailable (and is
 * absent on Windows, where the result is simply null).
 */
export async function freeBytes(
	path = freeSpacePath(),
): Promise<number | null> {
	try {
		const stats = await statfs(path);
		const bytes = stats.bavail * stats.bsize;
		if (Number.isFinite(bytes) && bytes >= 0) return bytes;
	} catch {
		// Fall through to df.
	}
	if (process.platform === "win32") return null;
	try {
		const { success, stdout } = await runCommand(["df", "-k", path], {
			stdout: "piped",
			stderr: "null",
		});
		if (!success || !stdout) return null;
		return parseDfAvailableKilobytes(stdout);
	} catch {
		// `df` is not installed; statfs was already unavailable.
		return null;
	}
}

/** Free fraction (0–1) of the filesystem holding `path`, read with `statfs`. */
export async function filesystemFreeRatio(path: string): Promise<number | null> {
	try {
		const stats = await statfs(path);
		const total = stats.blocks * stats.bsize;
		const available = stats.bavail * stats.bsize;
		if (
			!Number.isFinite(total) || !Number.isFinite(available) || total <= 0 ||
			available < 0
		) {
			return null;
		}
		return available / total;
	} catch {
		// Unreadable filesystem: callers fall back to reclaiming the cache.
		return null;
	}
}

/**
 * Lower-cased process names currently running, or null when the process list
 * cannot be read. POSIX uses `ps -A -o comm=`; Windows uses `tasklist`.
 */
export async function runningProcessNames(
	platform: NodeJS.Platform = process.platform,
): Promise<string[] | null> {
	const command = platform === "win32"
		? ["tasklist", "/FO", "CSV", "/NH"]
		: ["ps", "-A", "-o", "comm="];
	try {
		const { success, stdout } = await runCommand(command, {
			stdout: "piped",
			stderr: "null",
		});
		if (!success || !stdout) return null;
		const names: string[] = [];
		if (platform === "win32") {
			for (const line of stdout.split(/\r?\n/)) {
				const match = /^"([^"]+)"/.exec(line.trim());
				if (match) {
					names.push(
						basename(match[1]).replace(/\.exe$/i, "").toLowerCase(),
					);
				}
			}
		} else {
			for (const line of stdout.split("\n")) {
				const raw = line.trim();
				if (!raw) continue;
				const name = raw.split(/[\\/]/).pop() ?? raw;
				names.push(name.toLowerCase());
			}
		}
		return names.length > 0 ? names : null;
	} catch {
		// `ps`/`tasklist` unavailable: callers keep caches rather than guess.
		return null;
	}
}

export type DependencyCacheKeepReason =
	| "ample-free-space"
	| "tool-running"
	| "processes-unavailable";

export type DependencyCacheDecision =
	| { keep: false }
	| {
		keep: true;
		reason: DependencyCacheKeepReason;
		/** Running process that matched, when reason is tool-running. */
		process?: string;
	};

/**
 * Normalize a process name observed in `ps`/`tasklist` for comparison:
 * lower-case, keep only the basename, drop any arguments/titles from the first
 * `:` or whitespace, strip `.exe`, a leading `.`, and a trailing `-wrapped`
 * (including a cut-off suffix when Linux truncates `comm` to 15 characters).
 */
export function normalizeProcessName(raw: string): string {
	let name = raw.trim().toLowerCase();
	const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
	if (slash >= 0) name = name.slice(slash + 1);
	name = name.split(/[:\s]/, 1)[0] ?? "";
	if (name.endsWith(".exe")) name = name.slice(0, -4);
	if (name.endsWith("-wrapped")) {
		name = name.slice(0, -"-wrapped".length);
	} else if (name.length === 15) {
		// Linux cuts `comm` at 15 characters, so `-wrapped` can be truncated.
		const suffix = "-wrapped";
		for (let length = suffix.length - 1; length >= 1; length--) {
			if (name.endsWith(suffix.slice(0, length))) {
				name = name.slice(0, -length);
				break;
			}
		}
	}
	return name.replace(/^\./, "");
}

function matchesProcessPattern(name: string, pattern: string): boolean {
	const normalized = normalizeProcessName(pattern);
	if (normalized.endsWith("*")) {
		return name.startsWith(normalized.slice(0, -1));
	}
	return name === normalized;
}

export interface DependencyCacheInput {
	/** Free fraction (0–1) of the cache's filesystem, or null when unreadable. */
	freeRatio: number | null;
	/** Running process names, or null when the process list is unavailable. */
	runningProcesses: readonly string[] | null;
	/** Process name patterns that mean this cache's tool is active. */
	toolProcesses: readonly string[];
	/** Process name patterns to ignore even if a tool pattern matches. */
	excludeProcesses?: readonly string[];
	/** Skip the free-space check (--all-caches); never skips the in-use check. */
	allCaches?: boolean;
}

/**
 * Decide whether a dependency download cache must be kept. Unlistable
 * processes always keep the cache; a running tool always keeps it even with
 * --all-caches; ample free space keeps it unless --all-caches is set.
 */
export function decideDependencyCache(
	input: DependencyCacheInput,
): DependencyCacheDecision {
	if (input.runningProcesses === null) {
		return { keep: true, reason: "processes-unavailable" };
	}
	const excluded = (input.excludeProcesses ?? []).map(normalizeProcessName);
	const running = input.runningProcesses
		.map(normalizeProcessName)
		.filter((name) =>
			!excluded.some((pattern) => matchesProcessPattern(name, pattern))
		);
	for (const name of running) {
		if (
			input.toolProcesses.some((tool) => matchesProcessPattern(name, tool))
		) {
			return { keep: true, reason: "tool-running", process: name };
		}
	}
	if (
		!input.allCaches &&
		input.freeRatio !== null &&
		Number.isFinite(input.freeRatio) &&
		input.freeRatio >= CACHE_AMPLE_FREE_SPACE_RATIO
	) {
		return { keep: true, reason: "ample-free-space" };
	}
	return { keep: false };
}

/**
 * Build the `cargo-clean-all` invocation. The tool deletes every `target/`
 * directory under a root; `--yes` skips its confirmation prompt, `--keep-days`
 * protects projects that were built recently, and `--skip` avoids scanning
 * system/app dirs that never contain source projects.
 */
export function cargoCleanAllArgs(
	keepDays: number,
	home: string,
	platform: NodeJS.Platform = process.platform,
): string[] {
	const args = ["cargo-clean-all", "--yes"];
	if (keepDays > 0) args.push("--keep-days", String(keepDays));
	const skipDirs = platform === "darwin"
		? ["Library", "Downloads", ".Trash"]
		: platform === "win32"
		? ["AppData", "Downloads", "$Recycle.Bin"]
		: [".cache", ".local/share", "Downloads", ".Trash"];
	for (const dir of skipDirs) args.push("--skip", join(home, dir));
	args.push(home);
	return args;
}

/**
 * Build the `mbx gc` invocation. `mbx` owns the shared Rust build cache and
 * evicts store objects, managed targets, and learned state to its configured
 * budgets; `--dry-run` previews the eviction and `--json` gives a stable
 * report we can sum for the clean summary.
 */
export function mbxGcArgs(apply: boolean): string[] {
	return ["mbx", "gc", ...(apply ? [] : ["--dry-run"]), "--json"];
}

interface MbxGcReport {
	action_store?: { removed_bytes?: number; remaining_bytes?: number };
	targets?: { removed_bytes?: number; remaining_bytes?: number };
	incremental?: { removed_bytes?: number; remaining_bytes?: number };
	generated?: { removed_bytes?: number; remaining_bytes?: number };
}

/** Sum the removed/remaining byte counts from `mbx gc --json`. */
export function parseMbxGcReport(
	stdout: string,
): { removedBytes: number; remainingBytes: number } {
	let report: MbxGcReport;
	try {
		report = JSON.parse(stdout) as MbxGcReport;
	} catch {
		return { removedBytes: 0, remainingBytes: 0 };
	}

	const sections = [
		report.action_store,
		report.targets,
		report.incremental,
		report.generated,
	];
	const sum = (key: "removed_bytes" | "remaining_bytes") =>
		sections.reduce((total, section) => {
			const value = section?.[key];
			return total + (typeof value === "number" ? value : 0);
		}, 0);

	return {
		removedBytes: sum("removed_bytes"),
		remainingBytes: sum("remaining_bytes"),
	};
}

/** Cutoff timestamp for session transcripts retained for `days` days. */
export function sessionRetentionCutoffMs(
	days: number,
	now = Date.now(),
): number {
	return now - days * DAY_MS;
}

/** Clear error message for an unsafe session retention threshold, or null. */
export function validateSessionRetentionDays(days: number): string | null {
	if (!Number.isFinite(days) || days < MIN_SESSION_RETENTION_DAYS) {
		return `Invalid --days value ${days}: AI session history must be kept for at least ${MIN_SESSION_RETENTION_DAYS} days (6 months)`;
	}
	return null;
}

/** Clear error message for an invalid device idle threshold, or null. */
export function validateDeviceHours(hours: number): string | null {
	if (!Number.isFinite(hours) || hours < 0) {
		return `Invalid --device-hours value ${hours}: must be a non-negative number of hours`;
	}
	return null;
}

/**
 * Whether a `dot clean` category is selected. `devices` is never part of the
 * default set: shutting down a simulator/emulator is destructive and opt-in
 * via `--only devices`.
 */
export function cleanCategoryWanted(
	only: readonly string[],
	category: string,
): boolean {
	const selected = new Set(only);
	if (category === "devices") return selected.has("devices");
	return selected.size === 0 || selected.has(category);
}

/** Recursively collect regular files older than cutoff, skipping symlinks. */
export async function collectOldFiles(
	root: string,
	cutoffMs: number,
): Promise<{ files: string[]; bytes: number }> {
	const files: string[] = [];
	let bytes = 0;

	async function visit(dir: string): Promise<void> {
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const path = `${dir}/${entry.name}`;
			if (entry.isDirectory()) {
				await visit(path);
				continue;
			}
			if (!entry.isFile()) continue;
			try {
				const st = await lstat(path);
				if (st.mtime.getTime() < cutoffMs) {
					files.push(path);
					bytes += st.size;
				}
			} catch {
				// File vanished mid-walk; ignore.
			}
		}
	}

	try {
		await visit(root);
	} catch {
		// Root missing; nothing to collect.
	}
	return { files, bytes };
}

/** Top-level dirs under `root` whose own mtime is older than cutoff. */
async function collectOldDirs(
	root: string,
	cutoffMs: number,
): Promise<string[]> {
	const dirs: string[] = [];
	try {
		for (const entry of await readdir(root, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
			const path = `${root}/${entry.name}`;
			try {
				const st = await lstat(path);
				if (st.mtime.getTime() < cutoffMs) dirs.push(path);
			} catch {
				// Ignore entries that vanish mid-scan.
			}
		}
	} catch {
		// Root missing.
	}
	return dirs;
}

/** macOS per-user temp dir with the trailing /T segment stripped. */
async function darwinUserBase(): Promise<string | null> {
	if (process.platform !== "darwin") return null;
	const { success, stdout } = await runCommand(
		["getconf", "DARWIN_USER_TEMP_DIR"],
		{ stdout: "piped" },
	);
	if (!success || !stdout) return null;
	return stdout.trim().replace(/\/T\/$/, "") || null;
}

/** Chrome code-sign clones macOS accumulates under the user's var/folders. */
async function chromeCloneDir(): Promise<string | null> {
	const base = await darwinUserBase();
	return base ? `${base}/X/com.google.Chrome.code_sign_clone` : null;
}

/**
 * Whether a path may be removed with sudo: strictly inside HOME, and not HOME
 * itself. Paths are resolved first, so `/home/me/../../etc` does not count as
 * inside HOME and a sibling sharing the HOME prefix (`/Users/megan` for
 * `/Users/me`) is rejected. Windows has no sudo path here, so it always
 * refuses.
 */
export function isSudoRemovablePath(
	path: string,
	home: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (platform === "win32") return false;
	if (!isAbsolute(path) || !isAbsolute(home)) return false;
	const root = resolve(home);
	const candidate = resolve(path);
	const rel = relative(root, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) &&
		!isAbsolute(rel);
}

/**
 * Path to pass to `sudo rm -rf` after a permission error.
 *
 * Lexical normalization is not enough when an intermediate component is a
 * symlink (`~/store` -> `/`). `rm -rf` follows that link. Resolve the real
 * path and apply the same HOME check to it. Returns null when the path
 * cannot be proven to stay inside HOME, or on Windows where this privileged
 * fallback does not exist.
 */
async function sudoRemovalTarget(target: string): Promise<string | null> {
	if (process.platform === "win32") return null;
	if (!isSudoRemovablePath(target, HOME)) return null;
	let real: string;
	try {
		real = await realpath(target);
	} catch {
		return null;
	}
	return isSudoRemovablePath(real, HOME) ? real : null;
}

/**
 * Remove a cache path recursively, retrying with sudo when the unprivileged
 * removal is denied.
 *
 * A stray `sudo npm install` (or a root-run pnpm/uv) leaves root-owned files
 * inside the user's own cache. Their parent directories are root-owned and not
 * writable, so unlinking fails with EACCES/EPERM and removal aborts partway
 * through the tree: the cache never goes away and every `dot clean` reports
 * the same error. Retrying the whole tree under sudo clears it, prompting for
 * a password if sudo has no cached credentials. Returns true when sudo was
 * required.
 */
export async function removeCachePath(path: string): Promise<boolean> {
	// A trailing slash would make `rm -rf` follow a symlink into its target.
	const target = path.replace(/[\\/]+$/, "");
	try {
		await removeTree(target);
		return false;
	} catch (error) {
		if (!isPermissionError(error)) throw error;
		const removable = await sudoRemovalTarget(target);
		if (removable === null) throw error;
		printWarning(
			`${removable} contains root-owned files; retrying with sudo…`,
		);
		// Absolute rm: with secure_path in sudoers (darwin.nix) and sanitized
		// privileged PATHs elsewhere, a bare name must not resolve through
		// user-writable bin directories for the root-invoked binary.
		// Use the resolved path so the directory we checked is the directory
		// rm deletes, including when an earlier component was a symlink.
		const { success } = await runCommand([
			"sudo",
			privilegedRmPath(),
			"-rf",
			removable,
		]);
		if (!success || (await pathExists(removable))) throw error;
		return true;
	}
}

/** Note appended to a removal report when root privileges were required. */
const viaSudo = (privileged: boolean) =>
	privileged ? " (needed sudo for root-owned files)" : "";

/** Extract a dated nightly's date string, e.g. `2026-09-05`. */
const nightlyDate = (name: string) => name.match(/\d{4}-\d{2}-\d{2}/);

/**
 * Regenerable cache directories for the current platform, deduplicated by
 * path. macOS-only tool locations (Xcode, Simulator) stay gated to darwin;
 * everything else hangs off the platform cache home so Linux and Windows get
 * their own `~/.cache` / `%LOCALAPPDATA%` equivalents.
 */
export function cacheTargets(
	home = HOME,
	env = process.env,
	platform: NodeJS.Platform = process.platform,
): Target[] {
	const cache = cacheHome(home, env, platform);
	const targets: Target[] = [];
	if (platform === "darwin") {
		targets.push(
			{
				label: "Xcode DerivedData",
				path: join(home, "Library/Developer/Xcode/DerivedData"),
			},
			{
				label: "Xcode iOS DeviceSupport",
				path: join(home, "Library/Developer/Xcode/iOS DeviceSupport"),
			},
			{
				label: "Simulator caches",
				path: join(home, "Library/Developer/CoreSimulator/Caches"),
			},
		);
	}

	targets.push(
		{
			label: "npm cache",
			path: join(home, ".npm/_cacache"),
			dependencyCache: true,
			toolProcesses: ["npm", "npx", "yarn"],
		},
		{
			label: "cargo registry",
			path: join(home, ".cargo/registry"),
			dependencyCache: true,
			toolProcesses: [
				"cargo",
				"rustc",
				"clippy-driver",
				"rustdoc",
				"mbx",
				"mbx-rustc",
				"cargo-*",
			],
		},
		{
			label: "uv cache",
			path: join(cache, "uv"),
			dependencyCache: true,
			toolProcesses: ["uv", "uvx"],
		},
		{
			label: "deno cache",
			path: join(cache, "deno"),
			dependencyCache: true,
			toolProcesses: ["deno"],
		},
		{
			label: "gradle caches",
			path: join(home, ".gradle/caches"),
			dependencyCache: true,
			toolProcesses: ["gradle", "java"],
		},
		{
			label: "flutter pub cache",
			path: join(home, ".pub-cache"),
			dependencyCache: true,
			toolProcesses: ["dart", "flutter"],
		},
		{ label: "dart analysis cache", path: join(home, ".dartServer") },
		{ label: "puppeteer browsers", path: join(cache, "puppeteer") },
		{ label: "Playwright browsers", path: join(cache, "ms-playwright") },
		{ label: "Solana build cache", path: join(cache, "solana") },
		{
			label: "Nix fetch cache",
			path: join(cache, "nix"),
			dependencyCache: true,
			// nh and direnv spawn nix/nix-instantiate/nix-shell children, which
			// the nix-* client pattern covers; the long-running daemons are
			// excluded because they are always present.
			toolProcesses: ["nix", "devenv", "nix-*"],
			excludeProcesses: ["nix-daemon", "determinate-nix*"],
		},
		{ label: "gh clone cache", path: join(cache, "gh") },
		{ label: "Codex runtimes cache", path: join(cache, "codex-runtimes") },
	);

	if (platform === "win32") {
		const localAppData = env.LOCALAPPDATA?.trim().replace(/[\\/]+$/, "") ||
			join(home, "AppData/Local");
		targets.push({
			label: "npm cache (Windows)",
			path: join(localAppData, "npm-cache"),
			dependencyCache: true,
			toolProcesses: ["npm", "npx", "yarn"],
		});
	}

	const seen = new Set<string>();
	return targets.filter((target) => {
		const key = target.path.replace(/[\\/]+$/, "");
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

async function cleanSessions(
	days: number,
	apply: boolean,
): Promise<CleanCategoryResult> {
	const cutoffMs = sessionRetentionCutoffMs(days);
	const worktreeCutoffMs = sessionRetentionCutoffMs(
		SESSION_WORKTREE_RETENTION_DAYS,
	);
	const roots: Target[] = [
		{ label: "Codex sessions", path: `${HOME}/.codex/sessions` },
		{
			label: "Codex archived sessions",
			path: `${HOME}/.codex/archived_sessions`,
		},
		{ label: "Pi sessions", path: `${HOME}/.pi/agent/sessions` },
		{
			label: "OpenCode messages",
			path: `${HOME}/.local/share/opencode/storage`,
		},
	];

	let freed = 0;
	for (const root of roots) {
		const { files, bytes } = await collectOldFiles(root.path, cutoffMs);
		if (files.length === 0) continue;
		if (apply) {
			let removed = 0;
			for (const file of files) {
				try {
					await unlink(file);
					removed++;
				} catch {
					// Already gone or locked; keep going.
				}
			}
			printInfo(
				`${root.label}: deleted ${removed} files (≈${fmtBytes(bytes)})`,
			);
		} else {
			printInfo(
				`${root.label}: ${files.length} files, ${
					fmtBytes(bytes)
				} older than ${days}d`,
			);
		}
		freed += bytes;
	}

	const worktreeRoot = `${HOME}/.pi/agent/worktrees`;
	const staleWorktrees = await collectOldDirs(worktreeRoot, worktreeCutoffMs);
	if (staleWorktrees.length > 0) {
		const bytes = sumSizes(await measureSizes(staleWorktrees));
		if (apply) {
			for (const dir of staleWorktrees) {
				try {
					await removeTree(dir);
				} catch {
					// Ignore; report the total either way.
				}
			}
			printInfo(
				`Pi session worktrees: deleted ${staleWorktrees.length} dirs (≈${
					fmtBytes(bytes)
				})`,
			);
		} else {
			printInfo(
				`Pi session worktrees: ${staleWorktrees.length} stale dirs, ${
					fmtBytes(bytes)
				}`,
			);
		}
		freed += bytes;
	}

	return cleanSuccess(freed);
}

async function cleanCaches(
	apply: boolean,
	allCaches = false,
): Promise<CleanCategoryResult> {
	let freed = 0;
	let failed = false;

	const clonesDir = await chromeCloneDir();
	if (clonesDir) {
		const entries: string[] = [];
		try {
			for (const name of await readdir(clonesDir)) {
				entries.push(name);
			}
		} catch {
			// No clones; nothing to do.
		}
		if (entries.length > 0) {
			const sample = await duBytes(`${clonesDir}/${entries[0]}`);
			const estimated = (sample ?? 0) * entries.length;
			const note = `≈${
				fmtBytes(estimated)
			} (${entries.length} clones; quit Chrome first)`;
			if (apply) {
				try {
					await removeTree(clonesDir);
					printInfo(`Chrome code-sign clones: removed ${note}`);
				} catch (error) {
					printError(`Failed to remove Chrome code-sign clones: ${error}`);
					failed = true;
				}
			} else {
				printInfo(`Chrome code-sign clones: ${note}`);
			}
			freed += estimated;
		}
	}

	const targets = cacheTargets();
	const targetSizes = await measureSizes(
		targets.map((target) => target.path),
	);
	for (let index = 0; index < targets.length; index++) {
		const target = targets[index];
		const bytes = targetSizes[index];
		if (bytes === null || bytes === undefined || bytes === 0) continue;
		if (target.dependencyCache) {
			const freeRatio = await filesystemFreeRatio(target.path);
			const decision = decideDependencyCache({
				freeRatio,
				runningProcesses: await runningProcessNames(),
				toolProcesses: target.toolProcesses ?? [],
				excludeProcesses: target.excludeProcesses,
				allCaches,
			});
			if (decision.keep) {
				const threshold = Math.round(CACHE_AMPLE_FREE_SPACE_RATIO * 100);
				const reason = decision.reason === "tool-running"
					? `${decision.process} is running`
					: decision.reason === "ample-free-space"
					? `filesystem has ${
						Math.round((freeRatio ?? 0) * 100)
					}% free (threshold ${threshold}%)`
					: "process list unavailable; cannot confirm the tool is idle";
				printInfo(`${target.label}: kept ${fmtBytes(bytes)} — ${reason}`);
				continue;
			}
		}
		if (apply) {
			try {
				const privileged = await removeCachePath(target.path);
				printInfo(
					`${target.label}: removed ${fmtBytes(bytes)}${viaSudo(privileged)}`,
				);
			} catch (error) {
				printError(`Failed to remove ${target.label}: ${error}`);
				printInfo(
					`Clear it with \`sudo rm -rf "${target.path}"\` once sudo is available`,
				);
				failed = true;
				continue;
			}
		} else {
			printInfo(`${target.label}: ${fmtBytes(bytes)}`);
		}
		freed += bytes;
	}

	// `pnpm store path` points at the current versioned store (…/store/v11); its
	// parent also holds older vN stores left by pnpm upgrades that
	// `pnpm store prune` never cleans — on a single machine those were tens of
	// GB.
	//
	// Deleting the whole store root is only safe when nothing links into it. A
	// pnpm *global* install (`dot pnpm sync`, `~/.local/share/pnpm-global`)
	// records the store it was built from and symlinks its packages there, so
	// wiping that store silently breaks every managed CLI — opencode, codex,
	// grok, cf, vercel — even though their `node_modules` directories still
	// exist. Only ever remove versioned stores that no global install references.
	if (await commandExists("pnpm")) {
		const storePath = await pnpmStorePath();
		if (storePath) {
			const storeRoot = storePath.replace(/\/v\d+$/, "");
			const globalDirs = await pnpmGlobalInstallDirs();
			const referenced = await referencedPnpmStores(globalDirs);
			const entries = await readDirNames(storeRoot);
			const removable = globalDirs.length > 0 && referenced.length === 0
				? null // globals exist but we cannot tell which store they need
				: referenced.length === 0
				? [storeRoot] // no global installs: the old whole-root behaviour
				: selectPnpmStoresToRemove(storeRoot, entries, referenced);
			let bytes = 0;
			if (removable === null) {
				printWarning(
					"pnpm global packages are installed but their store could not be determined; keeping the pnpm store",
				);
			} else if (removable.length === 0) {
				printInfo(`pnpm store (${storeRoot}): nothing to remove`);
			} else {
				bytes = sumSizes(await measureSizes(removable));
				if (apply) {
					for (const target of removable) {
						try {
							const privileged = await removeCachePath(target);
							printInfo(
								`pnpm store: removed ${target}${viaSudo(privileged)}`,
							);
						} catch (error) {
							printError(`Failed to remove pnpm store: ${error}`);
							printInfo(
								`Clear it with \`sudo rm -rf "${target}"\` once sudo is available`,
							);
							bytes = 0;
							failed = true;
						}
					}
				} else {
					printInfo(
						`pnpm store: ${
							fmtBytes(bytes)
						} across ${removable.length} unreferenced store(s)`,
					);
				}
				freed += bytes;
				// The stores a global install links into are kept, but their
				// unreferenced packages can still go: `prune` only drops content
				// no project or global package points at.
				if (apply && referenced.length > 0) {
					printInfo("Pruning the active pnpm store…");
					const { success } = await runCommand([
						"pnpm",
						"store",
						"prune",
					]);
					if (!success) {
						printError("pnpm store prune failed; see output above");
						failed = true;
					}
				}
			}
		}
	}

	if (process.platform === "darwin" && (await commandExists("xcrun"))) {
		if (apply) {
			printInfo("Running `xcrun simctl delete unavailable`…");
			const { success } = await runCommand([
				"xcrun",
				"simctl",
				"delete",
				"unavailable",
			]);
			if (success) {
				printSuccess("Unavailable simulators deleted");
			} else {
				printError("xcrun simctl delete unavailable failed");
				failed = true;
			}
		} else {
			printInfo("Simulators: `xcrun simctl delete unavailable` on --apply");
		}
	}

	return failed ? cleanFailure(freed) : cleanSuccess(freed);
}

/** `pnpm store path` — the content-addressable package cache location. */
async function pnpmStorePath(): Promise<string | null> {
	const { success, stdout } = await runCommand(["pnpm", "store", "path"], {
		stdout: "piped",
	});
	if (!success || !stdout) return null;
	const path = stdout.trim().split("\n").pop()?.trim();
	return path || null;
}

/**
 * Directories a pnpm global install can live in: the dotfiles-managed
 * `pnpm-global` workspace and pnpm's own home. pnpm's default home is
 * `~/Library/pnpm` on macOS and the platform data home (`~/.local/share/pnpm`
 * or `%LOCALAPPDATA%/pnpm`) elsewhere; `PNPM_HOME` wins on every platform.
 */
export function pnpmGlobalInstallRoots(
	home: string,
	env = process.env,
	platform: NodeJS.Platform = process.platform,
): string[] {
	const managedData = env.XDG_DATA_HOME?.replace(/[\\/]+$/, "") ||
		join(home, ".local/share");
	const pnpmHome = env.PNPM_HOME?.replace(/[\\/]+$/, "");
	const fallback = platform === "darwin"
		? join(home, "Library/pnpm")
		: join(dataHome(home, env, platform), "pnpm");
	return [join(managedData, "pnpm-global"), pnpmHome || fallback];
}

/**
 * The `storeDir` a pnpm install recorded in its `.modules.yaml`.
 * pnpm writes that file as YAML in older versions and as JSON in newer ones,
 * so both spellings are accepted.
 */
export function parsePnpmStoreDir(modulesYaml: string): string | null {
	const yaml = modulesYaml.match(/^storeDir:\s*(.+)$/m);
	const json = modulesYaml.match(/"storeDir"\s*:\s*"([^"]+)"/);
	const raw = yaml?.[1] ?? json?.[1];
	if (!raw) return null;
	const value = raw.trim().replace(/^["']|["']$/g, "");
	return value.replace(/\/+$/, "") || null;
}

/**
 * Versioned stores inside one store root that no global install references.
 * Stores are `vN` directories; anything else in the root is left alone.
 */
export function selectPnpmStoresToRemove(
	storeRoot: string,
	entries: string[],
	referencedStoreDirs: string[],
): string[] {
	const root = storeRoot.replace(/\/+$/, "");
	const referenced = new Set(
		referencedStoreDirs.map((p) => p.replace(/\/+$/, "")),
	);
	return entries
		.filter((entry) => /^v\d+$/.test(entry))
		.map((entry) => `${root}/${entry}`)
		.filter((path) => !referenced.has(path));
}

/** Global install roots that actually contain packages. */
async function pnpmGlobalInstallDirs(): Promise<string[]> {
	const found: string[] = [];
	for (const root of pnpmGlobalInstallRoots(HOME)) {
		const modules = `${root}/node_modules`;
		if (!(await pathExists(modules))) continue;
		const names = await readDirNames(modules);
		if (names.length > 0) found.push(root);
	}
	return found;
}

/** Store directories the given global installs were built from. */
async function referencedPnpmStores(roots: string[]): Promise<string[]> {
	const referenced: string[] = [];
	for (const root of roots) {
		const modulesYaml = `${root}/node_modules/.modules.yaml`;
		if (!(await pathExists(modulesYaml))) continue;
		try {
			const parsed = parsePnpmStoreDir(await readFile(modulesYaml, "utf8"));
			if (parsed) referenced.push(parsed);
		} catch {
			// Unreadable metadata: the caller keeps the store rather than guess.
		}
	}
	return referenced;
}

async function readDirNames(path: string): Promise<string[]> {
	try {
		return await readdir(path);
	} catch {
		// Missing or unreadable: treat as empty.
		return [];
	}
}

/**
 * Delete Rust `target/` directories across the home directory with
 * `cargo-clean-all`. The standalone binary is invoked directly so this keeps
 * working even when the rustup `cargo` shim is broken.
 */
async function cleanCargoTargets(
	apply: boolean,
	keepDays: number,
): Promise<CleanCategoryResult> {
	if (!(await commandExists("cargo-clean-all"))) {
		printWarning(
			"cargo-clean-all not found; skipping Rust target directory cleanup",
		);
		return cleanSuccess();
	}

	const note = keepDays > 0
		? `keeping projects built in the last ${keepDays} days`
		: "all projects";
	if (!apply) {
		const args = cargoCleanAllArgs(keepDays, HOME).map((arg) =>
			arg === "--yes" ? "--dry-run" : arg
		);
		printInfo(`Rust target directories (${note}); previewing:`);
		const { success } = await runCommand(args);
		if (!success) {
			printError("cargo-clean-all preview failed; see output above");
			return cleanFailure();
		}
		return cleanSuccess();
	}

	printInfo(`Rust target directories (${note}):`);
	const { success } = await runCommand(cargoCleanAllArgs(keepDays, HOME));
	if (!success) {
		printError("cargo-clean-all failed; see output above");
		return cleanFailure();
	}
	printSuccess("Rust target directories cleaned");
	return cleanSuccess();
}

/**
 * Reclaim space from mbx's shared Rust build cache with `mbx gc`. mbx owns the
 * object store and managed target directories, so deleting them by hand is not
 * safe; its GC protects active builds and evicts to the configured budgets.
 */
async function cleanMbx(apply: boolean): Promise<CleanCategoryResult> {
	if (!(await commandExists("mbx"))) {
		printWarning("mbx not found; skipping shared Rust build cache cleanup");
		return cleanSuccess();
	}

	const { success, stdout } = await runCommand(mbxGcArgs(apply), {
		stdout: "piped",
	});
	const report = parseMbxGcReport(stdout ?? "");
	if (!success) {
		printError("mbx gc failed; see output above");
		return cleanFailure();
	}

	const verb = apply ? "evicted" : "would evict";
	printInfo(
		`mbx shared build cache: ${verb} ${fmtBytes(report.removedBytes)} (${
			fmtBytes(report.remainingBytes)
		} remains)`,
	);
	if (apply) printSuccess("mbx shared build cache collected");
	return cleanSuccess(report.removedBytes);
}

/**
 * Delete regenerable build artifacts (node_modules, build, Pods, .dart_tool, …)
 * from dormant projects under every existing project root.
 *
 * A project counts as active — and every artifact in it is kept — when its
 * source (anything that is not an artifact dir or `.git`) changed within the
 * last `keepDays` days. Within dormant projects only git-ignored directories
 * are deleted, so a committed `build/` survives; `dist` output is never
 * touched by design. Rust `target/` is left to the cargo category.
 */
async function cleanProjects(
	apply: boolean,
	keepDays: number,
): Promise<CleanCategoryResult> {
	const roots = await existingProjectRoots();
	if (roots.length === 0) {
		const configured = projectRoots().map((root) => displayPath(root));
		printInfo(
			`No project roots found (${
				configured.join(", ")
			}); skipping project build artifacts`,
		);
		return cleanSuccess();
	}
	if (!(await commandExists("git"))) {
		printWarning("git not found; skipping project build artifacts");
		return cleanSuccess();
	}

	const cutoff = keepDays > 0
		? Date.now() - keepDays * 24 * 60 * 60 * 1000
		: Number.POSITIVE_INFINITY;
	const stale: ArtifactHit[] = [];
	const seen = new Set<string>();
	let keptActive = 0;
	for (const root of roots) {
		const plan = await planStaleArtifacts(root, cutoff);
		keptActive += plan.keptActive;
		for (const hit of plan.stale) {
			// Roots may overlap; never plan the same artifact twice.
			if (seen.has(hit.path)) continue;
			seen.add(hit.path);
			stale.push(hit);
		}
	}
	if (keptActive > 0) {
		printInfo(
			`${keptActive} artifact dirs kept in projects touched within the last ${keepDays} days`,
		);
	}
	if (stale.length === 0) {
		printInfo("No stale project artifacts");
		return cleanSuccess();
	}

	const sizes = await measureSizes(stale.map((hit) => hit.path));
	const sized = stale.map((hit, index) => ({
		hit,
		bytes: sizes[index] ?? 0,
	}));
	sized.sort((a, b) => b.bytes - a.bytes);

	if (!apply) {
		for (const { hit, bytes } of sized) {
			printInfo(`  ${hit.path} — ${fmtBytes(bytes)}`);
		}
		return cleanSuccess(sized.reduce((total, { bytes }) => total + bytes, 0));
	}

	let freed = 0;
	let failed = false;
	for (const { hit, bytes } of sized) {
		try {
			const privileged = await removeCachePath(hit.path);
			printInfo(
				`${hit.name} removed (${fmtBytes(bytes)}): ${hit.path}${
					viaSudo(privileged)
				}`,
			);
			freed += bytes;
		} catch (error) {
			printError(`Failed to remove ${hit.path}: ${error}`);
			printInfo(
				`Clear it with \`sudo rm -rf "${hit.path}"\` once sudo is available`,
			);
			failed = true;
		}
	}
	return failed ? cleanFailure(freed) : cleanSuccess(freed);
}

async function cleanNix(apply: boolean): Promise<CleanCategoryResult> {
	if (!(await commandExists("nix-collect-garbage"))) {
		printWarning(
			"nix-collect-garbage not found; skipping nix garbage collection",
		);
		return cleanSuccess();
	}

	// `nh clean user` never needs elevation (unlike `nh clean all`, which wants
	// sudo for the system profile and hangs when there is no TTY). It covers the
	// user profiles, direnv gcroots, and a full store GC, so it is a superset of
	// the old `nix-collect-garbage -d`.
	if (await commandExists("nh")) {
		let failed = false;
		if (apply) {
			printInfo(
				"Running `nh clean user` (old generations, gcroots, store GC)…",
			);
			const { success } = await runCommand(["nh", "clean", "user"]);
			if (success) {
				printSuccess("Nix user profiles and store garbage collected");
			} else {
				printError("nh clean user failed; see output above");
				failed = true;
			}
			// Opportunistic: also clean system generations when sudo happens to be
			// cached (e.g. right after a rebuild). Fails silently otherwise.
			// Absolute nh: with secure_path in sudoers (darwin.nix), a bare name
			// would no longer resolve to the user-profile install.
			const system = await runCommand([
				"sudo",
				"-n",
				await resolveCommandPath("nh"),
				"clean",
				"all",
			]);
			if (system.success) {
				printSuccess("Nix system profiles garbage collected");
			} else {
				printInfo(
					"System profiles not cleaned (sudo credentials not cached) — run `sudo nh clean all` after a rebuild to reclaim those too",
				);
			}
		} else {
			printInfo("Running `nh clean user --dry`:");
			const { success } = await runCommand(["nh", "clean", "user", "--dry"]);
			if (!success) {
				printError("nh clean user --dry failed; see output above");
				failed = true;
			}
			printInfo(
				"System profiles: `sudo nh clean all` when sudo is available",
			);
		}
		return failed ? cleanFailure() : cleanSuccess();
	}

	if (apply) {
		printInfo(
			"Running `nix-collect-garbage -d` (old generations + unreferenced store paths)…",
		);
		const { success } = await runCommand(["nix-collect-garbage", "-d"]);
		if (success) {
			printSuccess("Nix store garbage collected");
			return cleanSuccess();
		}
		printError("nix-collect-garbage -d failed; see output above");
		return cleanFailure();
	}
	printInfo("Nix store: `nix-collect-garbage -d` on --apply");
	return cleanSuccess();
}

async function cleanTrash(apply: boolean): Promise<CleanCategoryResult> {
	const removals: string[] = [];
	for (const trash of trashRoots(HOME, process.env, process.platform)) {
		let names: string[];
		try {
			names = await readdir(trash);
		} catch {
			// Missing trash directory: not an error, just nothing to empty.
			continue;
		}
		for (const name of names) {
			removals.push(join(trash, name));
		}
	}
	if (removals.length === 0) return cleanSuccess();
	const bytes = sumSizes(await measureSizes(removals));
	if (bytes === 0) return cleanSuccess();
	if (apply) {
		try {
			for (const path of removals) {
				await removeTree(path);
			}
			printInfo(`Trash: emptied ${fmtBytes(bytes)}`);
		} catch (error) {
			printError(`Failed to empty Trash: ${error}`);
			return cleanFailure();
		}
	} else {
		printInfo(`Trash: ${fmtBytes(bytes)}`);
	}
	return cleanSuccess(bytes);
}

/** Uninstall rust toolchains except stable and the newest nightly. */
async function cleanRustup(apply: boolean): Promise<CleanCategoryResult> {
	const toolchainsDir = `${HOME}/.rustup/toolchains`;
	const names: string[] = [];
	try {
		for (const entry of await readdir(toolchainsDir, { withFileTypes: true })) {
			if (entry.isDirectory()) names.push(entry.name);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return cleanSuccess();
		}
		throw error;
	}
	if (names.length === 0) return cleanSuccess();

	// The floating `nightly-<target>` dir is what `rustfmt +nightly` resolves to;
	// keep it plus stable and the newest dated nightly. `.bak-*` dirs are always
	// rustup leftovers and always removable.
	const nightlies = names
		.filter((name) => name.startsWith("nightly-") && nightlyDate(name))
		.toSorted();
	const keep = new Set<string>(
		names.filter(
			(name) =>
				name.startsWith("stable-") ||
				(name.startsWith("nightly-") && !nightlyDate(name)),
		),
	);
	if (nightlies.length > 0) keep.add(nightlies[nightlies.length - 1]);

	const removals = names.filter((name) => !keep.has(name));
	if (removals.length === 0) return cleanSuccess();

	// `rustup` owns its toolchain directories; never delete them by hand when
	// the binary is missing. Skip only this category so later ones still run.
	if (!(await commandExists("rustup"))) {
		printWarning("rustup not found; skipping old Rust toolchain cleanup");
		return cleanSuccess();
	}

	const sizes = await measureSizes(
		removals.map((name) => `${toolchainsDir}/${name}`),
	);
	const bytes = sumSizes(sizes);

	if (apply) {
		let freed = 0;
		let failed = false;
		for (let index = 0; index < removals.length; index++) {
			const name = removals[index];
			printInfo(`rustup toolchain uninstall ${name}…`);
			const { success } = await runCommand([
				"rustup",
				"toolchain",
				"uninstall",
				name,
			]);
			if (success) {
				printSuccess(`Removed ${name}`);
				freed += sizes[index] ?? 0;
			} else {
				printError(`Failed to remove ${name}`);
				failed = true;
			}
		}
		return failed ? cleanFailure(freed) : cleanSuccess(freed);
	}
	printInfo(
		`${removals.length} old toolchains (keeping stable + ${
			nightlies[nightlies.length - 1] ?? "none"
		}): ${fmtBytes(bytes)}`,
	);
	for (const name of removals) {
		printInfo(`  - ${name}`);
	}
	return cleanSuccess(bytes);
}

/** Warning text when fseventsd's resident set exceeds the 4 GiB threshold. */
export function fseventsdWarningMessage(bytes: number | null): string | null {
	if (bytes === null || bytes <= FSEVENTSD_WARN_BYTES) return null;
	return `fseventsd is using ${fmtBytes(bytes)} RSS (> ${
		fmtBytes(FSEVENTSD_WARN_BYTES)
	}); restarting it needs sudo — \`sudo killall fseventsd\``;
}

/**
 * Print the fseventsd warning without taking any action. Restarting it is
 * privileged, so this only informs the user.
 */
export async function warnFseventsdMemory(
	processes?: ProcessEntry[] | null,
): Promise<number | null> {
	const table = processes === undefined ? await readProcessTable() : processes;
	if (table === null) return null;
	const bytes = fseventsdBytes(table);
	const message = fseventsdWarningMessage(bytes);
	if (message) printWarning(message);
	return bytes;
}

interface CleanDevicesOptions {
	apply: boolean;
	hours?: number;
	platform?: NodeJS.Platform;
	now?: number;
	processes?: ProcessEntry[] | null;
}

/**
 * Preview or shut down idle booted iOS simulators and running Android
 * emulators on macOS. Only devices older than `hours` with no live client are
 * candidates; preview is strictly read-only. No-op on other platforms.
 */
export async function cleanDevices(
	options: CleanDevicesOptions,
): Promise<CleanCategoryResult> {
	const apply = options.apply;
	const hours = options.hours ?? DEFAULT_DEVICE_IDLE_HOURS;
	const platform = options.platform ?? process.platform;
	if (platform !== "darwin") {
		printInfo("Device shutdown is macOS-only; skipping");
		return cleanSuccess();
	}
	const hoursError = validateDeviceHours(hours);
	if (hoursError) {
		printError(hoursError);
		return cleanFailure();
	}

	const processes = options.processes === undefined
		? await readProcessTable()
		: options.processes;
	await warnFseventsdMemory(processes);

	const simulators: SimulatorDevice[] = [];
	if (await commandExists("xcrun")) {
		const listed = await discoverBootedSimulators();
		if (listed === null) {
			printWarning(
				"Could not list booted iOS simulators with xcrun; skipping iOS simulators",
			);
		} else {
			simulators.push(...listed);
		}
	} else {
		printWarning("xcrun not found; skipping iOS simulators");
	}

	const emulators: AdbEmulator[] = [];
	if (await commandExists("adb")) {
		const listed = await discoverRunningEmulators();
		if (listed === null) {
			printWarning(
				"Could not list running Android emulators with adb; skipping Android emulators",
			);
		} else {
			for (const emulator of listed) {
				if (emulator.state === "device") {
					emulator.avdName = await queryAdbAvdName(emulator.serial);
				}
				emulators.push(emulator);
			}
		}
	} else {
		printWarning("adb not found; skipping Android emulators");
	}

	if (
		processes === null && (simulators.length > 0 || emulators.length > 0)
	) {
		printWarning(
			"ps unavailable; keeping all devices (cannot verify live clients)",
		);
	}

	const decisions = planDeviceCleanup({
		simulators,
		emulators,
		processes,
		thresholdHours: hours,
		nowMs: options.now ?? Date.now(),
		selfPid: process.pid,
	});

	if (decisions.length === 0) {
		printInfo("No booted iOS simulators or running Android emulators found");
		return cleanSuccess();
	}
	const simulatorCount = decisions.filter((device) => device.kind === "ios")
		.length;
	const emulatorCount = decisions.length - simulatorCount;
	printInfo(
		`Found ${simulatorCount} booted simulator(s) and ${emulatorCount} running emulator(s):`,
	);
	for (const device of decisions) {
		const kind = device.kind === "ios" ? "simulator" : "emulator";
		const age = device.ageSeconds === null
			? "age unknown"
			: `up ${formatDeviceAge(device.ageSeconds)}`;
		const memory = device.memoryBytes === null
			? "memory unknown"
			: `${fmtBytes(device.memoryBytes)} RSS`;
		const status = device.eligible
			? apply
				? "shutting down"
				: `would shut down (booted > ${hours}h, no detected client now)`
			: `kept (${device.keepReasons.join("; ")})`;
		printInfo(
			`  ${kind} ${device.name} [${device.id}] — ${age}, ${memory} — ${status}`,
		);
	}

	const eligible = decisions.filter((device) => device.eligible);
	if (eligible.length === 0) {
		printInfo(
			`No devices booted more than ${hours}h ago with no detected client`,
		);
		return cleanSuccess();
	}
	printWarning(
		"Eligibility is boot age plus no detected client right now, not elapsed idle time; paused sessions may qualify",
	);
	if (!apply) {
		printInfo(
			`${eligible.length} device(s) booted more than ${hours}h ago with no detected client; pass --apply to shut them down`,
		);
		return cleanSuccess();
	}

	let shutDown = 0;
	let failed = false;
	for (const device of eligible) {
		const success = device.kind === "ios"
			? await shutdownSimulator(device.id)
			: await shutdownEmulator(device.id);
		const kind = device.kind === "ios" ? "simulator" : "emulator";
		if (success) {
			shutDown++;
			printSuccess(`Shut down ${kind} ${device.name} [${device.id}]`);
		} else {
			failed = true;
			printError(`Failed to shut down ${kind} ${device.name} [${device.id}]`);
		}
	}
	if (shutDown > 0) printSuccess(`Shut down ${shutDown} device(s)`);
	return failed ? cleanFailure() : cleanSuccess();
}

/** Big items that need human judgment; never auto-deleted. */
async function printManualReviewTargets(): Promise<void> {
	printHeader("Also worth reviewing manually (not auto-deleted)");
	const roots = await existingProjectRoots();
	const notes: [string, string][] = [
		[
			"~/Downloads — installers, archives, torrents",
			"`dust -d 1 ~/Downloads`, delete what you no longer need",
		],
		[
			"~/.tart + ~/Parallels — macOS/Linux VM disk images (often 30–100 GB each)",
			"`tart list` → `tart delete <name>`; remove unused VMs from the Parallels Control Center",
		],
		[
			"~/fvm — Flutter SDK versions",
			"`fvm list`, then `fvm remove <version>` for releases you no longer target",
		],
		[
			"~/.local/share/containers — podman machine VM disks",
			"`podman machine list`, then remove unused machines/images (`podman system prune`)",
		],
		[
			"~/.android/avd — emulator images",
			"`avdmanager delete avd -n <name>` for unused devices",
		],
		[
			"~/.ollama — downloaded models",
			"`ollama list`, then `ollama rm <model>`",
		],
		[
			"~/.codex/logs_2.sqlite — Codex logs DB",
			"delete manually only while no Codex session is running",
		],
	];
	if (process.platform === "darwin") {
		notes.push(
			[
				"~/Library/Application Support/MobileSync/Backup — iPhone/iPad backups",
				"delete old device backups in Finder → Devices or Settings → General → Storage",
			],
			[
				"~/Library/Android/sdk — SDK + emulator system images",
				"`sdkmanager --uninstall` unused platforms/system-images",
			],
			[
				"~/Library/Developer/CoreSimulator/Devices",
				"`xcrun simctl delete <udid>` or erase unused device types",
			],
			[
				"~/Library/Application Support/Steam — game files",
				"uninstall unused games in Steam",
			],
		);
	}
	if (process.platform === "linux") {
		notes.push([
			"~/.cache — regenerable caches not listed above",
			"`du -sh ~/.cache/*`, then remove large entries you recognise",
		]);
	}
	const rootList = roots.length > 0
		? roots.map((root) => displayPath(root)).join(", ")
		: "project roots";
	notes.push([
		`${rootList} — build output that is deliberately kept`,
		"`dot clean --only projects --apply` removes node_modules/build/Pods in dormant projects; `dist` folders stay — prune those per project when unwanted",
	]);
	for (const [path, hint] of notes) {
		printWarning(`${path} — ${hint}`);
	}
}

function printSummary(freed: number, apply: boolean): void {
	if (apply) {
		printSuccess(`Cleaned ${fmtBytes(freed)} of reclaimable space`);
	} else {
		printInfo(
			`Estimated reclaim: ≈${
				fmtBytes(freed)
			} (dry run — pass --apply to delete)`,
		);
	}
}

/**
 * Run one cleanup category, reporting an unexpected error instead of letting
 * it abort the remaining categories.
 */
async function runCleanCategory(
	category: string,
	run: () => Promise<CleanCategoryResult>,
): Promise<CleanCategoryResult> {
	try {
		return await run();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		printError(`${category} category failed: ${message}`);
		return cleanFailure();
	}
}

export const cleanCommand = new Command()
	.description(
		"Reclaim disk space: stale AI session transcripts, regenerable caches, project build artifacts (node_modules, build, Pods, …), Rust target dirs, mbx shared build cache, nix GC; opt-in simulator/emulator shutdown on macOS (boot age + no detected client; paused sessions may qualify). Dry-run by default.",
	)
	.option("--apply", "Actually delete files (default is a dry-run report)")
	.option(
		"--days <days:number>",
		`Age threshold in days for session transcripts (minimum ${MIN_SESSION_RETENTION_DAYS})`,
		{ default: DEFAULT_SESSION_RETENTION_DAYS },
	)
	.option(
		"--only <category:string>",
		"Limit to a category: sessions, caches, cargo, mbx, projects, nix, rustup, trash, devices (opt-in, macOS; repeatable)",
		{ collect: true },
	)
	.option(
		"--all-caches",
		"Delete dependency download caches even when free space is ample (still keeps caches whose tool is running)",
	)
	.option(
		"--cargo-keep-days <days:number>",
		"Keep cargo target dirs of projects built within the last N days (0 = clean all)",
	)
	.option(
		"--projects-keep-days <days:number>",
		"Keep project build artifacts whose source changed within the last N days (0 = clean all)",
		{ default: 30 },
	)
	.option(
		"--device-hours <hours:number>",
		"Shut down simulators/emulators booted more than N hours ago with no detected client right now, not elapsed idle time (macOS, requires --only devices; paused sessions may qualify)",
		{ default: DEFAULT_DEVICE_IDLE_HOURS },
	)
	.action(async (options: CleanOptions) => {
		const apply = options.apply ?? false;
		const days = options.days ?? DEFAULT_SESSION_RETENTION_DAYS;
		const daysError = validateSessionRetentionDays(days);
		if (daysError) {
			printError(daysError);
			process.exit(1);
		}
		const deviceHours = options.deviceHours ?? DEFAULT_DEVICE_IDLE_HOURS;
		const deviceHoursError = validateDeviceHours(deviceHours);
		if (deviceHoursError) {
			printError(deviceHoursError);
			process.exit(1);
		}
		const cargoKeepDays = options.cargoKeepDays ?? 0;
		const projectsKeepDays = options.projectsKeepDays ?? 30;
		const only = options.only ?? [];
		const wants = (category: string) => cleanCategoryWanted(only, category);

		printHeader(
			`Cleaning disk space${
				apply ? "" : " (dry run — pass --apply to delete)"
			}`,
		);

		const free = await freeBytes();
		if (free !== null) printInfo(`Disk space free: ${fmtBytes(free)}`);
		if (process.platform === "darwin" && !wants("devices")) {
			await warnFseventsdMemory();
		}

		let freed = 0;
		let failed = false;
		const runCategory = async (
			category: string,
			run: () => Promise<CleanCategoryResult>,
		) => {
			const result = await runCleanCategory(category, run);
			freed += result.freed;
			if (result.failed) failed = true;
		};

		if (wants("sessions")) {
			printInfo(`AI session history older than ${days} days:`);
			await runCategory("sessions", () => cleanSessions(days, apply));
		}
		if (wants("caches")) {
			printInfo("Regenerable caches:");
			await runCategory(
				"caches",
				() => cleanCaches(apply, options.allCaches ?? false),
			);
		}
		if (wants("cargo")) {
			await runCategory("cargo", () => cleanCargoTargets(apply, cargoKeepDays));
		}
		if (wants("mbx")) {
			await runCategory("mbx", () => cleanMbx(apply));
		}
		if (wants("projects")) {
			await runCategory("projects", async () => {
				const roots = await existingProjectRoots();
				const displayRoots = (roots.length > 0 ? roots : projectRoots())
					.map((root) => displayPath(root))
					.join(", ");
				printInfo(
					`Project build artifacts in ${displayRoots} (keeping projects touched in the last ${projectsKeepDays} days):`,
				);
				return await cleanProjects(apply, projectsKeepDays);
			});
		}
		if (wants("nix")) {
			await runCategory("nix", () => cleanNix(apply));
		}
		if (wants("rustup")) {
			printInfo("Rust toolchains (keeping stable + newest nightly):");
			await runCategory("rustup", () => cleanRustup(apply));
		}
		if (wants("trash")) {
			await runCategory("trash", () => cleanTrash(apply));
		}
		if (wants("devices")) {
			printInfo(
				`iOS simulators and Android emulators (booted more than ${deviceHours}h ago with no detected client; macOS only):`,
			);
			await runCategory(
				"devices",
				() => cleanDevices({ apply, hours: deviceHours }),
			);
		}

		if (!apply) await printManualReviewTargets();
		printSummary(freed, apply);

		if (apply) {
			const after = await freeBytes();
			if (free !== null && after !== null) {
				printInfo(
					`Free space: ${fmtBytes(free)} → ${fmtBytes(after)}`,
				);
			}
		}

		if (failed) {
			printError("One or more cleanup categories failed");
			process.exitCode = 1;
		}
	});

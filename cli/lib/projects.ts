/**
 * Plan, sync, and capture the fleet's canonical project layout.
 *
 * Every machine keeps its repositories under a different root (`~/Developer`
 * on macOS, `~/code` on Linux) and each had accumulated a different subset,
 * so work started on one machine was simply absent on the others. A checked-in
 * manifest plus one idempotent sync is the permanent fix: `planProjects`
 * compares a machine against the manifest, `syncProjects` clones only what is
 * missing, and `captureManifest` turns a machine back into a candidate
 * manifest for a human to review.
 *
 * Nothing here prints or exits — the command layer owns presentation and exit
 * codes — and every filesystem or process boundary is injectable, so tests
 * never touch a real home directory or the network.
 *
 * Safety rules:
 *
 * - A path is only ever cloned into when it does not exist. Existing
 *   checkouts, checkouts with a different origin, and non-git directories are
 *   reported and left alone; nothing here can overwrite work.
 * - Dry runs never spawn a process, so `dot projects sync` is safe to run
 *   anywhere, including over SSH.
 * - Capture skips linked worktrees, backups, and upstream reference clones
 *   under `worktrees/` and `os/`; those are copies, not canonical projects.
 */

import { existsSync } from "node:fs";
import type { Dirent } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { runCommand } from "./config.ts";
import { pathExists, projectRoots } from "./devscan.ts";
import { runWithConcurrency } from "./fleet.ts";
import {
	ensureDir,
	errorCode,
	isNotFoundError,
	isPermissionError,
} from "./fs.ts";
import type { PlatformEnv } from "./platform.ts";
import type { ProjectEntry } from "./projects_manifest.ts";

/** Default number of repositories cloned at once by `syncProjects`. */
export const DEFAULT_SYNC_CONCURRENCY = 3;

/** Deepest relative path (in segments) `captureManifest` inspects for `.git`. */
export const CAPTURE_MAX_DEPTH = 4;

export interface ProjectRootDeps {
	env?: PlatformEnv;
	platform?: NodeJS.Platform;
	/** Whether a candidate root exists; injectable so tests never read home. */
	exists?: (path: string) => boolean;
}

/**
 * The single project root this machine syncs against.
 *
 * Candidates come from `devscan.projectRoots`, so `DOTFILES_PROJECT_ROOTS`
 * overrides the conventional per-platform layout exactly as every other
 * `dot` command sees it. The first candidate that exists wins; when none
 * exists the first candidate is returned so `sync` can create it.
 */
export function projectRoot(deps: ProjectRootDeps = {}): string {
	const roots = projectRoots(deps.env, deps.platform);
	const exists = deps.exists ?? existsSync;
	return roots.find((root) => exists(root)) ?? roots[0];
}

/** Repository path relative to the project root on `platform`. */
export function entryPath(
	entry: ProjectEntry,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform === "linux" && entry.linuxPath) return entry.linuxPath;
	return entry.path;
}

/** Drop a trailing `.git` suffix from a repository path. */
function stripGitSuffix(path: string): string {
	return path.replace(/\.git$/i, "");
}

function isGitHubHost(host: string): boolean {
	const lower = host.toLowerCase();
	return lower === "github.com" || lower === "www.github.com";
}

/**
 * Reduce a git remote URL to the manifest's `owner/repo` form.
 *
 * Handles the forms this fleet actually uses: `git@github.com:o/r.git`,
 * `https://github.com/o/r`, `ssh://git@github.com/o/r.git`, a trailing `.git`,
 * and trailing slashes. Bare `owner/repo` strings normalize to themselves.
 * Non-GitHub remotes keep their full normalized URL so they can never compare
 * equal to a GitHub manifest entry and silently count as present.
 */
export function normalizeGitOrigin(raw: string): string | null {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed) return null;

	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
		let url: URL;
		try {
			url = new URL(trimmed);
		} catch {
			return null;
		}
		const path = stripGitSuffix(url.pathname.replace(/^\/+/, ""));
		if (!path) return null;
		return isGitHubHost(url.hostname)
			? path.toLowerCase()
			: trimmed.toLowerCase();
	}

	const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed);
	if (scp) {
		const host = scp[1] ?? "";
		const path = stripGitSuffix(scp[2] ?? "");
		if (!path) return null;
		return isGitHubHost(host) ? path.toLowerCase() : trimmed.toLowerCase();
	}

	const bare = stripGitSuffix(trimmed);
	return bare ? bare.toLowerCase() : null;
}

/**
 * Extract the `remote.origin.url` value from a `.git/config` file.
 *
 * Reading the config directly keeps planning free of process spawns; a
 * checkout whose origin cannot be read is reported as a conflict rather than
 * silently treated as present.
 */
export function parseGitOrigin(config: string): string | null {
	let inOrigin = false;
	for (const rawLine of config.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#") || line.startsWith(";")) continue;
		if (line.startsWith("[")) {
			inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
			continue;
		}
		if (!inOrigin) continue;
		const match = /^url\s*=\s*(.*)$/i.exec(line);
		if (!match) continue;
		const value = (match[1] ?? "").trim().replace(/^"(.*)"$/, "$1");
		return value || null;
	}
	return null;
}

/** Config path for a checkout, following the `.git` file of a linked worktree. */
async function gitConfigPath(checkout: string): Promise<string | null> {
	const dotGit = join(checkout, ".git");
	let info;
	try {
		info = await lstat(dotGit);
	} catch (error) {
		if (isNotFoundError(error)) return null;
		throw error;
	}
	if (info.isDirectory()) return join(dotGit, "config");
	if (!info.isFile()) return null;

	let pointer: string;
	try {
		pointer = (await readFile(dotGit, "utf8")).trim();
	} catch (error) {
		if (isNotFoundError(error)) return null;
		throw error;
	}
	const match = /^gitdir:\s*(.+)$/im.exec(pointer);
	if (!match) return null;
	const rawGitDir = (match[1] ?? "").trim();
	if (!rawGitDir) return null;
	const gitDir = isAbsolute(rawGitDir)
		? rawGitDir
		: resolve(checkout, rawGitDir);

	let common: string;
	try {
		common = (await readFile(join(gitDir, "commondir"), "utf8")).trim();
	} catch (error) {
		if (isNotFoundError(error)) return join(gitDir, "config");
		throw error;
	}
	if (!common) return join(gitDir, "config");
	const commonDir = isAbsolute(common) ? common : resolve(gitDir, common);
	return join(commonDir, "config");
}

/** Raw `remote.origin.url` of a checkout, or null when it has no origin. */
export async function readOrigin(checkout: string): Promise<string | null> {
	const configPath = await gitConfigPath(checkout);
	if (!configPath) return null;
	let config: string;
	try {
		config = await readFile(configPath, "utf8");
	} catch (error) {
		if (isNotFoundError(error)) return null;
		throw error;
	}
	return parseGitOrigin(config);
}

export type ProjectState = "present" | "missing" | "conflict" | "occupied";

export interface ProjectPlan {
	/** Platform-resolved path relative to the project root. */
	path: string;
	absolutePath: string;
	origin: string;
	state: ProjectState;
	/** Whether an existing checkout's raw remote differed from `origin`. */
	foundOrigin?: string;
}

export interface ProjectsPlan {
	entries: ProjectPlan[];
	present: number;
	missing: number;
	conflicts: number;
	occupied: number;
}

export interface PlanDeps {
	platform?: NodeJS.Platform;
	exists?: (path: string) => Promise<boolean>;
	readOrigin?: (checkout: string) => Promise<string | null>;
}

function countState(
	entries: readonly ProjectPlan[],
	state: ProjectState,
): number {
	let count = 0;
	for (const entry of entries) {
		if (entry.state === state) count++;
	}
	return count;
}

/**
 * Classify every manifest entry against one project root.
 *
 * `present` needs a `.git` checkout whose origin matches the manifest. A
 * checkout with another origin is a `conflict`, an existing non-git path is
 * `occupied`, and anything absent is `missing`. Conflicts and occupied paths
 * are never cloned over.
 */
export async function planProjects(
	root: string,
	manifest: readonly ProjectEntry[],
	deps: PlanDeps = {},
): Promise<ProjectsPlan> {
	const platform = deps.platform ?? process.platform;
	const exists = deps.exists ?? pathExists;
	const originOf = deps.readOrigin ?? readOrigin;

	const entries = await Promise.all(
		manifest.map(async (entry): Promise<ProjectPlan> => {
			const path = entryPath(entry, platform);
			const absolutePath = join(root, path);
			if (!(await exists(join(absolutePath, ".git")))) {
				return {
					path,
					absolutePath,
					origin: entry.origin,
					state: (await exists(absolutePath)) ? "occupied" : "missing",
				};
			}

			// A checkout exists: only a matching origin counts as present. A
			// missing or unreadable origin is a conflict, never "occupied".
			const foundOrigin = (await originOf(absolutePath)) ?? undefined;
			const normalizedFound = foundOrigin
				? normalizeGitOrigin(foundOrigin)
				: null;
			const normalizedExpected = normalizeGitOrigin(entry.origin);
			const present = normalizedFound !== null &&
				normalizedFound === normalizedExpected;
			return {
				path,
				absolutePath,
				origin: entry.origin,
				state: present ? "present" : "conflict",
				...(foundOrigin ? { foundOrigin } : {}),
			};
		}),
	);

	return {
		entries,
		present: countState(entries, "present"),
		missing: countState(entries, "missing"),
		conflicts: countState(entries, "conflict"),
		occupied: countState(entries, "occupied"),
	};
}

export type CloneProject = (
	origin: string,
	destination: string,
) => Promise<void>;

export interface SyncDeps {
	/** Clones only run when this is exactly `true`; a dry run spawns nothing. */
	apply?: boolean;
	concurrency?: number;
	clone?: CloneProject;
}

export interface SyncFailure {
	path: string;
	error: string;
}

export interface SyncResult {
	/** Absolute paths of repositories cloned during this run. */
	cloned: string[];
	failed: SyncFailure[];
}

/** SSH clone URL for a manifest origin (`owner/repo`). */
export function githubCloneUrl(origin: string): string {
	return `git@github.com:${origin}.git`;
}

async function cloneFromGitHub(
	origin: string,
	destination: string,
): Promise<void> {
	const { success, code } = await runCommand(
		["git", "clone", githubCloneUrl(origin), destination],
		{ stdout: "null", stderr: "null" },
	);
	if (!success) {
		throw new Error(`git clone exited with code ${code}`);
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Clone the plan's missing entries into their manifest paths.
 *
 * Parent directories are created first, clones run with a small concurrency
 * cap, and each failure is collected instead of aborting the rest of the
 * batch. `present`, `conflict`, and `occupied` paths are never touched, and
 * with `apply: false` this function spawns nothing at all.
 */
export async function syncProjects(
	plan: ProjectsPlan,
	deps: SyncDeps = {},
): Promise<SyncResult> {
	if (deps.apply !== true) return { cloned: [], failed: [] };

	const clone = deps.clone ?? cloneFromGitHub;
	const missing = plan.entries.filter((entry) => entry.state === "missing");
	const cloned: Array<string | undefined> = missing.map(() => undefined);
	const failed: Array<SyncFailure | undefined> = missing.map(() => undefined);

	await runWithConcurrency(
		missing,
		deps.concurrency ?? DEFAULT_SYNC_CONCURRENCY,
		async (entry, index) => {
			try {
				await ensureDir(dirname(entry.absolutePath));
				await clone(entry.origin, entry.absolutePath);
				cloned[index] = entry.absolutePath;
			} catch (error) {
				failed[index] = {
					path: entry.absolutePath,
					error: errorMessage(error),
				};
			}
		},
	);

	return {
		cloned: cloned.filter((path): path is string => path !== undefined),
		failed: failed.filter(
			(failure): failure is SyncFailure => failure !== undefined,
		),
	};
}

export interface CaptureResult {
	/** Origin-bearing checkouts, sorted by path. */
	entries: ProjectEntry[];
	/** Relative paths of checkouts with no usable origin. */
	localOnly: string[];
}

export interface CaptureDeps {
	readOrigin?: (checkout: string) => Promise<string | null>;
	maxDepth?: number;
}

/** Whether a relative path is a copy, backup, or reference checkout. */
export function isExcludedProjectPath(relative: string): boolean {
	const segments = relative.split("/");
	if (segments[0] === "worktrees" || segments[0] === "os") return true;
	return segments.some((segment) =>
		segment.startsWith("_") ||
		segment.endsWith(".bak") ||
		segment.endsWith(".gen1") ||
		segment.includes("-test-")
	);
}

function isSkippableReadError(error: unknown): boolean {
	const code = errorCode(error);
	return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" ||
		isPermissionError(error);
}

/**
 * Discover the origin-bearing git checkouts below `roots` and turn them into
 * manifest entries, sorted by path.
 *
 * Linked worktrees (`.git` is a file), `worktrees/` and `os/` trees, backup
 * names, and checkouts with no origin are not canonical projects. Local-only
 * checkouts are returned separately so a human can decide what to do with
 * them; they cannot be cloned elsewhere without a remote.
 */
export async function captureManifest(
	roots: readonly string[],
	deps: CaptureDeps = {},
): Promise<CaptureResult> {
	const originOf = deps.readOrigin ?? readOrigin;
	const maxDepth = deps.maxDepth ?? CAPTURE_MAX_DEPTH;
	const found = new Map<string, ProjectEntry>();
	const localOnly = new Set<string>();

	async function visit(
		root: string,
		relative: string,
		depth: number,
	): Promise<void> {
		const dir = relative ? join(root, relative) : root;
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (error) {
			if (isSkippableReadError(error)) return;
			throw error;
		}

		if (
			relative &&
			entries.some((entry) => entry.name === ".git" && entry.isDirectory())
		) {
			const checkout = join(root, relative);
			const raw = await originOf(checkout);
			const origin = raw === null ? null : normalizeGitOrigin(raw);
			if (origin) {
				found.set(relative, { path: relative, origin });
			} else {
				localOnly.add(relative);
			}
			// Never descend into a checkout: nested clones are vendored
			// copies or submodules, not fleet projects.
			return;
		}

		if (depth >= maxDepth) return;
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
			const child = relative ? `${relative}/${entry.name}` : entry.name;
			if (isExcludedProjectPath(child)) continue;
			await visit(root, child, depth + 1);
		}
	}

	for (const root of roots) {
		await visit(root, "", 0);
	}

	const entries = [...found.values()].toSorted((a, b) =>
		a.path.localeCompare(b.path)
	);
	return { entries, localOnly: [...localOnly].toSorted() };
}

/**
 * Platform-specific filesystem conventions.
 *
 * Everything here is a pure function of `(home, env, platform)` so macOS,
 * Linux, and Windows behaviour can be tested from any host. Defaults are
 * evaluated at call time; callers pass explicit values when they already have
 * them (or when tests need a different platform).
 */

import { join } from "node:path";

/** Environment variables consulted by the platform lookups. */
export type PlatformEnv = Record<string, string | undefined>;

/** Trim a trailing separator, leaving filesystem roots alone. */
function stripTrailingSeparators(path: string): string {
	if (/^[A-Za-z]:[\\/]$/.test(path)) return path;
	return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

/** The user's home directory for the given platform. */
export function homeDir(
	env: PlatformEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	const home = env.HOME?.trim() ||
		(platform === "win32" ? env.USERPROFILE?.trim() : undefined);
	return stripTrailingSeparators(home || "/tmp");
}

/**
 * XDG cache home: `$XDG_CACHE_HOME`, macOS `~/Library/Caches`, Linux
 * `~/.cache`, Windows `%LOCALAPPDATA%`.
 */
export function cacheHome(
	home: string,
	env: PlatformEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	const xdg = env.XDG_CACHE_HOME?.trim();
	if (xdg) return stripTrailingSeparators(xdg);
	if (platform === "darwin") return join(home, "Library/Caches");
	if (platform === "win32") {
		const local = env.LOCALAPPDATA?.trim();
		return local ? stripTrailingSeparators(local) : join(home, "AppData/Local");
	}
	return join(home, ".cache");
}

/**
 * XDG data home: `$XDG_DATA_HOME`, macOS `~/Library/Application Support`,
 * Linux `~/.local/share`, Windows `%LOCALAPPDATA%`.
 */
export function dataHome(
	home: string,
	env: PlatformEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	const xdg = env.XDG_DATA_HOME?.trim();
	if (xdg) return stripTrailingSeparators(xdg);
	if (platform === "darwin") return join(home, "Library/Application Support");
	if (platform === "win32") {
		const local = env.LOCALAPPDATA?.trim();
		return local ? stripTrailingSeparators(local) : join(home, "AppData/Local");
	}
	return join(home, ".local/share");
}

/**
 * Directories whose contents are "in the trash".
 *
 * Windows has no plain per-user trash directory (the Recycle Bin lives in the
 * Explorer shell), so this returns an empty list and callers skip the
 * category. Linux follows the XDG trash spec: `$XDG_DATA_HOME/Trash/files`,
 * plus the legacy `~/.Trash`.
 */
export function trashRoots(
	home: string,
	env: PlatformEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string[] {
	if (platform === "darwin") return [join(home, ".Trash")];
	if (platform === "linux") {
		return dedupe([
			join(dataHome(home, env, platform), "Trash/files"),
			join(home, ".Trash"),
		]);
	}
	return [];
}

/**
 * Absolute `rm` binary for a privileged removal.
 *
 * `sudo`'s secure_path covers root-owned directories only, so a bare `rm`
 * could resolve through a user-writable bin directory on the root side.
 * macOS keeps it in `/bin`, everyone else in `/usr/bin`; Windows never takes
 * this path because privileged removal is refused there.
 */
export function privilegedRmPath(
	platform: NodeJS.Platform = process.platform,
): string {
	return platform === "darwin" ? "/bin/rm" : "/usr/bin/rm";
}

/** Shorten a path under `home` to `~/...` for display. */
export function displayPath(
	path: string,
	home: string = homeDir(),
): string {
	const base = stripTrailingSeparators(home);
	if (path === base) return "~";
	if (path.startsWith(`${base}/`) || path.startsWith(`${base}\\`)) {
		return `~${path.slice(base.length)}`;
	}
	return path;
}

/** Split a path list and drop blanks while preserving order. */
export function dedupe(paths: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const path of paths) {
		const trimmed = stripTrailingSeparators(path.trim());
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

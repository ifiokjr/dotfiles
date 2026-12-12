/**
 * Resolve paths and configuration for the dotfiles CLI.
 *
 * The dotfiles repo is found by walking up from cwd or falling back to
 * ~/Developer/.dotfiles. This mirrors the logic in the bash setup script.
 */

import { constants } from "node:fs";
import {
	access,
	lstat,
	readdir,
	readFile,
	readlink,
	realpath,
	rmdir,
	stat,
	symlink,
	unlink,
} from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { ensureDir, exists, isNotFoundError } from "./fs.ts";
import { runProcess } from "./process.ts";

/** Current dotfiles CLI version. */
export const VERSION = "0.1.0";

/**
 * Well-known default location for the dotfiles repo. Evaluated lazily (HOME
 * at call time) so tests can isolate resolution by pointing HOME at a temp
 * directory.
 */
export function defaultDotfilesDir(): string {
	return join(process.env.HOME ?? "~", "Developer/.dotfiles");
}

/** Detect the current platform. */
export type Platform = "macos" | "linux" | "windows" | "bsd";

export function detectPlatform(): Platform {
	switch (process.platform) {
		case "darwin":
			return "macos";
		case "linux":
			return "linux";
		case "win32":
			return "windows";
		default:
			return "bsd";
	}
}

/** Detect CPU architecture in Nix format. */
export function detectArch(): string {
	switch (process.arch) {
		case "arm64":
			return "aarch64";
		case "x64":
			return "x86_64";
		default:
			return process.arch;
	}
}

/** Get the Nix system triple (e.g. "aarch64-darwin"). */
export function nixSystem(): string {
	return `${detectArch()}-${detectPlatform()}`;
}

/** Resolve the dotfiles repository directory. */
export async function resolveDotfilesDir(): Promise<string> {
	// 1. DOTFILES_DIR env var (highest priority — explicit user intent)
	const envDir = process.env.DOTFILES_DIR;
	if (envDir && await exists(envDir, { isDirectory: true })) {
		return envDir;
	}

	// 2. The deployed checkout, implied by ~/.config/nix symlinks. Commands
	//    execute scripts from the resolved repo (apply.sh, setup, hooks), so a
	//    cwd walk-up must never win over the checkout the machine actually
	//    builds from — otherwise any untrusted clone containing Configs/ and
	//    setup would have its scripts executed by `dot setup`/`dot nix`.
	const deployedDir = await resolveDeployedDotfilesDir();
	if (deployedDir) {
		return deployedDir;
	}

	// 3. Default location (the conventional dev clone)
	const defaultDir = defaultDotfilesDir();
	if (await exists(defaultDir, { isDirectory: true })) {
		return defaultDir;
	}

	// 4. Walk up from cwd looking for a marker — last resort, used by the
	//    bootstrap flow that runs `setup` from inside a fresh clone before
	//    anything is deployed.
	let dir = process.cwd();
	for (let i = 0; i < 20; i++) {
		if (
			await exists(join(dir, "Configs"), { isDirectory: true }) &&
			await exists(join(dir, "setup"), { isFile: true })
		) {
			return dir;
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}

	throw new Error(
		"Cannot find dotfiles repository. Set DOTFILES_DIR or run from within the repo.",
	);
}

/** Resolve the nix config directory (follows symlinks). */
export async function resolveNixConfigDir(
	dotfilesDir: string,
): Promise<string> {
	const home = process.env.HOME ?? "~";
	const linkPath = join(home, ".config/nix");

	// If it's a symlink, resolve it
	try {
		const info = await lstat(linkPath);
		if (info.isSymbolicLink()) {
			return await realpath(linkPath);
		}
	} catch {
		// Doesn't exist — fall through
	}

	// Check if flake.nix exists and is a symlink to the repo
	const flakeNix = join(linkPath, "flake.nix");
	try {
		const flakeStat = await lstat(flakeNix);
		if (flakeStat.isSymbolicLink()) {
			const resolved = await realpath(flakeNix);
			return dirname(resolved);
		}
	} catch {
		// fall through
	}

	// Check if the directory exists and has flake.nix
	if (await exists(join(linkPath, "flake.nix"), { isFile: true })) {
		return linkPath;
	}

	// Fall back to the repo path (CI / non-deployed scenario)
	return join(dotfilesDir, "Configs/nix/.config/nix");
}

/** Resolve the machine.nix path. */
export function machineConfigPath(nixConfigDir: string): string {
	return join(nixConfigDir, "machine.nix");
}

/**
 * Resolve the machine.nix file to read and write, matching the flake's own
 * lookup order: the resolved nix config dir first (passed to nix as
 * NIX_USER_CONFIG_DIR), then ~/.config/nix/machine.nix — the canonical
 * location written by Hooks/nix/post.sh and generate-machine-config. When
 * the file exists in neither place, the ~/.config/nix location is returned
 * as the generation target, so a fresh clone (machine.nix is gitignored)
 * can bootstrap itself.
 */
export async function resolveMachineConfigPath(
	nixConfigDir: string,
): Promise<string> {
	const home = process.env.HOME ?? "~";

	if (await exists(join(nixConfigDir, "machine.nix"), { isFile: true })) {
		return join(nixConfigDir, "machine.nix");
	}

	return join(home, ".config/nix", "machine.nix");
}

/**
 * Dotfiles repo root implied by the deployed ~/.config/nix symlinks, if any.
 * On machines where tuckr links the nix config into a checkout — either a
 * dir-level symlink of ~/.config/nix itself, or per-file symlinks (flake.nix)
 * inside a real ~/.config/nix directory — that checkout is the one nix builds
 * from, and the one `rebuild` should update, evaluate, and compile from.
 * Returns null when the links are missing or don't point inside a dotfiles
 * checkout (verified with the same Configs + setup markers used by
 * resolveDotfilesDir).
 */
export async function resolveDeployedDotfilesDir(): Promise<string | null> {
	const home = process.env.HOME ?? "~";
	const linkPath = join(home, ".config/nix");

	const nixDirs: string[] = [];
	try {
		const flakeNix = join(linkPath, "flake.nix");
		if ((await lstat(flakeNix)).isSymbolicLink()) {
			nixDirs.push(dirname(await realpath(flakeNix)));
		}
	} catch {
		// flake.nix is not a symlink — fall through
	}
	try {
		if ((await lstat(linkPath)).isSymbolicLink()) {
			nixDirs.push(await realpath(linkPath));
		}
	} catch {
		// ~/.config/nix does not exist — fall through
	}

	for (const nixDir of nixDirs) {
		let dir = nixDir;
		// Walk up from the nix dir to the repo root (Configs/nix/.config/nix is
		// up to four levels below it).
		for (let depth = 0; depth < 5; depth++) {
			if (
				await exists(join(dir, "Configs"), { isDirectory: true }) &&
				await exists(join(dir, "setup"), { isFile: true })
			) {
				return dir;
			}

			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	}

	return null;
}

/**
 * Platform-specific Tuckr dotfiles directory. Tuckr resolves every group
 * source from here and compares it against the literal target of an existing
 * symlink, so links pointing at another checkout (for example the development
 * checkout at ~/Developer/.dotfiles) are reported as conflicts.
 */
export function resolveTuckrDir(): string {
	const home = process.env.HOME ?? "~";
	switch (detectPlatform()) {
		case "macos":
			return join(home, "Library/Application Support/dotfiles");
		case "windows":
			return join(home, "AppData/Roaming/dotfiles");
		default:
			return join(home, ".config/dotfiles");
	}
}

/** Path of the compiled CLI binary inside a dotfiles checkout. */
const DOT_CLI_BINARY_RELATIVE = "Configs/scripts/.local/bin/dotfiles";

/** Compiled CLI binary path inside a dotfiles checkout. */
export function compiledDotCliBinary(dotfilesDir: string): string {
	return join(dotfilesDir, DOT_CLI_BINARY_RELATIVE);
}

/**
 * Binary that the installed ~/.local/bin/dotfiles link should point at: the
 * one inside the Tuckr checkout when it exists, otherwise the compiled binary
 * in the checkout being installed from.
 *
 * `tuckr add --force scripts` removes a ~/.local/bin/dotfiles symlink whose
 * target is not exactly the Tuckr path and does not recreate it in the same
 * run, which leaves ~/.local/bin/dot dangling and the `dot` command missing.
 * Keeping the link on the Tuckr path avoids the conflict entirely.
 */
export async function resolveDotCliBinary(
	compiledBinary: string,
): Promise<string> {
	const deployedBinary = join(resolveTuckrDir(), DOT_CLI_BINARY_RELATIVE);
	if (await exists(deployedBinary, { isFile: true })) {
		return deployedBinary;
	}

	return compiledBinary;
}

export interface DotCliLinks {
	/** True when a link was missing or pointed somewhere else. */
	changed: boolean;
	/** ~/.local/bin/dotfiles — the path Tuckr deploys for the scripts group. */
	dotfilesLink: string;
	/** ~/.local/bin/dot — the short command name. */
	dotLink: string;
}

/**
 * Point ~/.local/bin/dotfiles and ~/.local/bin/dot at the compiled CLI binary.
 * Idempotent: links that already point at the right target are left alone.
 */
export async function ensureDotCliLinks(
	binary: string,
	binDir = join(process.env.HOME ?? "~", ".local/bin"),
): Promise<DotCliLinks> {
	const dotfilesLink = join(binDir, "dotfiles");
	const dotLink = join(binDir, "dot");

	const dotfilesChanged = await ensureSymlink(dotfilesLink, binary);
	const dotChanged = await ensureSymlink(dotLink, dotfilesLink);

	return {
		changed: dotfilesChanged || dotChanged,
		dotfilesLink,
		dotLink,
	};
}

/**
 * Create or repoint a symlink, returning true when the path changed. A real
 * file at a path the CLI owns (a stale copy of the binary) is replaced: the
 * caller is explicitly installing the CLI, not adopting files.
 */
async function ensureSymlink(
	linkPath: string,
	target: string,
): Promise<boolean> {
	try {
		const info = await lstat(linkPath);
		if (info.isSymbolicLink() && (await readlink(linkPath)) === target) {
			return false;
		}

		if (info.isDirectory()) {
			await rmdir(linkPath);
		} else {
			await unlink(linkPath);
		}
	} catch (error) {
		if (!isNotFoundError(error)) throw error;
	}

	await ensureDir(dirname(linkPath));
	await symlink(target, linkPath);
	return true;
}

/**
 * Re-run the shared Nushell vendor autoload refresh
 * (Configs/scripts/.local/bin/refresh-nu-vendor-autoloads). The generated
 * integrations embed tool binary paths, so after a rebuild or reload changes
 * the tool set they must be regenerated or cleaned. Non-fatal: a failed or
 * missing refresh only leaves integrations stale, it should never block the
 * caller.
 */
/** Default wall-clock budget for refreshing Nushell vendor autoload scripts. */
export const SHELL_REFRESH_TIMEOUT_MS = 60_000;

export async function refreshShellIntegrations(
	dotfilesDir: string,
	timeoutMs = SHELL_REFRESH_TIMEOUT_MS,
): Promise<boolean> {
	const script = join(
		dotfilesDir,
		"Configs/scripts/.local/bin/refresh-nu-vendor-autoloads",
	);

	if (!await exists(script, { isFile: true })) {
		printWarning(
			"refresh-nu-vendor-autoloads not found; skipping shell integration refresh",
		);
		return false;
	}

	printHeader("Refreshing shell integrations");
	const result = await runProcess([script], {
		cwd: dotfilesDir,
		timeoutMs,
	});
	if (result.timedOut) {
		printWarning(
			`Shell integration refresh timed out after ${
				Math.round(timeoutMs / 1000)
			}s; integrations may be stale`,
		);
		return false;
	}
	if (!result.success) {
		printWarning(
			`Shell integration refresh failed (exit ${result.code}); integrations may be stale`,
		);
		return false;
	}

	return true;
}

/** Known setup presets. */
export interface Preset {
	name: string;
	description: string;
	defaultLite: boolean;
}

export const PRESETS: Record<string, Preset> = {
	core: {
		name: "core",
		description:
			"Safe default: core shell, editor, and foundational CLI tooling.",
		defaultLite: true,
	},
	dev: {
		name: "dev",
		description: "Core setup plus developer-focused tools and managed CLIs.",
		defaultLite: true,
	},
	workstation: {
		name: "workstation",
		description:
			"Full personal-machine setup, including GUI-heavy applications.",
		defaultLite: false,
	},
	ci: {
		name: "ci",
		description:
			"Minimal non-interactive setup intended for CI and containers.",
		defaultLite: true,
	},
};

/** Known machine presets (stored in machine.nix, not setup presets). */
export const MACHINE_PRESETS: Record<string, string> = {
	"agent-apps":
		"AI coding agent suite: Antigravity, Claude, Cursor, OpenCode, T3 Code, and ZCode desktop apps with their CLIs.",
};

/** Discover all configuration groups by scanning Configs/ directory. */
export async function discoverGroups(dotfilesDir: string): Promise<string[]> {
	const configsDir = join(dotfilesDir, "Configs");
	const groups: string[] = [];

	try {
		for (const entry of await readdir(configsDir, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				groups.push(entry.name);
			}
		}
	} catch {
		// Configs/ doesn't exist
	}

	return groups.toSorted();
}

/** Load a group's TOML metadata. */
export async function loadGroupMetadata(
	dotfilesDir: string,
	groupName: string,
): Promise<GroupMetadata> {
	const metadataPath = join(dotfilesDir, `Configs/${groupName}.group.toml`);

	if (!await exists(metadataPath)) {
		return {
			description: groupName,
			presets: [],
			dependsOn: [],
			phase: "normal",
			platforms: [],
		};
	}

	const content = await readFile(metadataPath, "utf8");
	const parsed = parseSimpleToml(content);

	return {
		description: String(parsed.description ?? groupName),
		presets: parseStringArray(parsed.presets),
		dependsOn: parseStringArray(parsed.depends_on),
		phase: validatePhase(parsed.phase),
		platforms: parseStringArray(parsed.platforms),
	};
}

export interface GroupMetadata {
	description: string;
	presets: string[];
	dependsOn: string[];
	phase: "early" | "bootstrap" | "normal" | "late";
	platforms: string[];
}

/** Phase validation — defaults to "normal". */
function validatePhase(value: unknown): GroupMetadata["phase"] {
	const valid = ["early", "bootstrap", "normal", "late"];
	if (typeof value === "string" && valid.includes(value)) {
		return value as GroupMetadata["phase"];
	}
	return "normal";
}

/** Minimal TOML parser — handles flat key=value and simple arrays. */
function parseSimpleToml(content: string): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		const eqIndex = trimmed.indexOf("=");
		if (eqIndex === -1) continue;

		const key = trimmed.slice(0, eqIndex).trim();
		let value: unknown = trimmed.slice(eqIndex + 1).trim();

		if (typeof value === "string") {
			if (value.startsWith('"') && value.endsWith('"')) {
				value = value.slice(1, -1);
			} else if (value.startsWith("[") && value.endsWith("]")) {
				// Parse simple arrays like ["a", "b"]
				value = value.slice(1, -1)
					.split(",")
					.map((s: string) => s.trim().replace(/^"|"$/g, ""))
					.filter((s: string) => s.length > 0);
			}
		}

		result[key] = value;
	}
	return result;
}

function parseStringArray(value: unknown): string[] {
	if (Array.isArray(value)) return value as string[];
	if (typeof value === "string") {
		return value.split(/\s+/).filter((s) => s.length > 0);
	}
	return [];
}

/** Find an executable on PATH. */
export async function findExecutable(name: string): Promise<string | null> {
	if (!name) return null;
	return await Promise.resolve(
		Bun.which(name, { PATH: process.env.PATH }) ?? null,
	);
}

/**
 * Oldest Bun that can install dependencies from this repo's `cli/bun.lock`.
 *
 * The lockfile is `"lockfileVersion": 2`, which Bun 1.4.0 introduced (Bun 1.4
 * writes v2 and still reads v0/v1; see the Bun 1.4 release notes). Older
 * releases fail `bun install --frozen-lockfile` with "Unknown lockfile
 * version". 1.4.4, which nixpkgs may supply, is accepted.
 */
export const MINIMUM_BUN_VERSION = "1.4.0";

/**
 * Parse a `bun --version` string such as "1.4.5" or "1.4.5-canary.1" into
 * numeric components. Returns null for output that is not a version.
 */
export function parseBunVersion(
	output: string,
): [number, number, number] | null {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(
		output.trim(),
	);
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether `version` is new enough to read the repo's lockfile. */
export function supportsBunLockfile(version: string): boolean {
	const parsed = parseBunVersion(version);
	const minimum = parseBunVersion(MINIMUM_BUN_VERSION);
	if (!parsed || !minimum) return false;

	const [major, minor, patch] = parsed;
	const [minMajor, minMinor, minPatch] = minimum;
	if (major !== minMajor) return major > minMajor;
	if (minor !== minMinor) return minor > minMinor;
	return patch >= minPatch;
}

/**
 * Candidate locations for the Bun binary that compiles this CLI.
 *
 * `dot` is itself compiled, so it cannot rely solely on PATH lookup in places
 * like non-login SSH sessions or nix-darwin (where user packages live under
 * `/etc/profiles/per-user`). Nix-managed installs come first: a manually
 * installed `~/.bun` or `$BUN_INSTALL` can be older than the lockfile format
 * and must never shadow the Bun Nix provides. The home-based Nix profile is
 * first so a caller can isolate resolution by pointing HOME at a temp
 * directory. PATH is only consulted by `resolveBunBinary`, last.
 */
export function bunCandidatePaths(
	home: string,
	user: string,
	bunInstall?: string,
): string[] {
	return [
		home ? `${home}/.nix-profile/bin/bun` : "",
		user ? `/etc/profiles/per-user/${user}/bin/bun` : "",
		home
			? `${home}/.local/state/nix/profiles/home-manager/home-path/bin/bun`
			: "",
		"/run/current-system/sw/bin/bun",
		"/nix/var/nix/profiles/default/bin/bun",
		bunInstall ? `${bunInstall}/bin/bun` : "",
		home ? `${home}/.bun/bin/bun` : "",
		"/opt/homebrew/bin/bun",
		"/usr/local/bin/bun",
	].filter((path) => path.length > 0);
}

/** A Bun executable and the version it reported. */
export interface BunBinary {
	path: string;
	version: string;
}

/** Result of searching for a Bun new enough to compile the CLI. */
export interface BunResolution {
	/** Usable Bun, or null when every candidate was missing, broken, or old. */
	binary: BunBinary | null;
	/** Executables that answered `--version` with a version below the minimum. */
	tooOld: BunBinary[];
}

const BUN_VERSION_PROBE_TIMEOUT_MS = 2000;

/** Run `<candidate> --version` with a timeout; null when it cannot answer. */
async function probeBunVersion(path: string): Promise<string | null> {
	try {
		const result = await runProcess([path, "--version"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeoutMs: BUN_VERSION_PROBE_TIMEOUT_MS,
			killGraceMs: 200,
			pipeDrainTimeoutMs: 200,
		});
		if (!result.success) return null;
		return result.stdout.trim().split("\n")[0]?.trim() || null;
	} catch {
		return null;
	}
}

/**
 * Locate a Bun new enough to compile the CLI.
 *
 * Every known location and every PATH entry is probed with `--version`;
 * candidates that are missing, cannot run, or predate the lockfile format are
 * skipped instead of being handed to `bun install --frozen-lockfile`. Pass
 * `candidates` to resolve against an explicit list (used by tests).
 */
export async function resolveBunBinary(
	candidates?: string[],
): Promise<BunResolution> {
	const search = candidates ?? [
		...bunCandidatePaths(
			process.env.HOME ?? "",
			process.env.USER ?? "",
			process.env.BUN_INSTALL,
		),
		...(process.env.PATH ?? "")
			.split(delimiter)
			.filter(Boolean)
			.map((dir) => join(dir, "bun")),
	];

	const tooOld: BunBinary[] = [];
	for (const candidate of new Set(search)) {
		try {
			if (!(await stat(candidate)).isFile()) continue;
		} catch {
			// Not installed here; try the next known location.
			continue;
		}

		const version = await probeBunVersion(candidate);
		if (!version) continue;
		if (supportsBunLockfile(version)) {
			return { binary: { path: candidate, version }, tooOld };
		}
		tooOld.push({ path: candidate, version });
	}

	return { binary: null, tooOld };
}

/** Explain a failed Bun search, naming the minimum and every stale version. */
export function formatBunResolutionError(resolution: BunResolution): string {
	const stale = resolution.tooOld.length > 0
		? `; too old: ${
			resolution.tooOld
				.map(({ path, version }) => `${path} (${version})`)
				.join(", ")
		}`
		: "";
	return `no Bun >= ${MINIMUM_BUN_VERSION} found${stale}. Install Bun ${MINIMUM_BUN_VERSION}+ and re-run.`;
}

/** Check if a command is available on PATH. */
export async function commandExists(name: string): Promise<boolean> {
	try {
		const proc = Bun.spawn([name, "--version"], {
			env: { ...process.env },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		const code = await proc.exited;
		return code === 0;
	} catch {
		return false;
	}
}

type StdioOption = "inherit" | "piped" | "null";

function mapStdio(value: StdioOption | undefined): "inherit" | "pipe" | "ignore" {
	switch (value) {
		case "piped":
			return "pipe";
		case "null":
			return "ignore";
		default:
			return "inherit";
	}
}

/** Run a shell command and stream output to stdout/stderr. */
export async function runCommand(
	cmd: string[],
	options?: {
		cwd?: string;
		env?: Record<string, string>;
		stdin?: StdioOption;
		stdout?: StdioOption;
		stderr?: StdioOption;
	},
): Promise<{ code: number; stdout?: string; success: boolean }> {
	const proc = Bun.spawn(cmd, {
		cwd: options?.cwd,
		env: options?.env ? { ...process.env, ...options.env } : { ...process.env },
		stdin: mapStdio(options?.stdin),
		stdout: mapStdio(options?.stdout),
		stderr: mapStdio(options?.stderr),
	});

	const stdoutPromise = options?.stdout === "piped" && proc.stdout
		? new Response(proc.stdout).text()
		: Promise.resolve(undefined);
	const stderrPromise = options?.stderr === "piped" && proc.stderr
		? new Response(proc.stderr).text()
		: Promise.resolve(undefined);

	const [code, stdout] = await Promise.all([
		proc.exited,
		stdoutPromise,
		stderrPromise,
	]);

	return { code, stdout, success: code === 0 };
}

/**
 * Resolve a command name to its absolute path via the login shell's PATH.
 * Used before invoking user-installed binaries under `sudo`, whose
 * secure_path only covers root-owned directories: the absolute path keeps
 * those invocations working without re-opening PATH-based lookup to shims.
 * Returns the bare name when resolution fails so callers degrade gracefully.
 */
export async function resolveCommandPath(name: string): Promise<string> {
	const proc = Bun.spawn(["bash", "-lc", `command -v ${name}`], {
		env: { ...process.env },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
	});
	const [code, rawStdout] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
	]);
	if (code !== 0) return name;
	const path = rawStdout.trim();
	return path.split("\n")[0] || name;
}

/**
 * Trusted system/Nix bin directories searched for privileged commands.
 * Matches `secure_path` in `Configs/nix/.config/nix/darwin.nix`.
 */
export const TRUSTED_PRIVILEGED_DIRS = [
	"/run/current-system/sw/bin",
	"/nix/var/nix/profiles/default/bin",
	"/usr/local/bin",
	"/usr/bin",
	"/bin",
	"/usr/sbin",
	"/sbin",
] as const;

/** Trusted system directories for locating `sudo` itself (excludes `/usr/local/bin`). */
export const TRUSTED_SUDO_DIRS = [
	"/usr/bin",
	"/bin",
	"/run/current-system/sw/bin",
	"/usr/sbin",
	"/sbin",
] as const;

/**
 * Env override for commands whose binaries run under `sudo`. sudo resolves
 * the target binary through the caller's PATH, and prependBootstrapPath()
 * places $HOME-relative (user-writable) directories first — a shim planted
 * in ~/.local/bin would otherwise execute as root on the next rebuild.
 * Restrict root-invoked lookups to root-owned bin directories only.
 */
export function privilegedPathEnv(): Record<string, string> {
	return {
		PATH: TRUSTED_PRIVILEGED_DIRS.join(":"),
	};
}

/**
 * Resolve an executable strictly from trusted system directories — never from
 * caller PATH or a login shell. When searching the default system directories,
 * every candidate must also be root-owned and not group/world-writable so a
 * user-writable `/usr/local/bin` shim cannot escalate via `sudo`.
 */
export async function resolveTrustedExecutable(
	name: string,
	options: {
		trustedDirs?: readonly string[];
		requireRootOwned?: boolean;
	} = {},
): Promise<string | null> {
	if (!name || name.includes("/") || name === "." || name === "..") {
		return null;
	}

	const dirs = options.trustedDirs ??
		(name === "sudo" ? TRUSTED_SUDO_DIRS : TRUSTED_PRIVILEGED_DIRS);
	const requireRootOwned = options.requireRootOwned ??
		options.trustedDirs === undefined;

	for (const dir of dirs) {
		const candidate = join(dir, name);
		try {
			const info = await stat(candidate);
			if (!info.isFile()) continue;
			await access(candidate, constants.X_OK);
			if (requireRootOwned) {
				if (info.uid !== 0 || (info.mode & 0o022) !== 0) continue;
			}
			return candidate;
		} catch {
			continue;
		}
	}

	return null;
}

/** Format a command for display (for dry-run output). */
export function formatCommand(cmd: string[]): string {
	return cmd.map((part) =>
		part.includes(" ") || part.includes('"') ? `"${part}"` : part
	).join(" ");
}

/** Join command arguments into a single shell string. */
export function shellCommand(args: string[]): string {
	return args.map(shellQuote).join(" ");
}

/** Quote a value for safe inclusion in a shell command string. */
export function shellQuote(value: string): string {
	if (/^[A-Za-z0-9_@%+=:,./#-]+$/.test(value)) return value;
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Colored output helpers. */
export const colors = {
	red: (s: string) => `\x1b[0;31m${s}\x1b[0m`,
	green: (s: string) => `\x1b[0;32m${s}\x1b[0m`,
	yellow: (s: string) => `\x1b[1;33m${s}\x1b[0m`,
	blue: (s: string) => `\x1b[0;34m${s}\x1b[0m`,
	cyan: (s: string) => `\x1b[0;36m${s}\x1b[0m`,
	bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

/** Print helpers matching the bash setup script's output style. */
export function printHeader(msg: string) {
	console.log(`\n${colors.bold(colors.cyan("==>"))} ${colors.bold(msg)}`);
}

export function printSuccess(msg: string) {
	console.log(`${colors.green("✓")} ${msg}`);
}

export function printError(msg: string) {
	console.error(`${colors.red("✗")} ${msg}`);
}

export function printWarning(msg: string) {
	console.log(`${colors.yellow("⚠")} ${msg}`);
}

export function printInfo(msg: string) {
	console.log(`${colors.blue("→")} ${msg}`);
}

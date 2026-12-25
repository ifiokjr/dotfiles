import { expect, test } from "bun:test";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	unlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CACHE_AMPLE_FREE_SPACE_RATIO,
	cacheTargets,
	cargoCleanAllArgs,
	collectOldFiles,
	DEFAULT_SESSION_RETENTION_DAYS,
	decideDependencyCache,
	filesystemFreeRatio,
	fmtBytes,
	freeBytes,
	isSudoRemovablePath,
	mapWithConcurrency,
	mbxGcArgs,
	MIN_SESSION_RETENTION_DAYS,
	normalizeProcessName,
	parseDfAvailableKilobytes,
	parseMbxGcReport,
	parsePnpmStoreDir,
	pnpmGlobalInstallRoots,
	removeCachePath,
	selectPnpmStoresToRemove,
	sessionRetentionCutoffMs,
	validateSessionRetentionDays,
} from "../commands/clean.ts";
import { isPermissionError } from "../lib/fs.ts";
import {
	cacheHome,
	dataHome,
	privilegedRmPath,
	trashRoots,
} from "../lib/platform.ts";

test("fmtBytes formats human-readable sizes", () => {
	expect(fmtBytes(0)).toBe("0 B");
	expect(fmtBytes(512)).toBe("512 B");
	expect(fmtBytes(1024)).toBe("1.0 KB");
	expect(fmtBytes(1536 * 1024)).toBe("1.5 MB");
	expect(fmtBytes(3 * 1024 * 1024 * 1024)).toBe("3.0 GB");
	expect(fmtBytes(1.5 * 1024 * 1024 * 1024 * 1024)).toBe("1.5 TB");
});

test("parseDfAvailableKilobytes parses macOS df output", () => {
	const macOS =
		"Filesystem     1024-blocks      Used Available Capacity iused ifree %iused  Mounted on\n" +
		"/dev/disk3s1s1  1953540352 1820434048 103106304    95%  1000     0   100%   /\n";
	expect(parseDfAvailableKilobytes(macOS)).toBe(103106304 * 1024);
});

test("parseDfAvailableKilobytes parses Linux df output", () => {
	const linux =
		"Filesystem     1K-blocks      Used Available Use% Mounted on\n" +
		"/dev/nvme0n1p2 499052924 356317072 117380860  76% /\n";
	expect(parseDfAvailableKilobytes(linux)).toBe(117380860 * 1024);
});

test("parseDfAvailableKilobytes returns null on bad input", () => {
	expect(parseDfAvailableKilobytes("")).toBeNull();
	expect(parseDfAvailableKilobytes("df: /: No such file or directory"))
		.toBeNull();
	expect(parseDfAvailableKilobytes("Filesystem 1K-blocks Used Available\n"))
		.toBeNull();
});

test("freeBytes reads available space through statfs", async () => {
	const bytes = await freeBytes(tmpdir());
	expect(bytes).not.toBeNull();
	expect(bytes ?? 0).toBeGreaterThan(0);
});

test("freeBytes returns null when statfs and df both fail", async () => {
	expect(await freeBytes(join(tmpdir(), "dot-clean-no-such-path"))).toBeNull();
});

test("filesystemFreeRatio reads a directory's filesystem and returns null when unreadable", async () => {
	const ratio = await filesystemFreeRatio(tmpdir());
	expect(ratio).not.toBeNull();
	expect(ratio ?? -1).toBeGreaterThanOrEqual(0);
	expect(ratio ?? 2).toBeLessThanOrEqual(1);
	expect(await filesystemFreeRatio(join(tmpdir(), "dot-clean-no-such-path")))
		.toBeNull();
});

test("decideDependencyCache keeps caches with ample free space", () => {
	expect(
		decideDependencyCache({
			freeRatio: CACHE_AMPLE_FREE_SPACE_RATIO,
			runningProcesses: [],
			toolProcesses: ["nix", "devenv"],
		}),
	).toEqual({ keep: true, reason: "ample-free-space" });
	expect(
		decideDependencyCache({
			freeRatio: 0.9,
			runningProcesses: ["bash"],
			toolProcesses: ["nix", "devenv"],
		}),
	).toEqual({ keep: true, reason: "ample-free-space" });
});

test("decideDependencyCache reclaims idle caches at low free space", () => {
	expect(
		decideDependencyCache({
			freeRatio: CACHE_AMPLE_FREE_SPACE_RATIO - 0.01,
			runningProcesses: ["bash"],
			toolProcesses: ["nix", "devenv"],
		}),
	).toEqual({ keep: false });
});

test("normalizeProcessName normalizes observed process names", () => {
	expect(normalizeProcessName("/nix/store/abc/bin/.devenv-wrapped")).toBe(
		"devenv",
	);
	expect(normalizeProcessName("C:\\Users\\me\\AppData\\Local\\npm.exe"))
		.toBe("npm");
	expect(normalizeProcessName("dart:fvm")).toBe("dart");
	expect(normalizeProcessName("dart:dartdev_ao")).toBe("dart");
	expect(normalizeProcessName("npm view npm ve")).toBe("npm");
	// Linux truncates `comm` to 15 characters, cutting off `-wrapped`.
	expect(normalizeProcessName("nix-build-wrapp")).toBe("nix-build");
	expect(normalizeProcessName("cargo-clippy-wr")).toBe("cargo-clippy");
});

test("decideDependencyCache keeps a running tool at low free space", () => {
	expect(
		decideDependencyCache({
			freeRatio: 0.05,
			runningProcesses: ["NIX", "devenv"],
			toolProcesses: ["nix", "devenv"],
		}),
	).toEqual({ keep: true, reason: "tool-running", process: "nix" });
});

test("decideDependencyCache matches renamed Dart, Nix, and cargo processes", () => {
	for (const name of ["dart:fvm", "dart:dartdev_ao"]) {
		expect(
			decideDependencyCache({
				freeRatio: 0.05,
				runningProcesses: [name],
				toolProcesses: ["dart", "flutter"],
			}),
		).toEqual({ keep: true, reason: "tool-running", process: "dart" });
	}
	const nixTools = ["nix", "devenv", "nix-*"];
	const nixExclude = ["nix-daemon", "determinate-nix*"];
	for (const name of [".devenv-wrapped", "nix-build", "nix-shell"]) {
		const expected = normalizeProcessName(name);
		expect(
			decideDependencyCache({
				freeRatio: 0.05,
				runningProcesses: [name],
				toolProcesses: nixTools,
				excludeProcesses: nixExclude,
			}),
		).toEqual({ keep: true, reason: "tool-running", process: expected });
	}
	const cargoTools = [
		"cargo",
		"rustc",
		"clippy-driver",
		"rustdoc",
		"mbx",
		"mbx-rustc",
		"cargo-*",
	];
	for (
		const name of [
			"clippy-driver",
			"cargo-clippy",
			"cargo-nextest",
			"mbx",
			"mbx-rustc",
		]
	) {
		expect(
			decideDependencyCache({
				freeRatio: 0.05,
				runningProcesses: [name],
				toolProcesses: cargoTools,
			}),
		).toEqual({ keep: true, reason: "tool-running", process: name });
	}
	expect(
		decideDependencyCache({
			freeRatio: 0.05,
			runningProcesses: ["npm view npm ve"],
			toolProcesses: ["npm", "npx", "yarn"],
		}),
	).toEqual({ keep: true, reason: "tool-running", process: "npm" });
});

test("decideDependencyCache does not treat nix-daemon alone as cache use", () => {
	const nixTools = ["nix", "devenv", "nix-*"];
	const nixExclude = ["nix-daemon", "determinate-nix*"];
	expect(
		decideDependencyCache({
			freeRatio: 0.05,
			runningProcesses: ["nix-daemon"],
			toolProcesses: nixTools,
			excludeProcesses: nixExclude,
		}),
	).toEqual({ keep: false });
	expect(
		decideDependencyCache({
			freeRatio: 0.05,
			runningProcesses: ["determinate-nix"],
			toolProcesses: nixTools,
			excludeProcesses: nixExclude,
		}),
	).toEqual({ keep: false });
	expect(
		decideDependencyCache({
			freeRatio: 0.9,
			runningProcesses: ["nix-daemon"],
			toolProcesses: nixTools,
			excludeProcesses: nixExclude,
		}),
	).toEqual({ keep: true, reason: "ample-free-space" });
});

test("decideDependencyCache --all-caches skips only the ample-space check", () => {
	expect(
		decideDependencyCache({
			freeRatio: 0.9,
			runningProcesses: ["bash"],
			toolProcesses: ["nix", "devenv"],
			allCaches: true,
		}),
	).toEqual({ keep: false });
	expect(
		decideDependencyCache({
			freeRatio: 0.05,
			runningProcesses: ["devenv"],
			toolProcesses: ["nix", "devenv"],
			allCaches: true,
		}),
	).toEqual({ keep: true, reason: "tool-running", process: "devenv" });
});

test("decideDependencyCache falls back to reclaiming when free space is unreadable", () => {
	expect(
		decideDependencyCache({
			freeRatio: null,
			runningProcesses: ["bash"],
			toolProcesses: ["nix", "devenv"],
		}),
	).toEqual({ keep: false });
	expect(
		decideDependencyCache({
			freeRatio: null,
			runningProcesses: ["nix"],
			toolProcesses: ["nix", "devenv"],
		}),
	).toEqual({ keep: true, reason: "tool-running", process: "nix" });
});

test("decideDependencyCache keeps caches when processes cannot be listed", () => {
	expect(
		decideDependencyCache({
			freeRatio: 0.05,
			runningProcesses: null,
			toolProcesses: ["nix", "devenv"],
		}),
	).toEqual({ keep: true, reason: "processes-unavailable" });
	expect(
		decideDependencyCache({
			freeRatio: 0.9,
			runningProcesses: null,
			toolProcesses: ["nix", "devenv"],
			allCaches: true,
		}),
	).toEqual({ keep: true, reason: "processes-unavailable" });
});

test("cacheHome and dataHome follow XDG then platform defaults", () => {
	expect(cacheHome("/Users/me", {}, "darwin")).toBe(
		join("/Users/me", "Library/Caches"),
	);
	expect(dataHome("/Users/me", {}, "darwin")).toBe(
		join("/Users/me", "Library/Application Support"),
	);
	expect(cacheHome("/home/me", {}, "linux")).toBe(join("/home/me", ".cache"));
	expect(dataHome("/home/me", {}, "linux")).toBe(
		join("/home/me", ".local/share"),
	);
	expect(cacheHome("/home/me", { XDG_CACHE_HOME: "/cache/" }, "linux")).toBe(
		"/cache",
	);
	expect(dataHome("/home/me", { XDG_DATA_HOME: "/data/" }, "linux")).toBe(
		"/data",
	);
	expect(
		cacheHome(
			"C:\\Users\\me",
			{ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
			"win32",
		),
	).toBe("C:\\Users\\me\\AppData\\Local");
});

test("privilegedRmPath picks the absolute rm per platform", () => {
	expect(privilegedRmPath("darwin")).toBe("/bin/rm");
	expect(privilegedRmPath("linux")).toBe("/usr/bin/rm");
	expect(privilegedRmPath("freebsd")).toBe("/usr/bin/rm");
});

test("cargoCleanAllArgs skips confirmation by default", () => {
	const args = cargoCleanAllArgs(0, "/home/test");
	expect(args[0]).toBe("cargo-clean-all");
	expect(args[1]).toBe("--yes");
	expect(args.includes("--keep-days")).toBe(false);
	expect(args[args.length - 1]).toBe("/home/test");
});

test("cargoCleanAllArgs keeps recent projects and skips platform dirs", () => {
	const darwin = cargoCleanAllArgs(7, "/Users/test", "darwin");
	expect(darwin.includes("--keep-days")).toBe(true);
	expect(darwin.includes("7")).toBe(true);
	expect(darwin.filter((arg) => arg === "--skip").length).toBe(3);
	expect(darwin.includes(join("/Users/test", "Library"))).toBe(true);
	expect(darwin.includes(join("/Users/test", "Downloads"))).toBe(true);
	expect(darwin.includes(join("/Users/test", ".Trash"))).toBe(true);

	const linux = cargoCleanAllArgs(7, "/home/test", "linux");
	expect(linux.filter((arg) => arg === "--skip").length).toBe(4);
	expect(linux.includes(join("/home/test", ".cache"))).toBe(true);
	expect(linux.includes(join("/home/test", ".local/share"))).toBe(true);
	expect(linux.includes(join("/home/test", "Downloads"))).toBe(true);
	expect(linux.includes(join("/home/test", ".Trash"))).toBe(true);

	const win32 = cargoCleanAllArgs(7, "C:\\Users\\test", "win32");
	expect(win32.filter((arg) => arg === "--skip").length).toBe(3);
	expect(win32.includes(join("C:\\Users\\test", "AppData"))).toBe(true);
	expect(win32.includes(join("C:\\Users\\test", "Downloads"))).toBe(true);
	expect(win32.includes(join("C:\\Users\\test", "$Recycle.Bin"))).toBe(true);
});

test("mbxGcArgs previews with dry-run and reads JSON", () => {
	expect(mbxGcArgs(false)).toEqual(["mbx", "gc", "--dry-run", "--json"]);
	expect(mbxGcArgs(true)).toEqual(["mbx", "gc", "--json"]);
});

test("parseMbxGcReport sums evicted and remaining bytes", () => {
	const report = {
		action_store: { removed_bytes: 100, remaining_bytes: 10 },
		targets: { removed_bytes: 50, remaining_bytes: 20 },
		incremental: { removed_bytes: 5, remaining_bytes: 1 },
		generated: { removed_bytes: 2, remaining_bytes: 3 },
	};
	expect(parseMbxGcReport(JSON.stringify(report))).toEqual({
		removedBytes: 157,
		remainingBytes: 34,
	});
	expect(parseMbxGcReport("not json")).toEqual({
		removedBytes: 0,
		remainingBytes: 0,
	});
});

test("session retention defaults to 365 days", () => {
	expect(DEFAULT_SESSION_RETENTION_DAYS).toBe(365);
	const now = Date.UTC(2026, 0, 1);
	expect(sessionRetentionCutoffMs(DEFAULT_SESSION_RETENTION_DAYS, now)).toBe(
		now - 365 * 24 * 60 * 60 * 1000,
	);
});

test("session retention rejects values below 183 days", () => {
	expect(MIN_SESSION_RETENTION_DAYS).toBe(183);
	expect(validateSessionRetentionDays(182)).toContain("183");
	expect(validateSessionRetentionDays(30)).not.toBeNull();
	expect(validateSessionRetentionDays(MIN_SESSION_RETENTION_DAYS)).toBeNull();
	expect(validateSessionRetentionDays(DEFAULT_SESSION_RETENTION_DAYS))
		.toBeNull();
});

test("session cleanup keeps old transcripts under the 365-day threshold", async () => {
	const dir = await mkdtemp(join(tmpdir(), "clean-sessions-"));
	const now = Date.UTC(2026, 0, 1);
	const dayMs = 24 * 60 * 60 * 1000;
	const stale = join(dir, "stale.jsonl");
	const recentOld = join(dir, "recent-old.jsonl");
	try {
		await writeFile(stale, "stale", "utf8");
		await writeFile(recentOld, "recent", "utf8");
		const staleTime = new Date(now - 400 * dayMs);
		const recentOldTime = new Date(now - 120 * dayMs);
		await utimes(stale, staleTime, staleTime);
		await utimes(recentOld, recentOldTime, recentOldTime);

		const cutoff = sessionRetentionCutoffMs(
			DEFAULT_SESSION_RETENTION_DAYS,
			now,
		);
		const { files } = await collectOldFiles(dir, cutoff);
		expect(files).toEqual([stale]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

async function pathExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch {
		return false;
	}
}

async function expectPermissionDenied(action: () => Promise<unknown>) {
	let caught: unknown;
	try {
		await action();
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeDefined();
	expect(isPermissionError(caught)).toBe(true);
}

/**
 * Stand-in for the root-owned entries a stray `sudo npm install` leaves in a
 * cache: an unwritable directory blocks unlink with EACCES/EPERM for the test
 * user just like root ownership does, and only a privileged removal can clear
 * it.
 */
async function makeLockedCache(root: string): Promise<string> {
	const locked = `${root}/locked`;
	await mkdir(locked, { recursive: true });
	await writeFile(`${locked}/payload`, "x", "utf8");
	await chmod(locked, 0o500);
	return locked;
}

/** Undo `makeLockedCache` when a test left the tree behind. */
async function unlockAndRemove(root: string, locked: string): Promise<void> {
	await chmod(locked, 0o700).catch(() => {});
	await rm(root, { recursive: true, force: true }).catch(() => {});
}

/**
 * Run `action` with a `sudo` shim first on PATH. The shim logs its argv and
 * then emulates root's `rm -rf`: the test's blocker is only an unwritable
 * directory, and root ignores permission bits, so granting write permission
 * stands in for CAP_DAC_OVERRIDE.
 */
async function withFakeSudo(
	script: (logPath: string) => string,
	action: (logPath: string) => Promise<void>,
): Promise<void> {
	const binDir = await mkdtemp(join(tmpdir(), "fake-sudo-"));
	const logPath = `${binDir}/calls.log`;
	const sudoPath = `${binDir}/sudo`;
	await writeFile(sudoPath, script(logPath), "utf8");
	await chmod(sudoPath, 0o755);

	const originalPath = process.env.PATH ?? "";
	process.env.PATH = `${binDir}:${originalPath}`;
	try {
		await action(logPath);
	} finally {
		process.env.PATH = originalPath;
		await rm(binDir, { recursive: true, force: true });
	}
}

/**
 * Emulates root's `rm -rf`: the blocker the tests create is only an unwritable
 * directory, and root ignores permission bits, so granting write permission
 * stands in for CAP_DAC_OVERRIDE. `printf '%s\n' "$*"` logs the argv portably —
 * `echo` cannot be used, because dash treats a leading `-n` as its own flag and
 * drops it from the log.
 */
const emulatedRootRm = (logPath: string) =>
	[
		"#!/bin/sh",
		`printf '%s\\n' "$*" >> '${logPath}'`,
		`if [ "$1" = "-n" ]; then shift; fi`,
		// The shim is only ever handed a single path, as the final argument.
		`target=""`,
		`for arg in "$@"; do target="$arg"; done`,
		`chmod -R u+rwX "$target" 2>/dev/null`,
		`rm -rf "$target"`,
		"",
	].join("\n");

test("isSudoRemovablePath allows only paths inside HOME", () => {
	expect(isSudoRemovablePath("/Users/me/.npm/_cacache", "/Users/me")).toBe(
		true,
	);
	// HOME itself (with or without a trailing slash) is never removable.
	expect(isSudoRemovablePath("/Users/me", "/Users/me")).toBe(false);
	expect(isSudoRemovablePath("/Users/me/", "/Users/me")).toBe(false);
	// Neither is a sibling that merely shares the HOME prefix, an ancestor, or
	// a path a bad `pnpm store path` could report.
	expect(isSudoRemovablePath("/Users/megan/.npm", "/Users/me")).toBe(false);
	expect(isSudoRemovablePath("/Users", "/Users/me")).toBe(false);
	expect(isSudoRemovablePath("/", "/Users/me")).toBe(false);
	expect(isSudoRemovablePath("/tmp/.npm/_cacache", "/Users/me")).toBe(false);
	// A HOME that itself carries a trailing slash still matches.
	expect(isSudoRemovablePath("/Users/me/.npm", "/Users/me/")).toBe(true);
	// `..` must be collapsed before the prefix check. A string prefix would
	// treat these as inside HOME and hand them to `sudo rm -rf`.
	expect(isSudoRemovablePath("/Users/me/../../etc", "/Users/me")).toBe(false);
	expect(
		isSudoRemovablePath("/Users/me/foo/../../../etc/passwd", "/Users/me"),
	).toBe(false);
	expect(
		isSudoRemovablePath("/Users/me/../../Users/megan/.npm", "/Users/me"),
	).toBe(false);
	// A `..` that stays inside HOME is still removable.
	expect(isSudoRemovablePath("/Users/me/foo/../.npm", "/Users/me")).toBe(true);
	// Only the `..` entry itself escapes; a name that merely starts with dots
	// is still inside HOME.
	expect(isSudoRemovablePath("/Users/me/..cache", "/Users/me")).toBe(true);
	expect(isSudoRemovablePath("etc", "/Users/me")).toBe(false);
	// There is no sudo fallback on Windows.
	expect(isSudoRemovablePath("/Users/me/.npm", "/Users/me", "win32")).toBe(
		false,
	);
	expect(
		isSudoRemovablePath(
			"C:\\Users\\me\\AppData\\Local\\npm-cache",
			"C:\\Users\\me",
			"win32",
		),
	).toBe(false);
});

test("removeCachePath removes a user-owned cache without sudo", async () => {
	const dir = await mkdtemp(join(tmpdir(), "clean-plain-"));
	await writeFile(`${dir}/payload`, "x", "utf8");

	expect(await removeCachePath(dir)).toBe(false);
	expect(await pathExists(dir)).toBe(false);
});

test("removeCachePath retries with sudo for root-owned entries", async () => {
	const home = process.env.HOME ?? "/tmp";
	const dir = await mkdtemp(join(home, ".clean-probe-"));
	const locked = await makeLockedCache(dir);
	try {
		await withFakeSudo(emulatedRootRm, async (logPath) => {
			expect(await removeCachePath(dir)).toBe(true);
			expect(await pathExists(dir)).toBe(false);
			expect((await readFile(logPath, "utf8")).trim()).toBe(
				`${privilegedRmPath()} -rf ${dir}`,
			);
		});
	} finally {
		await unlockAndRemove(dir, locked);
	}
});

test("removeCachePath reports the denial when sudo fails", async () => {
	const home = process.env.HOME ?? "/tmp";
	const dir = await mkdtemp(join(home, ".clean-probe-"));
	const locked = await makeLockedCache(dir);
	try {
		// sudo with no cached credentials and no TTY: the caller must see the
		// original permission error so it can print the manual command.
		await withFakeSudo(() => "#!/bin/sh\nexit 1\n", async () => {
			await expectPermissionDenied(() => removeCachePath(dir));
			expect(await pathExists(dir)).toBe(true);
		});
	} finally {
		await unlockAndRemove(dir, locked);
	}
});

test("removeCachePath refuses a symlink that escapes HOME", async () => {
	// `~/link` -> an outside directory. The lexical path is inside HOME, but
	// `rm -rf ~/link/locked` would delete the outside tree. Only the resolved
	// path is safe to hand to sudo.
	const home = process.env.HOME ?? "/tmp";
	const outside = await mkdtemp(join(tmpdir(), "clean-escape-"));
	const link = `${home}/.clean-escape-${crypto.randomUUID()}`;
	const locked = await makeLockedCache(outside);
	try {
		await symlink(outside, link);
		await withFakeSudo(emulatedRootRm, async (logPath) => {
			await expectPermissionDenied(() => removeCachePath(`${link}/locked`));
			expect(await pathExists(logPath)).toBe(false);
			expect(await pathExists(`${outside}/locked`)).toBe(true);
		});
	} finally {
		await unlink(link).catch(() => {});
		await unlockAndRemove(outside, locked);
	}
});

test("removeCachePath never escalates outside HOME", async () => {
	// Only the path guard stands between a bad value from `pnpm store path` (or
	// a platform lookup) and `sudo rm -rf`, so it must refuse before sudo runs.
	const dir = await mkdtemp(join(tmpdir(), "clean-outside-"));
	const locked = await makeLockedCache(dir);
	try {
		await withFakeSudo(emulatedRootRm, async (logPath) => {
			await expectPermissionDenied(() => removeCachePath(dir));
			expect(await pathExists(logPath)).toBe(false);
			expect(await pathExists(dir)).toBe(true);
		});
	} finally {
		await unlockAndRemove(dir, locked);
	}
});

test("parsePnpmStoreDir reads the storeDir from .modules.yaml", () => {
	const yaml = [
		"layoutVersion: 5",
		"storeDir: /Users/me/Library/pnpm/store/v11",
		"virtualStoreDir: .pnpm",
		"",
	].join("\n");
	expect(parsePnpmStoreDir(yaml)).toBe("/Users/me/Library/pnpm/store/v11");
	// Quoted values and trailing slashes are normalised.
	expect(parsePnpmStoreDir(`storeDir: "/Users/me/store/v3/"`)).toBe(
		"/Users/me/store/v3",
	);
	// Current pnpm writes the same file as JSON.
	expect(
		parsePnpmStoreDir(
			`{\n  "storeDir": "/Users/me/Library/pnpm/store/v11",\n  "virtualStoreDir": ".pnpm"\n}`,
		),
	).toBe("/Users/me/Library/pnpm/store/v11");
	expect(parsePnpmStoreDir("layoutVersion: 5")).toBeNull();
	expect(parsePnpmStoreDir("storeDir:\n")).toBeNull();
});

test("selectPnpmStoresToRemove keeps stores global installs reference", () => {
	const root = "/Users/me/Library/pnpm/store";
	const entries = ["v10", "v11", "v3", "metadata.json"];
	// A global install built against v11 keeps v11 alive; older stores go.
	expect(selectPnpmStoresToRemove(root, entries, [`${root}/v11`])).toEqual([
		`${root}/v10`,
		`${root}/v3`,
	]);
	// Trailing slashes in either side must not defeat the comparison.
	expect(selectPnpmStoresToRemove(root, entries, [`${root}/v11/`])).toEqual([
		`${root}/v10`,
		`${root}/v3`,
	]);
	// Non-versioned entries are never selected.
	expect(
		selectPnpmStoresToRemove(root, entries, [`${root}/v10`, `${root}/v11`]),
	).toEqual([`${root}/v3`]);
	// Nothing referenced means every versioned store is removable.
	expect(selectPnpmStoresToRemove(root, ["v11"], [])).toEqual([`${root}/v11`]);
});

test("trashRoots follows each platform's trash layout", () => {
	expect(trashRoots("/Users/me", {}, "darwin")).toEqual([
		join("/Users/me", ".Trash"),
	]);
	expect(trashRoots("/home/me", {}, "linux")).toEqual([
		join("/home/me", ".local/share/Trash/files"),
		join("/home/me", ".Trash"),
	]);
	expect(
		trashRoots("/home/me", { XDG_DATA_HOME: "/data/" }, "linux"),
	).toEqual([join("/data", "Trash/files"), join("/home/me", ".Trash")]);
	// The Recycle Bin is not a plain directory, so Windows empties nothing.
	expect(trashRoots("C:\\Users\\me", {}, "win32")).toEqual([]);
});

test("cacheTargets marks dependency download caches with their tool processes", () => {
	const targets = cacheTargets(
		"/home/me",
		{ XDG_CACHE_HOME: "/cache" },
		"linux",
	);
	const marked = targets.filter((target) => target.dependencyCache);
	expect(marked.map((target) => target.label)).toEqual([
		"npm cache",
		"cargo registry",
		"uv cache",
		"deno cache",
		"gradle caches",
		"flutter pub cache",
		"Nix fetch cache",
	]);
	expect(
		marked.find((target) => target.label === "Nix fetch cache")
			?.toolProcesses,
	).toEqual(["nix", "devenv", "nix-*"]);
	expect(
		marked.find((target) => target.label === "Nix fetch cache")
			?.excludeProcesses,
	).toEqual(["nix-daemon", "determinate-nix*"]);
	expect(
		marked.find((target) => target.label === "cargo registry")
			?.toolProcesses,
	).toEqual([
		"cargo",
		"rustc",
		"clippy-driver",
		"rustdoc",
		"mbx",
		"mbx-rustc",
		"cargo-*",
	]);
	expect(
		targets.find((target) => target.label === "dart analysis cache")
			?.dependencyCache,
	).toBeUndefined();
});

test("cacheTargets gates macOS entries and dedupes paths", () => {
	const home = "/Users/me";
	const darwin = cacheTargets(home, {}, "darwin");
	const darwinPaths = darwin.map((target) => target.path);
	expect(darwinPaths).toContain(
		join(home, "Library/Developer/Xcode/DerivedData"),
	);
	expect(darwinPaths).toContain(join(home, "Library/Caches/ms-playwright"));
	expect(darwinPaths).not.toContain(join(home, "npm-cache"));
	// `~/.cache/deno` and `~/Library/Caches/deno` used to be separate entries;
	// the platform cache home now collapses them.
	expect(
		darwinPaths.filter((path) => path === join(home, "Library/Caches/deno")),
	)
		.toHaveLength(1);
	expect(darwin.length).toBe(new Set(darwinPaths).size);

	const linux = cacheTargets(home, { XDG_CACHE_HOME: "/cache" }, "linux");
	const linuxPaths = linux.map((target) => target.path);
	expect(linuxPaths).toContain(join("/cache", "deno"));
	expect(linuxPaths).toContain(join("/cache", "ms-playwright"));
	expect(linuxPaths).not.toContain(
		join(home, "Library/Developer/Xcode/DerivedData"),
	);
	expect(linux.length).toBe(new Set(linuxPaths).size);

	const win32 = cacheTargets(
		"C:\\Users\\me",
		{ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
		"win32",
	);
	const win32Paths = win32.map((target) => target.path);
	expect(win32Paths).toContain(
		join("C:\\Users\\me\\AppData\\Local", "npm-cache"),
	);
	expect(win32Paths).not.toContain(
		join("C:\\Users\\me\\Library/Developer/Xcode/DerivedData"),
	);
	expect(win32.length).toBe(new Set(win32Paths).size);
});

test("mapWithConcurrency bounds parallel work and preserves order", async () => {
	let active = 0;
	let peak = 0;
	const result = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
		active++;
		peak = Math.max(peak, active);
		await Bun.sleep(5);
		active--;
		return n * 2;
	});
	expect(result).toEqual([2, 4, 6, 8, 10]);
	expect(peak).toBe(2);
});

interface CleanCliResult {
	code: number;
	stderr: string;
	stdout: string;
}

/**
 * Run `dot clean` in a temp home with a controlled PATH. The real home is
 * never passed: HOME, XDG dirs, project roots, and pnpm home all point inside
 * the temp directory.
 */
async function runCleanCli(
	args: string[],
	home: string,
	pathDir: string,
): Promise<CleanCliResult> {
	const cliDir = dirname(dirname(fileURLToPath(import.meta.url)));
	const proc = Bun.spawn([
		process.execPath,
		join(cliDir, "cli.ts"),
		"clean",
		...args,
	], {
		cwd: cliDir,
		env: {
			...process.env,
			HOME: home,
			XDG_CACHE_HOME: join(home, "cache"),
			XDG_DATA_HOME: join(home, "data"),
			DOTFILES_PROJECT_ROOTS: join(home, "projects"),
			PNPM_HOME: join(home, "pnpm"),
			PATH: pathDir,
			NO_COLOR: "1",
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, stdout, stderr };
}

test("clean skips a missing rustup and still runs later categories", async () => {
	const home = await mkdtemp(join(tmpdir(), "clean-cli-rustup-"));
	const bin = join(home, "bin");
	const toolchains = join(home, ".rustup/toolchains");
	const oldToolchain = join(toolchains, "1.75.0-x86_64-unknown-linux-gnu");
	const stableToolchain = join(toolchains, "stable-x86_64-unknown-linux-gnu");
	const trashFile = join(home, "data/Trash/files/old.txt");
	try {
		await mkdir(bin, { recursive: true });
		await mkdir(join(oldToolchain, "bin"), { recursive: true });
		await mkdir(join(stableToolchain, "bin"), { recursive: true });
		await writeFile(join(oldToolchain, "bin", "rustc"), "old", "utf8");
		await writeFile(join(stableToolchain, "bin", "rustc"), "stable", "utf8");
		await mkdir(dirname(trashFile), { recursive: true });
		await writeFile(trashFile, "delete me", "utf8");

		const result = await runCleanCli(
			["--apply", "--only", "rustup", "--only", "trash"],
			home,
			bin,
		);

		expect(result.code).toBe(0);
		expect(result.stdout).toContain(
			"rustup not found; skipping old Rust toolchain cleanup",
		);
		expect(result.stdout).toContain("Trash: emptied");
		expect(await pathExists(oldToolchain)).toBe(true);
		expect(await pathExists(trashFile)).toBe(false);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("a failing category is reported, later categories run, and exit status is non-zero", async () => {
	const home = await mkdtemp(join(tmpdir(), "clean-cli-failure-"));
	const bin = join(home, "bin");
	const rustup = join(bin, "rustup");
	const oldToolchain = join(
		home,
		".rustup/toolchains/1.75.0-x86_64-unknown-linux-gnu",
	);
	const trashFile = join(home, "data/Trash/files/old.txt");
	try {
		await mkdir(bin, { recursive: true });
		// `commandExists("rustup")` succeeds, then the executable vanishes so the
		// uninstall call throws ENOENT — an unexpected error mid-category.
		await writeFile(
			rustup,
			[
				"#!/bin/sh",
				`if [ "$1" = "--version" ]; then`,
				`  /bin/rm -f "$0"`,
				`  echo "rustup 1.27.0"`,
				`  exit 0`,
				`fi`,
				`exit 0`,
				"",
			].join("\n"),
			"utf8",
		);
		await chmod(rustup, 0o755);
		await mkdir(join(oldToolchain, "bin"), { recursive: true });
		await writeFile(join(oldToolchain, "bin", "rustc"), "old", "utf8");
		await mkdir(dirname(trashFile), { recursive: true });
		await writeFile(trashFile, "delete me", "utf8");

		const result = await runCleanCli(
			["--apply", "--only", "rustup", "--only", "trash"],
			home,
			bin,
		);

		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain("rustup category failed");
		expect(result.stdout).toContain("Trash: emptied");
		expect(await pathExists(oldToolchain)).toBe(true);
		expect(await pathExists(trashFile)).toBe(false);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("a tool failure in one category makes exit status non-zero", async () => {
	const home = await mkdtemp(join(tmpdir(), "clean-cli-tool-failure-"));
	const bin = join(home, "bin");
	const rustup = join(bin, "rustup");
	const oldToolchain = join(
		home,
		".rustup/toolchains/1.75.0-x86_64-unknown-linux-gnu",
	);
	const trashFile = join(home, "data/Trash/files/old.txt");
	try {
		await mkdir(bin, { recursive: true });
		await writeFile(
			rustup,
			[
				"#!/bin/sh",
				`if [ "$1" = "--version" ]; then`,
				`  echo "rustup 1.27.0"`,
				`  exit 0`,
				`fi`,
				`exit 1`,
				"",
			].join("\n"),
			"utf8",
		);
		await chmod(rustup, 0o755);
		await mkdir(join(oldToolchain, "bin"), { recursive: true });
		await writeFile(join(oldToolchain, "bin", "rustc"), "old", "utf8");
		await mkdir(dirname(trashFile), { recursive: true });
		await writeFile(trashFile, "delete me", "utf8");

		const result = await runCleanCli(
			["--apply", "--only", "rustup", "--only", "trash"],
			home,
			bin,
		);

		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain("Failed to remove");
		expect(result.stdout).toContain("Trash: emptied");
		expect(await pathExists(oldToolchain)).toBe(true);
		expect(await pathExists(trashFile)).toBe(false);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("pnpmGlobalInstallRoots covers the managed and platform layouts", () => {
	expect(pnpmGlobalInstallRoots("/Users/me", {}, "darwin")).toEqual([
		join("/Users/me", ".local/share/pnpm-global"),
		join("/Users/me", "Library/pnpm"),
	]);
	expect(
		pnpmGlobalInstallRoots("/Users/me", {
			XDG_DATA_HOME: "/Users/me/.data/",
			PNPM_HOME: "/Users/me/.pnpm/",
		}, "darwin"),
	).toEqual([
		join("/Users/me/.data", "pnpm-global"),
		"/Users/me/.pnpm",
	]);
	expect(pnpmGlobalInstallRoots("/home/me", {}, "linux")).toEqual([
		join("/home/me", ".local/share/pnpm-global"),
		join("/home/me", ".local/share/pnpm"),
	]);
	expect(
		pnpmGlobalInstallRoots(
			"/home/me",
			{ PNPM_HOME: "/home/me/.pnpm" },
			"linux",
		),
	).toEqual([
		join("/home/me", ".local/share/pnpm-global"),
		"/home/me/.pnpm",
	]);
	expect(
		pnpmGlobalInstallRoots("/home/me", {
			LOCALAPPDATA: "/home/me/AppData/Local",
		}, "win32"),
	).toEqual([
		join("/home/me", ".local/share/pnpm-global"),
		join("/home/me/AppData/Local", "pnpm"),
	]);
});

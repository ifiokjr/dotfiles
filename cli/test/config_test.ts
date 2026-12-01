import { expect, test } from "bun:test";
import {
	chmod,
	mkdir,
	mkdtemp,
	realpath,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	commandExists,
	detectArch,
	detectPlatform,
	discoverGroups,
	findExecutable,
	formatCommand,
	loadGroupMetadata,
	machineConfigPath,
	nixSystem,
	refreshShellIntegrations,
	resolveDeployedDotfilesDir,
	resolveDotfilesDir,
	resolveMachineConfigPath,
	resolveNixConfigDir,
	runCommand,
	shellCommand,
	shellQuote,
} from "../lib/config.ts";
import { exists } from "../lib/fs.ts";

test("platform helpers return supported labels", () => {
	const platform = detectPlatform();
	const system = nixSystem();

	expect(["macos", "linux", "windows", "bsd"].includes(platform)).toBe(true);
	expect(system.startsWith(`${detectArch()}-`)).toBe(true);
});

test("resolveDotfilesDir honors DOTFILES_DIR", async () => {
	const previous = process.env.DOTFILES_DIR;
	const tempDir = await mkdtemp(join(tmpdir(), "dot-env-"));

	try {
		process.env.DOTFILES_DIR = tempDir;
		expect(await resolveDotfilesDir()).toBe(tempDir);
	} finally {
		if (previous === undefined) {
			delete process.env.DOTFILES_DIR;
		} else {
			process.env.DOTFILES_DIR = previous;
		}

		await rm(tempDir, { recursive: true, force: true });
	}
});

test("resolveDotfilesDir walks up from cwd as last resort", async () => {
	const previousEnv = process.env.DOTFILES_DIR;
	const previousHome = process.env.HOME;
	const previousCwd = process.cwd();
	const tempDir = await mkdtemp(join(tmpdir(), "dot-walk-"));
	const isolatedHome = await mkdtemp(join(tmpdir(), "dot-walk-home-"));
	const nestedDir = join(tempDir, "a/b/c");

	try {
		// Isolate HOME so no deployed checkout (~/.config/nix) or default
		// clone location intercepts before the cwd walk-up runs.
		delete process.env.DOTFILES_DIR;
		process.env.HOME = isolatedHome;
		await mkdir(join(tempDir, "Configs"));
		await writeFile(join(tempDir, "setup"), "#!/usr/bin/env bash\n", "utf8");
		await mkdir(nestedDir, { recursive: true });
		process.chdir(nestedDir);

		expect(await realpath(await resolveDotfilesDir())).toBe(
			await realpath(tempDir),
		);
	} finally {
		process.chdir(previousCwd);

		if (previousEnv === undefined) {
			delete process.env.DOTFILES_DIR;
		} else {
			process.env.DOTFILES_DIR = previousEnv;
		}
		if (previousHome !== undefined) {
			process.env.HOME = previousHome;
		}

		await rm(tempDir, { recursive: true, force: true });
		await rm(isolatedHome, { recursive: true, force: true });
	}
});

test("resolveDotfilesDir prefers the deployed checkout over a cwd lookalike", async () => {
	// Security regression test: commands execute scripts from the resolved
	// repo, so a directory containing Configs/ + setup under cwd must never
	// win over the checkout the machine actually builds from (~/.config/nix
	// symlinks) — otherwise an untrusted clone would have its scripts run by
	// `dot setup` / `dot nix` on any deployed machine.
	const previousEnv = process.env.DOTFILES_DIR;
	const previousHome = process.env.HOME;
	const previousCwd = process.cwd();

	const fakeHome = await mkdtemp(join(tmpdir(), "dot-deployed-home-"));
	const deployedRepo = await mkdtemp(join(tmpdir(), "dot-deployed-repo-"));
	const untrustedRepo = await mkdtemp(join(tmpdir(), "dot-untrusted-"));

	try {
		delete process.env.DOTFILES_DIR;
		process.env.HOME = fakeHome;

		// Deployed checkout: real repo with markers, reachable via a
		// flake.nix symlink inside ~/.config/nix (tuckr's per-file layout).
		await mkdir(join(deployedRepo, "Configs"), { recursive: true });
		await writeFile(
			join(deployedRepo, "setup"),
			"#!/usr/bin/env bash\n",
			"utf8",
		);
		const deployedNix = join(deployedRepo, "Configs/nix/.config/nix");
		await mkdir(deployedNix, { recursive: true });
		await mkdir(join(fakeHome, ".config/nix"), { recursive: true });
		await symlink(
			join(deployedNix, "flake.nix"),
			join(fakeHome, ".config/nix/flake.nix"),
		);
		await writeFile(join(deployedNix, "flake.nix"), "{ }\n", "utf8");

		// Untrusted lookalike: cwd inside a different repo-shaped tree.
		await mkdir(join(untrustedRepo, "Configs"));
		await writeFile(
			join(untrustedRepo, "setup"),
			"#!/usr/bin/env bash\n",
			"utf8",
		);
		const nested = join(untrustedRepo, "a/b/c");
		await mkdir(nested, { recursive: true });
		process.chdir(nested);

		expect(await realpath(await resolveDotfilesDir())).toBe(
			await realpath(deployedRepo),
		);
	} finally {
		process.chdir(previousCwd);
		if (previousEnv === undefined) {
			delete process.env.DOTFILES_DIR;
		} else {
			process.env.DOTFILES_DIR = previousEnv;
		}
		if (previousHome !== undefined) {
			process.env.HOME = previousHome;
		}
		await rm(fakeHome, { recursive: true, force: true });
		await rm(deployedRepo, { recursive: true, force: true });
		await rm(untrustedRepo, { recursive: true, force: true });
	}
});

test("discoverGroups finds repository config groups", async () => {
	const dotfilesDir = await resolveDotfilesDir();
	const groups = await discoverGroups(dotfilesDir);

	expect(groups.length > 0).toBe(true);
	expect(groups.includes("nix")).toBe(true);
	expect(groups).toEqual(groups.toSorted());
});

test("discoverGroups returns empty when Configs is missing", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dot-groups-"));

	try {
		expect(await discoverGroups(tempDir)).toEqual([]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("loadGroupMetadata parses metadata and applies defaults", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dot-meta-"));

	try {
		await mkdir(join(tempDir, "Configs"));
		await writeFile(
			join(tempDir, "Configs/example.group.toml"),
			`description = "Example group"
presets = ["core", "dev"]
depends_on = shell editor
phase = "late"
platforms = ["macos", "linux"]
ignored line
`,
			"utf8",
		);

		expect(await loadGroupMetadata(tempDir, "example")).toEqual({
			description: "Example group",
			dependsOn: ["shell", "editor"],
			phase: "late",
			platforms: ["macos", "linux"],
			presets: ["core", "dev"],
		});

		expect(await loadGroupMetadata(tempDir, "missing")).toEqual({
			description: "missing",
			dependsOn: [],
			phase: "normal",
			platforms: [],
			presets: [],
		});
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("nix config and machine paths resolve", async () => {
	const previousHome = process.env.HOME;
	const homeDir = await mkdtemp(join(tmpdir(), "dot-nix-home-"));
	const dotfilesDir = await mkdtemp(join(tmpdir(), "dot-nix-repo-"));
	const targetDir = await mkdtemp(join(tmpdir(), "dot-nix-target-"));

	try {
		process.env.HOME = homeDir;
		let nixConfigDir = await resolveNixConfigDir(dotfilesDir);

		expect(nixConfigDir).toBe(join(dotfilesDir, "Configs/nix/.config/nix"));
		expect(machineConfigPath(nixConfigDir)).toBe(
			join(nixConfigDir, "machine.nix"),
		);

		await mkdir(join(homeDir, ".config"));
		await symlink(targetDir, join(homeDir, ".config/nix"));
		nixConfigDir = await resolveNixConfigDir(dotfilesDir);

		expect(nixConfigDir).toBe(await realpath(targetDir));
	} finally {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}

		await rm(homeDir, { recursive: true, force: true });
		await rm(dotfilesDir, { recursive: true, force: true });
		await rm(targetDir, { recursive: true, force: true });
	}
});

test("command helpers handle success and failure", async () => {
	expect(await commandExists(process.execPath)).toBe(true);
	expect(await commandExists("definitely-not-a-dotfiles-command")).toBe(false);
	expect(Boolean(await findExecutable("bun"))).toBe(true);
	expect(await findExecutable("definitely-not-a-dotfiles-command")).toBeNull();

	const result = await runCommand([
		process.execPath,
		"-e",
		"console.log(process.env.DOTFILES_TEST_VALUE)",
	], {
		env: { DOTFILES_TEST_VALUE: "hello" },
		stdout: "piped",
	});

	expect(result).toEqual({ code: 0, stdout: "hello\n", success: true });
	expect(formatCommand(["dot", "groups", "info", "two words"])).toBe(
		'dot groups info "two words"',
	);
});

test("resolveMachineConfigPath follows the flake lookup order", async () => {
	const previousHome = process.env.HOME;
	const homeDir = await mkdtemp(join(tmpdir(), "dot-machine-home-"));
	const dotfilesDir = await mkdtemp(join(tmpdir(), "dot-machine-repo-"));
	const nixConfigDir = join(dotfilesDir, "Configs/nix/.config/nix");

	try {
		process.env.HOME = homeDir;

		// With no machine.nix anywhere, the canonical ~/.config/nix location is
		// returned as the generation target.
		expect(await resolveMachineConfigPath(nixConfigDir)).toBe(
			join(homeDir, ".config/nix/machine.nix"),
		);

		// A repo-side copy wins, matching the flake's NIX_USER_CONFIG_DIR lookup.
		await mkdir(nixConfigDir, { recursive: true });
		const repoMachinePath = join(nixConfigDir, "machine.nix");
		await writeFile(repoMachinePath, "{}", "utf8");
		expect(await resolveMachineConfigPath(nixConfigDir)).toBe(repoMachinePath);

		// Without the repo copy, the canonical ~/.config/nix file is used.
		await unlink(repoMachinePath);
		const linkMachinePath = join(homeDir, ".config/nix/machine.nix");
		await mkdir(join(homeDir, ".config/nix"), { recursive: true });
		await writeFile(linkMachinePath, "{}", "utf8");
		expect(await resolveMachineConfigPath(nixConfigDir)).toBe(linkMachinePath);
	} finally {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}

		await rm(homeDir, { recursive: true, force: true });
		await rm(dotfilesDir, { recursive: true, force: true });
	}
});

test("resolveDeployedDotfilesDir derives the root from nix symlinks", async () => {
	const previousHome = process.env.HOME;
	const homeDir = await mkdtemp(join(tmpdir(), "dot-deployed-home-"));
	const fakeRepo = await mkdtemp(join(tmpdir(), "dot-deployed-repo-"));
	const nixDir = join(fakeRepo, "Configs/nix/.config/nix");

	try {
		process.env.HOME = homeDir;

		// No ~/.config/nix at all.
		expect(await resolveDeployedDotfilesDir()).toBeNull();

		// A real ~/.config/nix without a flake.nix symlink is also ignored.
		await mkdir(join(homeDir, ".config/nix"), { recursive: true });
		expect(await resolveDeployedDotfilesDir()).toBeNull();

		await mkdir(nixDir, { recursive: true });
		await writeFile(join(nixDir, "flake.nix"), "{}", "utf8");
		await writeFile(join(fakeRepo, "setup"), "#!/usr/bin/env bash\n", "utf8");

		// Dir-level symlink: ~/.config/nix -> the repo's nix config dir.
		await rm(join(homeDir, ".config/nix"), { recursive: true, force: true });
		await symlink(nixDir, join(homeDir, ".config/nix"));
		expect(await resolveDeployedDotfilesDir()).toBe(await realpath(fakeRepo));

		// File-level symlink farm: real ~/.config/nix with flake.nix linked in.
		await unlink(join(homeDir, ".config/nix"));
		await mkdir(join(homeDir, ".config/nix"));
		await symlink(
			join(nixDir, "flake.nix"),
			join(homeDir, ".config/nix/flake.nix"),
		);
		expect(await resolveDeployedDotfilesDir()).toBe(await realpath(fakeRepo));

		// Symlinks that don't point inside a dotfiles checkout are ignored.
		const unrelatedDir = await mkdtemp(join(tmpdir(), "dot-unrelated-"));
		await rm(join(homeDir, ".config/nix"), { recursive: true, force: true });
		await symlink(unrelatedDir, join(homeDir, ".config/nix"));
		expect(await resolveDeployedDotfilesDir()).toBeNull();
		await rm(unrelatedDir, { recursive: true, force: true });
	} finally {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}

		await rm(homeDir, { recursive: true, force: true });
		await rm(fakeRepo, { recursive: true, force: true });
	}
});

test("refreshShellIntegrations tolerates missing and failing scripts", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dot-refresh-"));
	const marker = join(tempDir, "marker.txt");

	try {
		// Missing script: skipped without error.
		expect(await refreshShellIntegrations(tempDir)).toBe(false);

		// Successful script: runs and reports success.
		const binDir = join(tempDir, "Configs/scripts/.local/bin");
		await mkdir(binDir, { recursive: true });
		const script = join(binDir, "refresh-nu-vendor-autoloads");
		await writeFile(
			script,
			`#!/usr/bin/env bash\ntouch "${marker}"\n`,
			"utf8",
		);
		await chmod(script, 0o755);
		expect(await refreshShellIntegrations(tempDir)).toBe(true);
		expect(await exists(marker)).toBe(true);

		// Failing script: reported as skipped, but never fatal.
		await writeFile(script, "#!/usr/bin/env bash\nexit 3\n", "utf8");
		expect(await refreshShellIntegrations(tempDir)).toBe(false);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("shellQuote leaves shell-safe values bare", () => {
	expect(shellQuote("aarch64-darwin")).toBe("aarch64-darwin");
	expect(shellQuote("/usr/local/bin/dotfiles")).toBe("/usr/local/bin/dotfiles");
});

test("shellQuote quotes values with spaces and escapes quotes", () => {
	expect(shellQuote("my log.log")).toBe("'my log.log'");
	expect(shellQuote("it's")).toBe(`'it'\\''s'`);
});

test("shellCommand joins arguments into one shell string", () => {
	expect(shellCommand(["echo", "a b"])).toBe(`echo 'a b'`);
});

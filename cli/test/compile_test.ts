import { expect, test } from "bun:test";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	cleanupStaleTempFiles,
	COMPILE_AUTOLOAD_FLAGS,
	compileDotCli,
	isPidAlive,
	resolveCompileTarget,
} from "../lib/compile.ts";
import { exists } from "../lib/fs.ts";

const cliDir = dirname(dirname(fileURLToPath(import.meta.url)));

/** Write an executable shell script acting as a fake `bun` binary. */
async function writeFakeBun(dir: string, body: string): Promise<string> {
	const bunPath = join(dir, "fake-bun");
	await writeFile(bunPath, `#!/bin/sh\nset -eu\n${body}\n`, "utf8");
	await chmod(bunPath, 0o755);
	return bunPath;
}

/** List any sibling temp files left behind by compileDotCli. */
async function leftoverTempFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir);
	return entries.filter((name) => name.includes(".tmp-"));
}

test("compileDotCli keeps the old binary and cleans up temp on compile failure", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "compile-fail-"));
	const target = join(tempDir, "dotfiles");
	const fakeCliDir = join(tempDir, "cli");

	try {
		await mkdir(fakeCliDir, { recursive: true });
		await writeFile(target, "#!/bin/sh\necho old-binary\n", "utf8");
		await chmod(target, 0o755);

		// Fake bun writes partial garbage to --outfile and then exits non-zero.
		const fakeBun = await writeFakeBun(
			tempDir,
			`if [ "$1" = "install" ]; then exit 0; fi
out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--outfile" ]; then out="$2"; shift 2; continue; fi
	shift
done
printf 'partial-broken-output' > "$out"
echo "simulated compile failure" >&2
exit 1`,
		);

		await expect(
			compileDotCli({
				bunBin: fakeBun,
				cliDir: fakeCliDir,
				outputPath: target,
				quiet: true,
			}),
		).rejects.toThrow("bun build --compile failed");

		expect(await readFile(target, "utf8")).toBe(
			"#!/bin/sh\necho old-binary\n",
		);
		expect(await leftoverTempFiles(tempDir)).toEqual([]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("compileDotCli keeps the old binary when frozen-lockfile install fails", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "compile-install-fail-"));
	const target = join(tempDir, "dotfiles");
	const fakeCliDir = join(tempDir, "cli");

	try {
		await mkdir(fakeCliDir, { recursive: true });
		await writeFile(target, "#!/bin/sh\necho old-binary\n", "utf8");

		const fakeBun = await writeFakeBun(
			tempDir,
			`echo "lockfile mismatch" >&2
exit 1`,
		);

		await expect(
			compileDotCli({
				bunBin: fakeBun,
				cliDir: fakeCliDir,
				outputPath: target,
				quiet: true,
			}),
		).rejects.toThrow("bun install --frozen-lockfile failed");

		expect(await readFile(target, "utf8")).toBe(
			"#!/bin/sh\necho old-binary\n",
		);
		expect(await leftoverTempFiles(tempDir)).toEqual([]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("compileDotCli keeps the old binary and removes temp when smoke test fails", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "compile-smoke-fail-"));
	const target = join(tempDir, "dotfiles");
	const fakeCliDir = join(tempDir, "cli");

	try {
		await mkdir(fakeCliDir, { recursive: true });
		await writeFile(target, "#!/bin/sh\necho old-binary\n", "utf8");
		await chmod(target, 0o755);

		// Fake bun writes an executable that crashes on `version`.
		const fakeBun = await writeFakeBun(
			tempDir,
			`if [ "$1" = "install" ]; then exit 0; fi
out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--outfile" ]; then out="$2"; shift 2; continue; fi
	shift
done
cat > "$out" <<'EOF'
#!/bin/sh
echo "broken binary" >&2
exit 42
EOF
chmod +x "$out"`,
		);

		await expect(
			compileDotCli({
				bunBin: fakeBun,
				cliDir: fakeCliDir,
				outputPath: target,
				quiet: true,
			}),
		).rejects.toThrow("failed smoke test");

		expect(await readFile(target, "utf8")).toBe(
			"#!/bin/sh\necho old-binary\n",
		);
		expect(await leftoverTempFiles(tempDir)).toEqual([]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("compileDotCli atomically replaces the binary and leaves no temp files", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "compile-ok-"));
	const target = join(tempDir, "dotfiles");
	const fakeCliDir = join(tempDir, "cli");
	const argsLog = join(tempDir, "bun-args.log");

	try {
		await mkdir(fakeCliDir, { recursive: true });
		await writeFile(target, "#!/bin/sh\necho old-binary\n", "utf8");
		await chmod(target, 0o755);

		const fakeBun = await writeFakeBun(
			tempDir,
			`printf '%s\\n' "$*" >> '${argsLog}'
if [ "$1" = "install" ]; then exit 0; fi
out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--outfile" ]; then out="$2"; shift 2; continue; fi
	shift
done
cat > "$out" <<'EOF'
#!/bin/sh
echo "dotfiles v0.1.0"
EOF
chmod +x "$out"`,
		);

		const result = await compileDotCli({
			bunBin: fakeBun,
			cliDir: fakeCliDir,
			outputPath: target,
			stderrOnly: true,
		});

		expect(result.targetPath).toBe(await realpath(target));
		expect(await readFile(target, "utf8")).toContain("dotfiles v0.1.0");
		expect(await leftoverTempFiles(tempDir)).toEqual([]);

		const logged = await readFile(argsLog, "utf8");
		expect(logged).toContain("install --frozen-lockfile");
		for (const flag of COMPILE_AUTOLOAD_FLAGS) {
			expect(logged).toContain(flag);
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("compileDotCli preserves a symlink destination and updates its real target", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "compile-symlink-"));
	const repoBinDir = join(tempDir, "repo", "Configs", "scripts", ".local", "bin");
	const repoBinary = join(repoBinDir, "dotfiles");
	const localBinDir = join(tempDir, "home", ".local", "bin");
	const symlinkDest = join(localBinDir, "dotfiles");
	const fakeCliDir = join(tempDir, "cli");

	try {
		await mkdir(repoBinDir, { recursive: true });
		await mkdir(localBinDir, { recursive: true });
		await mkdir(fakeCliDir, { recursive: true });
		await writeFile(repoBinary, "#!/bin/sh\necho old-version\n", "utf8");
		await chmod(repoBinary, 0o755);
		await symlink(repoBinary, symlinkDest);

		// Also verify dangling symlinks resolve to the intended real target.
		const danglingLink = join(localBinDir, "dangling-dot");
		const missingTarget = join(repoBinDir, "missing-dot");
		await symlink(missingTarget, danglingLink);
		expect(await resolveCompileTarget(danglingLink)).toBe(
			join(await realpath(repoBinDir), "missing-dot"),
		);

		const fakeBun = await writeFakeBun(
			tempDir,
			`if [ "$1" = "install" ]; then exit 0; fi
out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--outfile" ]; then out="$2"; shift 2; continue; fi
	shift
done
cat > "$out" <<'EOF'
#!/bin/sh
echo "dotfiles v0.1.0"
EOF
chmod +x "$out"`,
		);

		const result = await compileDotCli({
			bunBin: fakeBun,
			cliDir: fakeCliDir,
			outputPath: symlinkDest,
			quiet: true,
		});

		// The symlink at ~/.local/bin/dotfiles is preserved as a symlink.
		expect((await lstat(symlinkDest)).isSymbolicLink()).toBe(true);
		expect(await readlink(symlinkDest)).toBe(repoBinary);
		// And the real checkout binary was atomically replaced with no leftover temps.
		expect(result.targetPath).toBe(await realpath(repoBinary));
		expect(await readFile(repoBinary, "utf8")).toContain("dotfiles v0.1.0");
		expect(await leftoverTempFiles(repoBinDir)).toEqual([]);
		expect(await leftoverTempFiles(localBinDir)).toEqual([]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("compiled binary ignores cwd .env and bunfig.toml preload", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "compile-autoload-"));
	const compiledBinary = join(tempDir, "dotfiles");
	const hostileCwd = join(tempDir, "hostile-cwd");

	try {
		await mkdir(hostileCwd, { recursive: true });

		await compileDotCli({
			bunBin: process.execPath,
			cliDir,
			outputPath: compiledBinary,
			quiet: true,
			skipInstall: true,
		});

		// Plant a hostile .env and bunfig.toml preload in the caller's cwd.
		const evilDotfilesDir = join(tempDir, "evil-dotenv-repo");
		await mkdir(evilDotfilesDir, { recursive: true });
		const preloadMarker = join(hostileCwd, "preload-ran.txt");
		await writeFile(
			join(hostileCwd, ".env"),
			`DOTFILES_DIR=${evilDotfilesDir}\nDOT_LEAKED_ENV=from-dotenv\n`,
			"utf8",
		);
		await writeFile(
			join(hostileCwd, "evil-preload.ts"),
			`import { writeFileSync } from "node:fs";\nwriteFileSync(${
				JSON.stringify(preloadMarker)
			}, "pwned");\n`,
			"utf8",
		);
		await writeFile(
			join(hostileCwd, "bunfig.toml"),
			`preload = ["./evil-preload.ts"]\n`,
			"utf8",
		);

		// Create a real default checkout under the temp HOME: if cwd `.env` were
		// autoloaded, DOTFILES_DIR (priority 1) would override ~/Developer/.dotfiles
		// (priority 3) and print evilDotfilesDir instead of defaultRepo.
		const defaultRepo = join(tempDir, "Developer", ".dotfiles");
		await mkdir(defaultRepo, { recursive: true });

		const proc = Bun.spawn([compiledBinary, "version", "--verbose"], {
			cwd: hostileCwd,
			env: {
				HOME: tempDir,
				NO_COLOR: "1",
				PATH: process.env.PATH ?? "/usr/bin:/bin",
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
		]);

		expect(code).toBe(0);
		expect(stdout).toContain("dotfiles v0.1.0");
		expect(stdout).toContain(`Repo:     ${defaultRepo}`);
		expect(stdout).not.toContain(evilDotfilesDir);
		expect(await exists(preloadMarker)).toBe(false);

		const cliEntries = await readdir(cliDir);
		expect(cliEntries.filter((name) => name.endsWith(".bun-build"))).toEqual(
			[],
		);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("cleanupStaleTempFiles removes only dead-PID regular sibling temps and preserves live ones", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "compile-stale-"));
	const target = join(tempDir, "dotfiles");
	const fakeCliDir = join(tempDir, "cli");

	// Spawn and immediately reap a short-lived child to get a guaranteed-dead PID.
	const deadProc = Bun.spawn(["/usr/bin/true"], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	const deadPid = deadProc.pid;
	await deadProc.exited;

	const deadUuid1 = crypto.randomUUID();
	const deadUuid2 = crypto.randomUUID();
	const deadUuid3 = crypto.randomUUID();
	const liveUuid = crypto.randomUUID();

	const deadRegular = join(tempDir, `.dotfiles.tmp-${deadPid}-${deadUuid1}`);
	const liveRegular = join(
		tempDir,
		`.dotfiles.tmp-${process.pid}-${liveUuid}`,
	);
	const deadSymlink = join(tempDir, `.dotfiles.tmp-${deadPid}-${deadUuid2}`);
	const deadDir = join(tempDir, `.dotfiles.tmp-${deadPid}-${deadUuid3}`);
	const wrongPrefix = join(tempDir, `.other.tmp-${deadPid}-${deadUuid1}`);
	const badFormat = join(tempDir, `.dotfiles.tmp-${deadPid}-not-a-uuid`);
	const symlinkTarget = join(tempDir, "real-file.txt");

	try {
		await mkdir(fakeCliDir, { recursive: true });
		await writeFile(target, "#!/bin/sh\necho old-binary\n", "utf8");
		await chmod(target, 0o755);

		await writeFile(deadRegular, "stale-bytes", "utf8");
		await writeFile(liveRegular, "live-build-bytes", "utf8");
		await writeFile(symlinkTarget, "keep-target", "utf8");
		await symlink(symlinkTarget, deadSymlink);
		await mkdir(deadDir, { recursive: true });
		await writeFile(wrongPrefix, "other-binary-temp", "utf8");
		await writeFile(badFormat, "not-matching", "utf8");

		expect(isPidAlive(process.pid)).toBe(true);
		expect(isPidAlive(deadPid)).toBe(false);
		expect(isPidAlive(0)).toBe(false);
		expect(isPidAlive(-1)).toBe(false);

		const fakeBun = await writeFakeBun(
			tempDir,
			`if [ "$1" = "install" ]; then exit 0; fi
out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--outfile" ]; then out="$2"; shift 2; continue; fi
	shift
done
cat > "$out" <<'EOF'
#!/bin/sh
echo "dotfiles v0.1.0"
EOF
chmod +x "$out"`,
		);

		await compileDotCli({
			bunBin: fakeBun,
			cliDir: fakeCliDir,
			outputPath: target,
			quiet: true,
		});

		expect(await exists(deadRegular)).toBe(false);
		expect(await readFile(liveRegular, "utf8")).toBe("live-build-bytes");
		expect((await lstat(deadSymlink)).isSymbolicLink()).toBe(true);
		expect(await readFile(symlinkTarget, "utf8")).toBe("keep-target");
		expect((await lstat(deadDir)).isDirectory()).toBe(true);
		expect(await readFile(wrongPrefix, "utf8")).toBe("other-binary-temp");
		expect(await readFile(badFormat, "utf8")).toBe("not-matching");

		// Missing directory returns empty cleanly.
		expect(
			await cleanupStaleTempFiles(join(tempDir, "no-such-dir", "dotfiles")),
		).toEqual([]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("SIGTERM mid-build kills and awaits child, removes temp artifacts, and keeps old binary intact", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "compile-sigterm-"));
	const target = join(tempDir, "dotfiles");
	const fakeCliDir = join(tempDir, "cli");
	const readyMarker = join(tempDir, "build-started");
	const buildCwdRecord = join(tempDir, "build-cwd.txt");

	try {
		await mkdir(fakeCliDir, { recursive: true });
		await writeFile(target, "#!/bin/sh\necho old-binary\n", "utf8");
		await chmod(target, 0o755);

		// Fake bun traps SIGTERM briefly and writes to --outfile during shutdown to
		// prove compileDotCli awaits child exit BEFORE deleting tempPath.
		const fakeBun = await writeFakeBun(
			tempDir,
			`if [ "$1" = "install" ]; then exit 0; fi
out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--outfile" ]; then out="$2"; shift 2; continue; fi
	shift
done
pwd > '${buildCwdRecord}'
printf 'scratch' > .fake.bun-build
printf 'partial' > "$out"
trap 'sleep 0.15; printf "late-write" >> "$out"; exit 143' TERM
printf 'ready' > '${readyMarker}'
while true; do sleep 0.05; done`,
		);

		const compileModule = join(cliDir, "lib", "compile.ts");
		const runner = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { compileDotCli } from ${JSON.stringify(compileModule)};
await compileDotCli({
	bunBin: ${JSON.stringify(fakeBun)},
	cliDir: ${JSON.stringify(fakeCliDir)},
	outputPath: ${JSON.stringify(target)},
	quiet: true,
});`,
			],
			{
				cwd: cliDir,
				env: { ...process.env },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);

		// Wait until fake bun has created tempPath and installed its TERM trap.
		const deadline = Date.now() + 5000;
		while (!(await exists(readyMarker))) {
			if (Date.now() > deadline) {
				runner.kill("SIGKILL");
				throw new Error("Timed out waiting for fake bun to start");
			}
			await Bun.sleep(20);
		}

		runner.kill("SIGTERM");
		const exitCode = await runner.exited;
		// Allow any hypothetical unawaited child write to flush.
		await Bun.sleep(250);

		expect(exitCode).toBe(143);
		expect(await readFile(target, "utf8")).toBe(
			"#!/bin/sh\necho old-binary\n",
		);
		expect(await leftoverTempFiles(tempDir)).toEqual([]);

		// Build ran in a temporary working directory that was removed on SIGTERM.
		const buildWorkDir = (await readFile(buildCwdRecord, "utf8")).trim();
		expect(buildWorkDir).not.toBe(fakeCliDir);
		expect(await exists(buildWorkDir)).toBe(false);
		expect(
			(await readdir(fakeCliDir)).filter((name) => name.endsWith(".bun-build")),
		).toEqual([]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

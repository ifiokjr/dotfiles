import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import {
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMPILE_AUTOLOAD_FLAGS } from "../lib/compile.ts";

const cliDir = dirname(dirname(fileURLToPath(import.meta.url)));
const bridgePath = join(cliDir, "main.ts");
// Never resolve against the real user: /etc/profiles/per-user/<real user> may
// hold a Nix Bun that would shadow the fake one inside the temporary HOME.
const TEST_USER = `dotfiles-bridge-test-${process.pid}`;

async function compileBridgeBinary(outputPath: string): Promise<void> {
	const workDir = await mkdtemp(join(tmpdir(), "bridge-build-"));
	try {
		const proc = Bun.spawn(
			[
				process.execPath,
				"build",
				"--compile",
				...COMPILE_AUTOLOAD_FLAGS,
				"--outfile",
				outputPath,
				bridgePath,
			],
			{
				cwd: workDir,
				env: { ...process.env },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		if (code !== 0) {
			throw new Error(
				`Failed to compile migration bridge (exit ${code}): ${stderr || stdout}`,
			);
		}
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
}

interface BridgeRepo {
	bridgeBin: string;
	cliDir: string;
	home: string;
	argsLog: string;
}

async function setupTempBridgeRepo(
	root: string,
	compiledBridgePath: string,
): Promise<BridgeRepo> {
	const repoDir = join(root, "repo");
	const binDir = join(repoDir, "Configs", "scripts", ".local", "bin");
	const fakeCliDir = join(repoDir, "cli");
	const home = join(root, "home");
	const bridgeBin = join(binDir, "dotfiles");
	const argsLog = join(root, "compile-args.log");

	await mkdir(binDir, { recursive: true });
	await mkdir(join(fakeCliDir, "scripts"), { recursive: true });
	await mkdir(home, { recursive: true });

	await writeFile(join(fakeCliDir, "cli.ts"), "// stub\n", "utf8");
	await writeFile(join(fakeCliDir, "scripts", "compile.ts"), "// stub\n", "utf8");
	await copyFile(compiledBridgePath, bridgeBin);
	await chmod(bridgeBin, 0o755);

	return { bridgeBin, cliDir: fakeCliDir, home, argsLog };
}

/**
 * Install a fake Bun inside the temporary HOME. It answers `--version` with
 * `version`, logs compile invocations to `argsLog`, then runs `body`.
 */
async function writeBridgeBun(
	home: string,
	relativeDir: string,
	version: string,
	argsLog: string,
	body = "",
): Promise<string> {
	const bunPath = join(home, relativeDir, "bun");
	await mkdir(dirname(bunPath), { recursive: true });
	await writeFile(
		bunPath,
		`#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
	printf '%s\\n' '${version}'
	exit 0
fi
printf '%s\\n' "$*" > '${argsLog}'
${body}
`,
		"utf8",
	);
	await chmod(bunPath, 0o755);
	return bunPath;
}

function bridgeEnv(home: string): Record<string, string> {
	return {
		HOME: home,
		USER: TEST_USER,
		PATH: "/usr/bin:/bin",
	};
}

const REPLACE_BRIDGE_BODY = `out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--output" ]; then out="$2"; shift 2; continue; fi
	shift
done
tmp="$out.new.$$"
cat > "$tmp" <<'EOF'
#!/bin/sh
printf 'migrated-args:%s\\n' "$*"
printf 'loop-guard:%s\\n' "\${DOT_CLI_MIGRATION_IN_PROGRESS:-}"
exit "\${FAKE_NEW_EXIT:-0}"
EOF
chmod +x "$tmp"
mv "$tmp" "$out"`;

test("migration bridge aborts immediately when loop guard is set", async () => {
	const proc = Bun.spawn([process.execPath, bridgePath, "version"], {
		cwd: cliDir,
		env: { ...process.env, DOT_CLI_MIGRATION_IN_PROGRESS: "1" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);

	expect(code).toBe(1);
	expect(stdout).toBe("");
	expect(stderr).toContain("infinite loop");
});

test("migration bridge refuses to overwrite the runtime binary when run from source", async () => {
	const proc = Bun.spawn([process.execPath, bridgePath, "version"], {
		cwd: cliDir,
		env: { ...process.env },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);

	expect(code).toBe(1);
	expect(stdout).toBe("");
	expect(stderr).toContain("bun cli.ts");
});

test("compiled migration bridge replaces itself, forwards args/stdout/exit code, and keeps bridge untouched on failure", async () => {
	const root = await mkdtemp(join(tmpdir(), "migration-bridge-e2e-"));
	const compiledBridge = join(root, "compiled-bridge");

	try {
		await compileBridgeBinary(compiledBridge);

		// 1. Success path with exit 0 and original arguments forwarded verbatim.
		const okDir = join(root, "ok");
		await mkdir(okDir, { recursive: true });
		const okSetup = await setupTempBridgeRepo(okDir, compiledBridge);
		await writeBridgeBun(
			okSetup.home,
			".nix-profile/bin",
			"1.4.5",
			okSetup.argsLog,
			`echo "fake-bun stdout noise"\n${REPLACE_BRIDGE_BODY}`,
		);

		const okProc = Bun.spawn(
			[okSetup.bridgeBin, "completion", "bash", "--flag=val"],
			{
				env: { ...bridgeEnv(okSetup.home), FAKE_NEW_EXIT: "0" },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [okCode, okStdout, okStderr] = await Promise.all([
			okProc.exited,
			new Response(okProc.stdout).text(),
			new Response(okProc.stderr).text(),
		]);

		expect(okCode).toBe(0);
		expect(okStdout).toBe(
			"migrated-args:completion bash --flag=val\nloop-guard:1\n",
		);
		expect(okStderr).toContain("migrating CLI from Deno to Bun");
		expect(okStderr).toContain("fake-bun stdout noise");
		expect(await readFile(okSetup.bridgeBin, "utf8")).toContain(
			"migrated-args:",
		);
		expect(await readFile(okSetup.argsLog, "utf8")).toContain("--stderr");

		// 2. Success path propagating a non-zero exit code from the replaced binary.
		const nzDir = join(root, "nonzero");
		await mkdir(nzDir, { recursive: true });
		const nzSetup = await setupTempBridgeRepo(nzDir, compiledBridge);
		await writeBridgeBun(
			nzSetup.home,
			".nix-profile/bin",
			"1.4.5",
			nzSetup.argsLog,
			`out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--output" ]; then out="$2"; shift 2; continue; fi
	shift
done
tmp="$out.new.$$"
cat > "$tmp" <<'EOF'
#!/bin/sh
printf 'new-bin:%s\\n' "$1"
exit 42
EOF
chmod +x "$tmp"
mv "$tmp" "$out"`,
		);

		const nzProc = Bun.spawn([nzSetup.bridgeBin, "bad-cmd"], {
			env: bridgeEnv(nzSetup.home),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [nzCode, nzStdout] = await Promise.all([
			nzProc.exited,
			new Response(nzProc.stdout).text(),
		]);
		expect(nzCode).toBe(42);
		expect(nzStdout).toBe("new-bin:bad-cmd\n");

		// 3. Compile failure leaves bridge binary untouched, exits non-zero, stdout empty.
		const failDir = join(root, "fail");
		await mkdir(failDir, { recursive: true });
		const failSetup = await setupTempBridgeRepo(failDir, compiledBridge);
		await writeBridgeBun(
			failSetup.home,
			".nix-profile/bin",
			"1.4.5",
			failSetup.argsLog,
			`echo "stdout noise during failed compile"
echo "simulated compile failure" >&2
exit 17`,
		);
		const beforeStat = await stat(failSetup.bridgeBin);

		const failProc = Bun.spawn([failSetup.bridgeBin, "version"], {
			env: bridgeEnv(failSetup.home),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [failCode, failStdout, failStderr] = await Promise.all([
			failProc.exited,
			new Response(failProc.stdout).text(),
			new Response(failProc.stderr).text(),
		]);
		const afterStat = await stat(failSetup.bridgeBin);

		expect(failCode).toBe(17);
		expect(failStdout).toBe("");
		expect(failStderr).toContain("simulated compile failure");
		expect(failStderr).toContain("Failed to compile Bun CLI binary (exit 17)");
		expect(afterStat.ino).toBe(beforeStat.ino);
		expect(afterStat.size).toBe(beforeStat.size);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("compiled migration bridge skips a stale bun and uses a newer one", async () => {
	const root = await mkdtemp(join(tmpdir(), "migration-bridge-stale-"));
	const compiledBridge = join(root, "compiled-bridge");

	try {
		await compileBridgeBinary(compiledBridge);

		const setup = await setupTempBridgeRepo(
			join(root, "stale"),
			compiledBridge,
		);
		const staleMarker = join(root, "stale-ran");
		const staleBun = await writeBridgeBun(
			setup.home,
			".nix-profile/bin",
			"1.2.8",
			setup.argsLog,
			`printf 'stale' > '${staleMarker}'`,
		);
		const goodBun = await writeBridgeBun(
			setup.home,
			".local/state/nix/profiles/home-manager/home-path/bin",
			"1.4.4",
			setup.argsLog,
			`out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--output" ]; then out="$2"; shift 2; continue; fi
	shift
done
tmp="$out.new.$$"
cat > "$tmp" <<'EOF'
#!/bin/sh
printf 'good-bun:%s\\n' "$*"
EOF
chmod +x "$tmp"
mv "$tmp" "$out"`,
		);

		const proc = Bun.spawn([setup.bridgeBin, "completion", "nu"], {
			env: bridgeEnv(setup.home),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);

		expect(staleBun).not.toBe(goodBun);
		expect(code).toBe(0);
		expect(stdout).toBe("good-bun:completion nu\n");
		expect(stderr).toContain("migrating CLI from Deno to Bun");
		expect(await readFile(setup.argsLog, "utf8")).toContain(
			"scripts/compile.ts",
		);
		expect(await Bun.file(staleMarker).exists()).toBe(false);
		expect(await readFile(setup.bridgeBin, "utf8")).toContain("good-bun:");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("compiled migration bridge passes a relative --output that resolves to itself", async () => {
	const root = await mkdtemp(join(tmpdir(), "migration-bridge-relative-"));
	const compiledBridge = join(root, "compiled-bridge");

	try {
		await compileBridgeBinary(compiledBridge);

		const setup = await setupTempBridgeRepo(
			join(root, "repo-root"),
			compiledBridge,
		);
		await writeBridgeBun(
			setup.home,
			".nix-profile/bin",
			"1.4.5",
			setup.argsLog,
			REPLACE_BRIDGE_BODY,
		);

		const proc = Bun.spawn([setup.bridgeBin, "version"], {
			env: bridgeEnv(setup.home),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
		]);
		expect(code).toBe(0);
		expect(stdout).toBe("migrated-args:version\nloop-guard:1\n");

		const logged = await readFile(setup.argsLog, "utf8");
		const loggedArgs = logged.trim().split(/\s+/);
		const outputIndex = loggedArgs.indexOf("--output");
		expect(outputIndex).toBeGreaterThanOrEqual(0);
		const outputArg = loggedArgs[outputIndex + 1] ?? "";

		// Deno's node:child_process shim rewrites arguments when one of them is
		// its own absolute executable path, so --output must stay relative.
		expect(outputArg.length).toBeGreaterThan(0);
		expect(isAbsolute(outputArg)).toBe(false);
		expect(outputArg).not.toBe(setup.bridgeBin);

		// mkdtemp paths live under /var, a symlink to /private/var on macOS, so
		// compare the way the bridge does: realpath the fake cli/ and the binary.
		const realCliDir = realpathSync(setup.cliDir);
		const realBridgePath = realpathSync(setup.bridgeBin);
		expect(resolve(realCliDir, outputArg)).toBe(realBridgePath);
		expect(logged).not.toContain(setup.bridgeBin);
		expect(logged).not.toContain(realBridgePath);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

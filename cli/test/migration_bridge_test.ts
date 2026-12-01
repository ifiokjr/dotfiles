import { expect, test } from "bun:test";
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
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMPILE_AUTOLOAD_FLAGS } from "../lib/compile.ts";

const cliDir = dirname(dirname(fileURLToPath(import.meta.url)));
const bridgePath = join(cliDir, "main.ts");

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

async function setupTempBridgeRepo(
	root: string,
	compiledBridgePath: string,
	fakeBunScript: string,
): Promise<{ bridgeBin: string; bunInstall: string; argsLog: string }> {
	const repoDir = join(root, "repo");
	const binDir = join(repoDir, "Configs", "scripts", ".local", "bin");
	const fakeCliDir = join(repoDir, "cli");
	const bunInstall = join(root, "bun-install");
	const fakeBunPath = join(bunInstall, "bin", "bun");
	const bridgeBin = join(binDir, "dotfiles");
	const argsLog = join(root, "compile-args.log");

	await mkdir(binDir, { recursive: true });
	await mkdir(join(fakeCliDir, "scripts"), { recursive: true });
	await mkdir(join(bunInstall, "bin"), { recursive: true });

	await writeFile(join(fakeCliDir, "cli.ts"), "// stub\n", "utf8");
	await writeFile(join(fakeCliDir, "scripts", "compile.ts"), "// stub\n", "utf8");
	await copyFile(compiledBridgePath, bridgeBin);
	await chmod(bridgeBin, 0o755);

	await writeFile(
		fakeBunPath,
		`#!/bin/sh\nset -eu\nprintf '%s\\n' "$*" > '${argsLog}'\n${fakeBunScript}\n`,
		"utf8",
	);
	await chmod(fakeBunPath, 0o755);

	return { bridgeBin, bunInstall, argsLog };
}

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
		const okSetup = await setupTempBridgeRepo(
			okDir,
			compiledBridge,
			`echo "fake-bun stdout noise"
out=""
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
mv "$tmp" "$out"`,
		);

		const okProc = Bun.spawn(
			[okSetup.bridgeBin, "completion", "bash", "--flag=val"],
			{
				env: {
					HOME: okDir,
					USER: process.env.USER ?? "testuser",
					PATH: "/usr/bin:/bin",
					BUN_INSTALL: okSetup.bunInstall,
					FAKE_NEW_EXIT: "0",
				},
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
		const nzSetup = await setupTempBridgeRepo(
			nzDir,
			compiledBridge,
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
			env: {
				HOME: nzDir,
				USER: process.env.USER ?? "testuser",
				PATH: "/usr/bin:/bin",
				BUN_INSTALL: nzSetup.bunInstall,
			},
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
		const failSetup = await setupTempBridgeRepo(
			failDir,
			compiledBridge,
			`echo "stdout noise during failed compile"
echo "simulated compile failure" >&2
exit 17`,
		);
		const beforeStat = await stat(failSetup.bridgeBin);

		const failProc = Bun.spawn([failSetup.bridgeBin, "version"], {
			env: {
				HOME: failDir,
				USER: process.env.USER ?? "testuser",
				PATH: "/usr/bin:/bin",
				BUN_INSTALL: failSetup.bunInstall,
			},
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

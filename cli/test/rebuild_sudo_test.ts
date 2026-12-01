import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopSudoKeepalive, sudoKeepaliveScript } from "../commands/rebuild.ts";

test("sudoKeepaliveScript refreshes sudo for the rebuild process", () => {
	const script = sudoKeepaliveScript(4242);

	// Keeps running while the rebuild process exists...
	expect(script.startsWith("while kill -0 4242")).toBe(true);
	// ...refreshes non-interactively so it can never prompt in the background...
	expect(script.includes("sudo -n true")).toBe(true);
	// ...and sleeps between refreshes.
	expect(script.includes("sleep 5")).toBe(true);
});

test("sudoKeepaliveScript exits immediately for a dead pid", async () => {
	// A pid far beyond the macOS pid_max range is guaranteed not to exist, so
	// `kill -0` fails on the first iteration and the loop exits without ever
	// reaching sudo.
	const deadPid = 99999999;

	const start = performance.now();
	const proc = Bun.spawn(["bash", "-c", sudoKeepaliveScript(deadPid)], {
		env: { ...process.env },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	const code = await proc.exited;
	const elapsedMs = performance.now() - start;

	expect(code).toBe(0);
	expect(elapsedMs < 2000).toBe(true);
});

test("sudoKeepaliveScript exits without prompting when sudo fails", async () => {
	// A fake sudo that always fails emulates an invalidated timestamp (e.g.
	// brew's `sudo --reset-timestamp`): the loop must exit silently instead of
	// hanging in the background.
	const binDir = await mkdtemp(join(tmpdir(), "fake-sudo-"));
	const sudoPath = `${binDir}/sudo`;
	await writeFile(sudoPath, "#!/bin/sh\nexit 1\n", "utf8");
	await chmod(sudoPath, 0o755);

	try {
		const proc = Bun.spawn(
			["/bin/bash", "-c", sudoKeepaliveScript(process.pid)],
			{
				env: { PATH: binDir },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			},
		);
		const code = await proc.exited;
		expect(code).toBe(0);
	} finally {
		await rm(binDir, { recursive: true, force: true });
	}
});

test("stopSudoKeepalive tolerates an already-terminated keepalive", async () => {
	// The keepalive exits on its own once the sudo ticket is invalidated.
	// Stopping such a keepalive must be a no-op instead of crashing the rebuild
	// in its finally block.
	const keepalive = Bun.spawn(["true"], {
		env: { ...process.env },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	await keepalive.exited;

	stopSudoKeepalive(keepalive);

	// Also safe when there is nothing to stop (non-macOS or failed auth).
	stopSudoKeepalive(null);
});

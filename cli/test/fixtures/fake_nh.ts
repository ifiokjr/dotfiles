/**
 * Fake `nh` used by the rebuild resilience tests.
 *
 * It records every invocation, can emulate build/activation failures, and
 * writes the `-o` out-link the real `nh build` would create. Tests point
 * `FAKE_NH_STORE_PATH` at a disposable fake store entry containing an
 * executable `activate` script; the fake never touches the real Nix store.
 */

import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

const args = process.argv.slice(2);
const record = process.env.FAKE_NH_RECORD;

function recordInvocation(): void {
	if (!record) return;
	const env = process.env.DOT_DISABLE_CHECKS_PKGS ?? "";
	appendFileSync(record, `${args.join(" ")}\tenv=${env}\n`);
}

function outLink(): string | undefined {
	const index = args.findIndex((arg) =>
		arg === "-o" || arg === "--out-link"
	);
	if (index !== -1) return args[index + 1];
	const inline = args.find((arg) => arg.startsWith("--out-link="));
	return inline?.slice("--out-link=".length);
}

function writeOutLink(targetOverride?: string): void {
	const link = outLink();
	if (!link) return;
	const target = targetOverride ?? process.env.FAKE_NH_STORE_PATH ??
		"/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-fake-darwin-system";
	mkdirSync(dirname(link), { recursive: true });
	rmSync(link, { force: true });
	symlinkSync(target, link);
}

function counter(name: string, limit: number): boolean {
	const path = process.env[name];
	if (!path) return false;
	const previous = existsSync(path)
		? Number.parseInt(readFileSync(path, "utf8"), 10) || 0
		: 0;
	const next = previous + 1;
	writeFileSync(path, String(next));
	return next <= limit;
}

async function main(): Promise<void> {
	recordInvocation();

	const command = args.slice(0, 2).join(" ");
	const buildMode = process.env.FAKE_NH_BUILD_MODE ?? "ok";
	const switchMode = process.env.FAKE_NH_SWITCH_MODE ?? "ok";

	if (command.endsWith("build")) {
		if (buildMode === "timeout") {
			// Ignore SIGTERM like a stuck Nix build; the timeout's SIGKILL
			// grace period is what eventually ends the process group.
			process.on("SIGTERM", () => {});
			await Bun.sleep(60_000);
			return;
		}

		if (buildMode === "slow-term") {
			// Signal readiness, then catch SIGTERM and wait briefly before
			// exiting so lock-cancellation tests can verify the lock stays held
			// while the build child is still cleaning up.
			const ready = process.env.FAKE_NH_READY_FILE;
			const exited = process.env.FAKE_NH_EXITED_FILE;
			const delayMs = Number.parseInt(
				process.env.FAKE_NH_TERM_DELAY_MS ?? "400",
				10,
			);
			process.on("SIGTERM", () => {
				setTimeout(() => {
					if (exited) writeFileSync(exited, "exited\n");
					process.exit(143);
				}, delayMs);
			});
			if (ready) writeFileSync(ready, `${process.pid}\n`);
			await Bun.sleep(60_000);
			return;
		}

		if (buildMode === "no-link") {
			// Exit 0 without creating the requested `-o` out-link (tests that a
			// stale `last-build` from a prior run is never activated).
			return;
		}

		if (buildMode === "ok") {
			writeOutLink();
			return;
		}

		if (buildMode === "check-fail" || buildMode === "check-fail-once") {
			const shouldFail = buildMode === "check-fail-once"
				? counter("FAKE_NH_COUNTER", 1)
				: true;
			if (!shouldFail) {
				writeOutLink();
				return;
			}
			process.stderr.write(
				[
					"error: test result: FAILED. 1 passed; 1 failed",
					"error: cannot build '/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-fakepkg-1.2.3.drv'",
					"",
				].join("\n"),
			);
			process.exit(1);
		}

		if (buildMode === "fod-fail") {
			process.stderr.write(
				[
					"error: hash mismatch in fixed-output derivation '/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-source.drv'",
					"error: cannot build '/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-source.drv'",
					"",
				].join("\n"),
			);
			process.exit(1);
		}

		process.stderr.write("error: builder failed\n");
		process.exit(1);
	}

	if (command.endsWith("switch")) {
		if (switchMode === "fail") {
			process.stderr.write("error: activation script failed\n");
			process.exit(1);
		}
		return;
	}

	process.stderr.write(`fake nh: unsupported command ${command}\n`);
	process.exit(2);
}

await main();

import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assertValidDotPath,
	assertValidHost,
	buildLocalProbeCommand,
	buildLocalRebuildCommand,
	buildSshProbeCommand,
	buildSshRebuildCommand,
	type CaptureResult,
	cleanOutputLine,
	computeFleetExitCode,
	defaultExecCapture,
	defaultSpawnProcess,
	discoverTailscalePeers,
	filterDiscoveredHosts,
	FleetDashboard,
	fleetHostLogPath,
	type FleetRebuildSummary,
	fleetRunLogDir,
	formatDryRunPlan,
	formatFinalSummary,
	formatRunTimestamp,
	isErrorLine,
	isIgnoredProgressLine,
	isMeaningfulStepLine,
	isSafeHostname,
	isValidDotPath,
	type OutputWriter,
	parseDurationMs,
	parseProbeOutput,
	parseTailscaleStatus,
	PROBE_SCRIPT,
	type ProcessCommandSpec,
	REBUILD_SCRIPT,
	renderDashboardFrame,
	runFleetRebuild,
	runWithConcurrency,
	type SpawnedProcess,
	stripAnsi,
	summarizeSshError,
	validateConcurrency,
} from "../lib/fleet.ts";

/** Realistic Tailscale status fixture covering self, fleet, phones, unrelated & offline peers. */
const FIXTURE_TAILSCALE_JSON = JSON.stringify({
	BackendState: "Running",
	Self: {
		HostName: "workstation",
		DNSName: "macbook.example.ts.net.",
		OS: "macOS",
		Online: true,
		Tags: null,
	},
	Peer: {
		"nodekey:agy01": {
			HostName: "agy01",
			DNSName: "agy01.example.ts.net.",
			OS: "linux",
			Online: true,
			Tags: null,
		},
		"nodekey:mini03": {
			HostName: "mini03",
			DNSName: "mini03.example.ts.net.",
			OS: "macOS",
			Online: true,
			Tags: null,
		},
		"nodekey:mini01": {
			HostName: "mini01",
			DNSName: "mini01.example.ts.net.",
			OS: "macOS",
			Online: true,
			Tags: ["tag:fleet"],
		},
		"nodekey:mini02": {
			HostName: "mini02",
			DNSName: "mini02.example.ts.net.",
			OS: "macOS",
			Online: true,
			Tags: null,
		},
		"nodekey:iphone": {
			HostName: "localhost",
			DNSName: "iphone-15.example.ts.net.",
			OS: "iOS",
			Online: true,
			Tags: null,
		},
		"nodekey:android": {
			HostName: "PixelPhone",
			DNSName: "pixelphone.example.ts.net.",
			OS: "android",
			Online: true,
			Tags: null,
		},
		"nodekey:unrelated": {
			HostName: "unrelated-linux",
			DNSName: "unrelated-linux.example.ts.net.",
			OS: "linux",
			Online: true,
			Tags: null,
		},
		"nodekey:offline": {
			HostName: "offline-mini",
			DNSName: "offline-mini.example.ts.net.",
			OS: "macOS",
			Online: false,
			Tags: null,
		},
		"nodekey:unsafe": {
			HostName: "-bad-host",
			DNSName: "-bad-host.example.ts.net.",
			OS: "linux",
			Online: true,
			Tags: null,
		},
	},
});

function bytesStream(chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});
}

function makeFakeProcess(options: {
	stdoutChunks?: string[];
	stderrChunks?: string[];
	exitCode?: number;
	delayMs?: number;
	hangUntilSignal?: "SIGTERM" | "SIGKILL";
	onKill?: (signal: "SIGTERM" | "SIGKILL") => void;
}): SpawnedProcess {
	const encoder = new TextEncoder();
	let resolveExit!: (code: number) => void;
	const exited = new Promise<number>((resolve) => {
		resolveExit = resolve;
	});

	let stdoutController: ReadableStreamDefaultController<Uint8Array> | null =
		null;
	let stderrController: ReadableStreamDefaultController<Uint8Array> | null =
		null;
	let finished = false;

	const finish = (code: number) => {
		if (finished) return;
		finished = true;
		try {
			stdoutController?.close();
		} catch {
			// Already closed.
		}
		try {
			stderrController?.close();
		} catch {
			// Already closed.
		}
		resolveExit(code);
	};

	const stdout = new ReadableStream<Uint8Array>({
		start(controller) {
			stdoutController = controller;
			for (const chunk of options.stdoutChunks ?? []) {
				controller.enqueue(encoder.encode(chunk));
			}
			if (!options.hangUntilSignal && !options.delayMs) {
				controller.close();
			}
		},
	});

	const stderr = new ReadableStream<Uint8Array>({
		start(controller) {
			stderrController = controller;
			for (const chunk of options.stderrChunks ?? []) {
				controller.enqueue(encoder.encode(chunk));
			}
			if (!options.hangUntilSignal && !options.delayMs) {
				controller.close();
			}
		},
	});

	if (!options.hangUntilSignal) {
		if (options.delayMs && options.delayMs > 0) {
			setTimeout(() => finish(options.exitCode ?? 0), options.delayMs);
		} else {
			queueMicrotask(() => finish(options.exitCode ?? 0));
		}
	}

	return {
		stdout,
		stderr,
		exited,
		kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
			options.onKill?.(signal);
			if (!options.hangUntilSignal || options.hangUntilSignal === signal) {
				finish(signal === "SIGKILL" ? 137 : 143);
			}
		},
	};
}

function makeBufferWriter(isTTY = false, columns = 100): OutputWriter & {
	output: string;
} {
	const writer = {
		output: "",
		isTTY,
		columns,
		write(chunk: string) {
			writer.output += chunk;
		},
	};
	return writer;
}

function makeProbeOk(dotPath: string): CaptureResult {
	return {
		exitCode: 0,
		stdout: `DOT_OK\nDOT_PATH=${dotPath}\nSUDO_OK\n`,
		stderr: "",
		timedOut: false,
	};
}

function makeProbeSudoMissing(dotPath: string): CaptureResult {
	return {
		exitCode: 0,
		stdout: `DOT_OK\nDOT_PATH=${dotPath}\nSUDO_MISSING\n`,
		stderr: "",
		timedOut: false,
	};
}

describe("duration and concurrency validation", () => {
	test("parseDurationMs parses single and compound units", () => {
		expect(parseDurationMs("500ms")).toBe(500);
		expect(parseDurationMs("90s")).toBe(90_000);
		expect(parseDurationMs("30m")).toBe(30 * 60_000);
		expect(parseDurationMs("4h")).toBe(4 * 3_600_000);
		expect(parseDurationMs("1d")).toBe(86_400_000);
		expect(parseDurationMs("1h30m")).toBe(5_400_000);
		expect(parseDurationMs(" 1h 2m 3s ")).toBe(3_723_000);
		expect(parseDurationMs("1.5m")).toBe(90_000);
	});

	test("parseDurationMs rejects invalid and non-positive values", () => {
		for (const bad of ["", "   ", "0s", "-5m", "abc", "10x", "10s foo", "foo 10s"]) {
			expect(() => parseDurationMs(bad)).toThrow();
		}
	});

	test("validateConcurrency accepts positive integers only", () => {
		expect(validateConcurrency(1)).toBe(1);
		expect(validateConcurrency(4)).toBe(4);
		for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => validateConcurrency(bad)).toThrow();
		}
	});
});

describe("Tailscale discovery and host filtering", () => {
	test("parseTailscaleStatus selects online macOS/Linux peers and excludes self, phones, offline, and unsafe hosts", () => {
		const discovery = parseTailscaleStatus(FIXTURE_TAILSCALE_JSON);
		expect(discovery.backendState).toBe("Running");
		expect(discovery.totalPeers).toBe(9);
		expect(discovery.candidates.map((c) => c.host)).toEqual([
			"agy01",
			"mini01",
			"mini02",
			"mini03",
			"unrelated-linux",
		]);
		expect(discovery.candidates.find((c) => c.host === "mini01")?.tags).toEqual([
			"tag:fleet",
		]);
		expect(discovery.candidates.every((c) => !c.isSelf)).toBe(true);
	});

	test("parseTailscaleStatus includes self when requested", () => {
		const discovery = parseTailscaleStatus(FIXTURE_TAILSCALE_JSON, {
			includeSelf: true,
		});
		const selfEntry = discovery.candidates.find((c) => c.isSelf);
		expect(selfEntry?.host).toBe("workstation");
		expect(selfEntry?.dnsShortName).toBe("macbook");
		expect(selfEntry?.os).toBe("macos");
	});

	test("parseTailscaleStatus handles array Peer form and HostName fallback without MagicDNS", () => {
		const raw = JSON.stringify({
			BackendState: "Running",
			Peer: [
				{ HostName: "box-a", DNSName: "", OS: "linux", Online: true },
				{ HostName: "box-a", DNSName: "", OS: "linux", Online: true },
				{ HostName: "localhost", DNSName: "", OS: "linux", Online: true },
			],
		});
		const discovery = parseTailscaleStatus(raw);
		expect(discovery.candidates.map((c) => c.host)).toEqual(["box-a"]);
	});

	test("parseTailscaleStatus rejects malformed JSON and stopped daemon", () => {
		expect(() => parseTailscaleStatus("{not json")).toThrow(
			/Failed to parse `tailscale status --json`/,
		);
		expect(() => parseTailscaleStatus("[]")).toThrow(/not an object/);
		expect(() =>
			parseTailscaleStatus(JSON.stringify({ BackendState: "Stopped" }))
		).toThrow(/Tailscale is not running \(state: Stopped\)/);
	});

	test("filterDiscoveredHosts matches case-insensitively, deduplicates, and reports informative errors", () => {
		const discovery = parseTailscaleStatus(FIXTURE_TAILSCALE_JSON);

		const filtered = filterDiscoveredHosts(discovery, [
			"MINI01",
			"agy01.example.ts.net",
			"mini01",
		]);
		expect(filtered.map((c) => c.host)).toEqual(["mini01", "agy01"]);

		expect(() =>
			filterDiscoveredHosts(discovery, ["workstation"], { includeSelf: false })
		).toThrow(/pass --include-self/);

		expect(() => filterDiscoveredHosts(discovery, ["offline-mini"])).toThrow(
			/offline in Tailscale/,
		);

		expect(() => filterDiscoveredHosts(discovery, ["iphone-15"])).toThrow(
			/unsupported OS/,
		);

		expect(() => filterDiscoveredHosts(discovery, ["ghost-node"])).toThrow(
			/was not found among online macOS\/Linux Tailscale peers/,
		);
	});

	test("discoverTailscalePeers surfaces missing CLI, timeout, and non-zero daemon errors", async () => {
		await expect(
			discoverTailscalePeers({}, {
				execCapture: async () => ({
					exitCode: 127,
					stdout: "",
					stderr: "",
					timedOut: false,
					spawnError: "ENOENT",
				}),
			}),
		).rejects.toThrow(/Could not run `tailscale status --json`/);

		await expect(
			discoverTailscalePeers({}, {
				execCapture: async () => ({
					exitCode: 137,
					stdout: "",
					stderr: "",
					timedOut: true,
				}),
			}),
		).rejects.toThrow(/Timed out waiting for `tailscale status --json`/);

		await expect(
			discoverTailscalePeers({}, {
				execCapture: async () => ({
					exitCode: 1,
					stdout: "",
					stderr: "failed to connect to local tailscaled",
					timedOut: false,
				}),
			}),
		).rejects.toThrow(/failed to connect to local tailscaled/);
	});
});

describe("probe output parsing and SSH error summaries", () => {
	test("parseProbeOutput handles ready, sudo_missing, dot_missing, invalid path, malformed, and SSH errors", () => {
		expect(
			parseProbeOutput(makeProbeOk("/Users/tester/.local/bin/dot")),
		).toEqual({
			kind: "ready",
			dotOk: true,
			sudoOk: true,
			dotPath: "/Users/tester/.local/bin/dot",
			reason: null,
		});

		expect(
			parseProbeOutput(makeProbeSudoMissing("/home/tester/.local/bin/dot")),
		).toEqual({
			kind: "sudo_missing",
			dotOk: true,
			sudoOk: false,
			dotPath: "/home/tester/.local/bin/dot",
			reason: "needs sudo auth",
		});

		expect(
			parseProbeOutput({
				exitCode: 0,
				stdout: "DOT_MISSING\nSUDO_OK\n",
				stderr: "",
				timedOut: false,
			}),
		).toEqual({
			kind: "dot_missing",
			dotOk: false,
			sudoOk: true,
			dotPath: null,
			reason: "dot not installed",
		});

		// Relative path rejected
		expect(
			parseProbeOutput({
				exitCode: 0,
				stdout: "DOT_OK\nDOT_PATH=relative/dot\nSUDO_OK\n",
				stderr: "",
				timedOut: false,
			}).kind,
		).toBe("invalid_dot_path");

		// Missing path rejected
		expect(
			parseProbeOutput({
				exitCode: 0,
				stdout: "DOT_OK\nSUDO_OK\n",
				stderr: "",
				timedOut: false,
			}).kind,
		).toBe("invalid_dot_path");

		// Shell metacharacters in DOT_PATH rejected
		expect(
			parseProbeOutput({
				exitCode: 0,
				stdout: "DOT_OK\nDOT_PATH=/bin/dot;whoami\nSUDO_OK\n",
				stderr: "",
				timedOut: false,
			}).kind,
		).toBe("invalid_dot_path");

		// Malformed outputs
		expect(
			parseProbeOutput({
				exitCode: 0,
				stdout: "hello world\n",
				stderr: "",
				timedOut: false,
			}).kind,
		).toBe("malformed");

		expect(
			parseProbeOutput({
				exitCode: 0,
				stdout: "DOT_OK\nDOT_PATH=/usr/local/bin/dot\n",
				stderr: "",
				timedOut: false,
			}).kind,
		).toBe("malformed");

		// Timeout, spawnError, non-zero exit
		expect(
			parseProbeOutput({
				exitCode: 137,
				stdout: "",
				stderr: "",
				timedOut: true,
			}),
		).toMatchObject({ kind: "ssh_failed", reason: "probe timed out" });

		expect(
			parseProbeOutput({
				exitCode: 127,
				stdout: "",
				stderr: "",
				timedOut: false,
				spawnError: "ENOENT ssh",
			}),
		).toMatchObject({ kind: "ssh_failed", reason: "ENOENT ssh" });

		expect(
			parseProbeOutput({
				exitCode: 255,
				stdout: "",
				stderr: "Permission denied (publickey).\n",
				timedOut: false,
			}),
		).toMatchObject({
			kind: "ssh_failed",
			reason: "SSH authentication failed",
		});
	});

	test("summarizeSshError classifies common failures and redacts IP literals", () => {
		expect(summarizeSshError("ssh: connect to host x port 22: Operation timed out", 255))
			.toBe("SSH connection timed out");
		expect(summarizeSshError("Connection refused", 255)).toBe(
			"SSH connection refused",
		);
		expect(summarizeSshError("Host key verification failed.", 255)).toBe(
			"SSH host key verification failed",
		);
		expect(summarizeSshError("ssh: Could not resolve hostname foo", 255)).toBe(
			"SSH could not resolve hostname",
		);
		expect(summarizeSshError("No route to host", 255)).toBe(
			"SSH host unreachable",
		);
		expect(
			summarizeSshError("kex_exchange_identification from 100.64.0.12 failed", 255),
		).toBe("kex_exchange_identification from <ip> failed");
		expect(summarizeSshError("", 255)).toBe("SSH probe failed (exit 255)");
	});
});

describe("security validation and command builders", () => {
	test("hostname and dot path validators reject injection and traversal inputs", () => {
		expect(isSafeHostname("mini01")).toBe(true);
		expect(isSafeHostname("agy01.example.ts.net")).toBe(true);
		expect(isSafeHostname("-oProxyCommand=id")).toBe(false);
		expect(isSafeHostname("mini01;id")).toBe(false);
		expect(isSafeHostname("a..b")).toBe(false);

		expect(isValidDotPath("/Users/tester/.local/bin/dot")).toBe(true);
		expect(isValidDotPath("/home/tester/.local/bin/dot")).toBe(true);
		expect(isValidDotPath("dot")).toBe(false);
		expect(isValidDotPath("/Users/tester/../bin/dot")).toBe(false);
		expect(isValidDotPath("/bin/dot $(id)")).toBe(false);

		const allowed = new Set(["mini01"]);
		expect(() => assertValidHost("mini02", allowed)).toThrow(
			/not in the discovered Tailscale set/,
		);
		expect(() => assertValidHost("-bad", allowed)).toThrow(
			/Unsafe hostname rejected/,
		);
		expect(() => assertValidDotPath("relative/dot")).toThrow(
			/Invalid dot executable path/,
		);
	});

	test("SSH and local command builders pass host and dotPath strictly as argv", () => {
		const allowed = new Set(["mini01"]);
		const probe = buildSshProbeCommand("mini01", allowed);
		expect(probe.argv).toEqual([
			"ssh",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=5",
			"--",
			"mini01",
			"/bin/sh",
			"-s",
		]);
		expect(probe.stdin).toBe(PROBE_SCRIPT);

		const localProbe = buildLocalProbeCommand();
		expect(localProbe).toEqual({ argv: ["/bin/sh", "-s"], stdin: PROBE_SCRIPT });

		const dotPath = "/Users/tester/.local/bin/dot";
		const rebuild = buildSshRebuildCommand("mini01", dotPath, allowed);
		expect(rebuild.argv).toEqual([
			"ssh",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=5",
			"-o",
			"ServerAliveInterval=15",
			"-o",
			"ServerAliveCountMax=8",
			"--",
			"mini01",
			"/bin/sh",
			"-s",
			dotPath,
		]);
		expect(rebuild.stdin).toBe(REBUILD_SCRIPT);
		expect(rebuild.stdin).not.toContain(dotPath);

		expect(buildLocalRebuildCommand(dotPath)).toEqual({
			argv: [dotPath, "rebuild", "--latest"],
		});
	});

	test("log path helpers format timestamps and validate hostnames", () => {
		const date = new Date(2026, 11, 12, 8, 5, 9);
		expect(formatRunTimestamp(date)).toBe("20261212-080509");
		const dir = fleetRunLogDir("/home/tester", date);
		expect(dir).toBe("/home/tester/.local/state/dotfiles/fleet/20261212-080509");
		expect(fleetHostLogPath(dir, "agy01")).toBe(
			"/home/tester/.local/state/dotfiles/fleet/20261212-080509/agy01.log",
		);
		expect(() => fleetHostLogPath(dir, "../escape")).toThrow();
	});
});

describe("ANSI stripping, line parsing, and dashboard rendering", () => {
	test("stripAnsi removes SGR, CSI, OSC, and single ESC sequences", () => {
		expect(stripAnsi("\x1b[1;36m==>\x1b[0m Building")).toBe("==> Building");
		expect(stripAnsi("\x1b[2K\x1b[1AStatus")).toBe("Status");
		expect(stripAnsi("\x1b]8;;https://example.com\x07link\x1b]8;;\x07")).toBe(
			"link",
		);
		expect(stripAnsi("\x1b]0;title\x1b\\body")).toBe("body");
		expect(stripAnsi("\x1bMhello")).toBe("hello");
	});

	test("cleanOutputLine resolves carriage returns and strips control characters", () => {
		expect(cleanOutputLine("old progress\r\x1b[32m✓\x1b[0m Done\tnow")).toBe(
			"✓ Done now",
		);
		expect(cleanOutputLine("   \r   ")).toBe("");
	});

	test("step, error, and pnpm progress classifiers behave accurately", () => {
		expect(
			isIgnoredProgressLine("Progress: resolved 142, reused 140, downloaded 2"),
		).toBe(true);
		expect(isIgnoredProgressLine("Packages: +12 -3")).toBe(true);
		expect(isIgnoredProgressLine("++++++++---")).toBe(true);
		expect(isIgnoredProgressLine("Downloading pkg: 1 MB / 2 MB")).toBe(true);
		expect(isIgnoredProgressLine("⠋⠙⠹")).toBe(true);
		expect(isIgnoredProgressLine("==> Rebuilding system configuration")).toBe(
			false,
		);

		for (const step of [
			"==> Rebuilding system configuration",
			"→ Updating dotfiles repo",
			"Building configuration...",
			"Activating home-manager generation",
			"✓ System rebuilt",
			"✗ Rebuild failed",
			"⚠ Pending approvals",
			"error: derivation failed",
		]) {
			expect(isMeaningfulStepLine(step)).toBe(true);
		}
		expect(isMeaningfulStepLine("Progress: resolved 10, reused 10")).toBe(false);
		expect(isMeaningfulStepLine("just some verbose log line")).toBe(false);

		for (const err of [
			"✗ Rebuild failed",
			"error: hash mismatch",
			"fatal: unable to access remote",
			"ERR_PNPM_LOCKFILE_OUTDATED",
			"ssh: connect to host mini01: Connection reset",
			"Permission denied",
		]) {
			expect(isErrorLine(err)).toBe(true);
		}
		expect(isErrorLine("✓ Everything ok")).toBe(false);
	});

	test("renderDashboardFrame and FleetDashboard throttle, render all states, and hide/restore cursor", async () => {
		const frame = renderDashboardFrame(
			[
				{
					host: "agy01",
					status: "running",
					startedAtMs: 1000,
					finishedAtMs: null,
					step: "==> Building very long step description that should truncate cleanly in narrow terminals",
				},
				{
					host: "mini01",
					status: "waiting",
					startedAtMs: null,
					finishedAtMs: null,
					step: "",
				},
				{
					host: "mini02",
					status: "probing",
					startedAtMs: null,
					finishedAtMs: null,
					step: "probing...",
				},
				{
					host: "mini03",
					status: "queued",
					startedAtMs: null,
					finishedAtMs: null,
					step: "queued",
				},
				{
					host: "ok-box",
					status: "ok",
					startedAtMs: 1000,
					finishedAtMs: 16_000,
					step: "✓ Done",
				},
				{
					host: "bad-box",
					status: "failed",
					startedAtMs: 1000,
					finishedAtMs: 6000,
					step: "error: boom",
				},
				{
					host: "sudo-box",
					status: "skipped",
					startedAtMs: null,
					finishedAtMs: null,
					step: "needs sudo auth",
				},
			],
			11_000,
			64,
			false,
		);
		expect(frame[0]).toContain("7 hosts");
		expect(frame[1]).toContain("HOST");
		expect(frame[2]).toContain("10s");
		expect(frame[2]!.length).toBeLessThanOrEqual(64);
		expect(frame.some((line) => line.includes("15s"))).toBe(true);
		expect(frame.some((line) => line.includes("needs sudo auth"))).toBe(true);

		let fakeTime = 1000;
		const writer = makeBufferWriter(true, 90);
		const dashboard = new FleetDashboard({
			writer,
			now: () => fakeTime,
			intervalMs: 250,
		});

		dashboard.start([
			{
				host: "agy01",
				status: "waiting",
				startedAtMs: null,
				finishedAtMs: null,
				step: "waiting",
			},
			{
				host: "extra",
				status: "probing",
				startedAtMs: null,
				finishedAtMs: null,
				step: "probing",
			},
		]);
		expect(writer.output).toContain("\x1b[?25l");
		const afterStartLen = writer.output.length;

		// Non-state update within 250ms throttle window should be buffered, not drawn yet.
		fakeTime = 1100;
		dashboard.updateRow("agy01", { step: "→ Step 1" }, false);
		expect(writer.output.length).toBe(afterStartLen);

		// State change forces immediate redraw even inside the throttle window.
		dashboard.updateRow(
			"agy01",
			{ status: "running", startedAtMs: 1100, step: "Building..." },
			true,
		);
		expect(writer.output.length).toBeGreaterThan(afterStartLen);

		// Removing excluded row triggers immediate redraw with erase-below sequence.
		dashboard.removeRow("extra");
		expect(writer.output).toContain("\x1b[0J");

		// Updating unknown host is a no-op.
		dashboard.updateRow("missing", { step: "nope" }, true);

		dashboard.stop();
		expect(writer.output).toContain("\x1b[?25h");
		// Second stop/restoreCursor is idempotent.
		const finalLen = writer.output.length;
		dashboard.stop();
		expect(writer.output.length).toBe(finalLen);
	});
});

describe("computeFleetExitCode and concurrency helper", () => {
	test("computeFleetExitCode returns 0, 1, or 130 per spec", () => {
		expect(
			computeFleetExitCode({
				interrupted: false,
				readyCount: 4,
				failedCount: 0,
				skippedCount: 0,
			}),
		).toBe(0);
		expect(
			computeFleetExitCode({
				interrupted: false,
				readyCount: 4,
				failedCount: 1,
				skippedCount: 0,
			}),
		).toBe(1);
		expect(
			computeFleetExitCode({
				interrupted: false,
				readyCount: 3,
				failedCount: 0,
				skippedCount: 1,
			}),
		).toBe(1);
		expect(
			computeFleetExitCode({
				interrupted: false,
				readyCount: 0,
				failedCount: 0,
				skippedCount: 0,
			}),
		).toBe(1);
		expect(
			computeFleetExitCode({
				interrupted: true,
				readyCount: 4,
				failedCount: 0,
				skippedCount: 0,
			}),
		).toBe(130);
	});

	test("runWithConcurrency respects cap and stops early when signaled", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		const visited: number[] = [];
		await runWithConcurrency(
			[1, 2, 3, 4, 5],
			2,
			async (item) => {
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await Bun.sleep(10);
				visited.push(item);
				inFlight--;
			},
		);
		expect(maxInFlight).toBe(2);
		expect(visited.toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
	});
});

describe("runFleetRebuild orchestration with fake processes", () => {
	test("dry-run discovers, probes, prints plan without rebuilding or creating logs", async () => {
		const writer = makeBufferWriter(false);
		let spawnCalled = false;

		const summary = await runFleetRebuild(
			{ dryRun: true },
			{
				stdout: writer,
				execCapture: async (spec) => {
					if (spec.argv[0] === "tailscale") {
						return {
							exitCode: 0,
							stdout: FIXTURE_TAILSCALE_JSON,
							stderr: "",
							timedOut: false,
						};
					}
					const host = spec.argv[6]!;
					if (host === "unrelated-linux") {
						return {
							exitCode: 255,
							stdout: "",
							stderr: "Connection timed out",
							timedOut: false,
						};
					}
					return makeProbeOk(
						host === "agy01"
							? "/home/tester/.local/bin/dot"
							: "/Users/tester/.local/bin/dot",
					);
				},
				spawnProcess: () => {
					spawnCalled = true;
					return makeFakeProcess({});
				},
			},
		);

		expect(spawnCalled).toBe(false);
		expect(summary.mode).toBe("dry-run");
		expect(summary.exitCode).toBe(0);
		expect(summary.logDir).toBeNull();
		expect(summary.summary).toEqual({
			ready: 4,
			ok: 0,
			failed: 0,
			skipped: 0,
			excluded: 1,
		});
		expect(summary.hosts.map((h) => h.host)).toEqual([
			"agy01",
			"mini01",
			"mini02",
			"mini03",
		]);
		expect(summary.excluded[0]).toMatchObject({
			host: "unrelated-linux",
			probeKind: "ssh_failed",
		});
		expect(writer.output).toContain("Fleet rebuild plan (dry run)");
		expect(writer.output).toContain("4 ready, 0 skipped, 1 excluded");
	});

	test("dry-run --json outputs clean JSON and exits 1 when a host needs sudo auth", async () => {
		const writer = makeBufferWriter(true);
		const summary = await runFleetRebuild(
			{ dryRun: true, json: true },
			{
				stdout: writer,
				execCapture: async (spec) => {
					if (spec.argv[0] === "tailscale") {
						return {
							exitCode: 0,
							stdout: FIXTURE_TAILSCALE_JSON,
							stderr: "",
							timedOut: false,
						};
					}
					const host = spec.argv[6]!;
					if (host === "unrelated-linux") {
						return {
							exitCode: 0,
							stdout: "DOT_MISSING\nSUDO_MISSING\n",
							stderr: "",
							timedOut: false,
						};
					}
					if (host === "mini02") {
						return makeProbeSudoMissing("/Users/tester/.local/bin/dot");
					}
					return makeProbeOk("/Users/tester/.local/bin/dot");
				},
			},
		);

		const parsed = JSON.parse(writer.output) as FleetRebuildSummary;
		expect(parsed.mode).toBe("dry-run");
		expect(parsed.exitCode).toBe(1);
		expect(summary.summary.ready).toBe(3);
		expect(summary.summary.skipped).toBe(1);
		expect(parsed.hosts.find((h) => h.host === "mini02")).toMatchObject({
			status: "skipped",
			reason: "needs sudo auth",
		});
	});

	test("full TTY dashboard run succeeds, strips ANSI, ignores pnpm progress, and writes merged logs in temp dir", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "fleet-test-"));
		try {
			const writer = makeBufferWriter(true, 100);
			const spawnedSpecs: ProcessCommandSpec[] = [];

			const summary = await runFleetRebuild(
				{ concurrency: 4 },
				{
					stdout: writer,
					homeDir: tempDir,
					logDir: join(tempDir, "run-logs"),
					dashboardIntervalMs: 50,
					execCapture: async (spec) => {
						if (spec.argv[0] === "tailscale") {
							return {
								exitCode: 0,
								stdout: FIXTURE_TAILSCALE_JSON,
								stderr: "",
								timedOut: false,
							};
						}
						const host = spec.argv[6]!;
						if (host === "unrelated-linux") {
							return {
								exitCode: 0,
								stdout: "DOT_MISSING\nSUDO_OK\n",
								stderr: "",
								timedOut: false,
							};
						}
						return makeProbeOk(
							host === "agy01"
								? "/home/tester/.local/bin/dot"
								: "/Users/tester/.local/bin/dot",
						);
					},
					spawnProcess: (spec) => {
						spawnedSpecs.push(spec);
						return makeFakeProcess({
							stdoutChunks: [
								"\x1b[1;36m==>\x1b[0m Rebuilding system configuration\n",
								"Progress: resolved 200, reused 198, downloaded 2\n",
								"Building configuration...\n",
								"Activating configuration...\n",
								"\x1b[0;32m✓\x1b[0m System rebuilt\n",
							],
							stderrChunks: ["→ stderr diagnostic line\n"],
							exitCode: 0,
							delayMs: 15,
						});
					},
				},
			);

			expect(summary.exitCode).toBe(0);
			expect(summary.summary).toEqual({
				ready: 4,
				ok: 4,
				failed: 0,
				skipped: 0,
				excluded: 1,
			});
			expect(spawnedSpecs).toHaveLength(4);
			for (const spec of spawnedSpecs) {
				expect(spec.argv[0]).toBe("ssh");
				expect(spec.stdin).toBe(REBUILD_SCRIPT);
			}

			// Verify merged stdout+stderr logs were written with 0600 mode.
			for (const hostResult of summary.hosts) {
				expect(hostResult.status).toBe("ok");
				expect(hostResult.logPath).toBe(
					join(tempDir, "run-logs", `${hostResult.host}.log`),
				);
				const content = await readFile(hostResult.logPath!, "utf8");
				expect(content).toContain(`=== dot fleet rebuild (${hostResult.host})`);
				expect(content).toContain("Rebuilding system configuration");
				expect(content).toContain("Progress: resolved 200");
				expect(content).toContain("→ stderr diagnostic line");
				expect(content).toContain("=== exit 0 (ok)");
				const info = await stat(hostResult.logPath!);
				expect(info.mode & 0o777).toBe(0o600);
			}

			// Dashboard hid and restored the cursor and rendered the final summary.
			expect(writer.output).toContain("\x1b[?25l");
			expect(writer.output).toContain("\x1b[?25h");
			expect(writer.output).toContain("Fleet rebuild summary");
			expect(writer.output).toContain("4 succeeded, 0 failed, 0 skipped");
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	test("handles failure, sudo skipped host, non-TTY plain prefixed output, and exit code 1", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "fleet-plain-"));
		try {
			const writer = makeBufferWriter(false);

			const summary = await runFleetRebuild(
				{ hosts: ["agy01", "mini01", "mini02", "unrelated-linux"] },
				{
					stdout: writer,
					homeDir: tempDir,
					logDir: join(tempDir, "logs"),
					execCapture: async (spec) => {
						if (spec.argv[0] === "tailscale") {
							return {
								exitCode: 0,
								stdout: FIXTURE_TAILSCALE_JSON,
								stderr: "",
								timedOut: false,
							};
						}
						const host = spec.argv[6]!;
						if (host === "mini02") {
							return makeProbeSudoMissing("/Users/tester/.local/bin/dot");
						}
						if (host === "unrelated-linux") {
							return {
								exitCode: 0,
								stdout: "DOT_MISSING\nSUDO_OK\n",
								stderr: "",
								timedOut: false,
							};
						}
						return makeProbeOk("/Users/tester/.local/bin/dot");
					},
					spawnProcess: (spec) => {
						const host = spec.argv[10]!;
						if (host === "mini01") {
							return makeFakeProcess({
								stdoutChunks: ["==> Rebuilding system configuration\n"],
								stderrChunks: ["error: builder for '/nix/store/x.drv' failed\n"],
								exitCode: 1,
							});
						}
						return makeFakeProcess({
							stdoutChunks: ["==> Rebuilding\n", "✓ Complete\n"],
							exitCode: 0,
						});
					},
				},
			);

			expect(summary.exitCode).toBe(1);
			expect(summary.summary).toEqual({
				ready: 2,
				ok: 1,
				failed: 1,
				skipped: 2,
				excluded: 0,
			});

			const failedHost = summary.hosts.find((h) => h.host === "mini01");
			expect(failedHost).toMatchObject({
				status: "failed",
				exitCode: 1,
				lastError: "error: builder for '/nix/store/x.drv' failed",
			});

			// Explicit --host against DOT_MISSING is skipped (not silently excluded).
			const skippedUnrelated = summary.hosts.find(
				(h) => h.host === "unrelated-linux",
			);
			expect(skippedUnrelated).toMatchObject({
				status: "skipped",
				reason: "dot not installed",
				logPath: null,
			});

			// Non-TTY prints plain [host] prefixed lines and no cursor control escapes.
			expect(writer.output).not.toContain("\x1b[?25l");
			expect(writer.output).toContain("[agy01] ✓ Complete\n");
			expect(writer.output).toContain(
				"[mini01] error: builder for '/nix/store/x.drv' failed\n",
			);
			expect(writer.output).toContain("[mini02] skipped: needs sudo auth\n");
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	test("per-host timeout sends SIGTERM then SIGKILL after grace period", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "fleet-timeout-"));
		try {
			const signalsSent: Array<"SIGTERM" | "SIGKILL"> = [];
			const writer = makeBufferWriter(false);

			const summary = await runFleetRebuild(
				{ hosts: ["agy01"], timeoutMs: 35, plain: true },
				{
					stdout: writer,
					homeDir: tempDir,
					logDir: join(tempDir, "logs"),
					killGraceMs: 25,
					execCapture: async (spec) => {
						if (spec.argv[0] === "tailscale") {
							return {
								exitCode: 0,
								stdout: FIXTURE_TAILSCALE_JSON,
								stderr: "",
								timedOut: false,
							};
						}
						return makeProbeOk("/home/tester/.local/bin/dot");
					},
					spawnProcess: () =>
						makeFakeProcess({
							stdoutChunks: ["==> Building configuration...\n"],
							hangUntilSignal: "SIGKILL",
							onKill: (sig) => signalsSent.push(sig),
						}),
				},
			);

			expect(signalsSent).toEqual(["SIGTERM", "SIGKILL"]);
			expect(summary.exitCode).toBe(1);
			expect(summary.hosts[0]).toMatchObject({
				host: "agy01",
				status: "failed",
				timedOut: true,
			});
			expect(summary.hosts[0]?.reason).toContain("timed out");
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	test("enforces rebuild concurrency cap independently of probe concurrency", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "fleet-conc-"));
		try {
			let probeInFlight = 0;
			let maxProbeInFlight = 0;
			let runInFlight = 0;
			let maxRunInFlight = 0;

			const summary = await runFleetRebuild(
				{ concurrency: 2, json: true },
				{
					stdout: makeBufferWriter(false),
					homeDir: tempDir,
					logDir: join(tempDir, "logs"),
					probeConcurrency: 4,
					execCapture: async (spec) => {
						if (spec.argv[0] === "tailscale") {
							return {
								exitCode: 0,
								stdout: FIXTURE_TAILSCALE_JSON,
								stderr: "",
								timedOut: false,
							};
						}
						probeInFlight++;
						maxProbeInFlight = Math.max(maxProbeInFlight, probeInFlight);
						await Bun.sleep(15);
						probeInFlight--;
						const host = spec.argv[6]!;
						if (host === "unrelated-linux") {
							return {
								exitCode: 0,
								stdout: "DOT_MISSING\nSUDO_OK\n",
								stderr: "",
								timedOut: false,
							};
						}
						return makeProbeOk("/Users/tester/.local/bin/dot");
					},
					spawnProcess: () => {
						runInFlight++;
						maxRunInFlight = Math.max(maxRunInFlight, runInFlight);
						const proc = makeFakeProcess({
							stdoutChunks: ["✓ ok\n"],
							delayMs: 25,
						});
						void proc.exited.then(() => {
							runInFlight--;
						});
						return proc;
					},
				},
			);

			expect(summary.exitCode).toBe(0);
			expect(maxProbeInFlight).toBeGreaterThanOrEqual(3);
			expect(maxRunInFlight).toBe(2);
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	test("interrupt kills active ssh children, marks queued hosts skipped, restores cursor, and exits 130", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "fleet-int-"));
		try {
			const abortController = new AbortController();
			const writer = makeBufferWriter(true, 100);
			const killedHosts: string[] = [];
			let startedRuns = 0;

			const summary = await runFleetRebuild(
				{ concurrency: 2 },
				{
					stdout: writer,
					homeDir: tempDir,
					logDir: join(tempDir, "logs"),
					killGraceMs: 20,
					signal: abortController.signal,
					execCapture: async (spec) => {
						if (spec.argv[0] === "tailscale") {
							return {
								exitCode: 0,
								stdout: FIXTURE_TAILSCALE_JSON,
								stderr: "",
								timedOut: false,
							};
						}
						const host = spec.argv[6]!;
						if (host === "unrelated-linux") {
							return {
								exitCode: 0,
								stdout: "DOT_MISSING\nSUDO_OK\n",
								stderr: "",
								timedOut: false,
							};
						}
						return makeProbeOk("/Users/tester/.local/bin/dot");
					},
					spawnProcess: (spec) => {
						const host = spec.argv[10]!;
						startedRuns++;
						if (startedRuns === 2) {
							setTimeout(() => abortController.abort(), 15);
						}
						return makeFakeProcess({
							stdoutChunks: ["==> Building...\n"],
							hangUntilSignal: "SIGTERM",
							onKill: () => killedHosts.push(host),
						});
					},
				},
			);

			expect(summary.exitCode).toBe(130);
			expect(summary.interrupted).toBe(true);
			expect(killedHosts).toHaveLength(2);
			expect(summary.summary.failed).toBe(2);
			expect(summary.summary.skipped).toBe(2);
			expect(writer.output).toContain("\x1b[?25h");
			expect(writer.output).toContain("Fleet rebuild summary (interrupted)");
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	test("--include-self runs local probe and local rebuild without SSH, and --json writes valid JSON", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "fleet-self-"));
		try {
			const writer = makeBufferWriter(true);
			const probeArgvs: string[][] = [];
			const rebuildArgvs: string[][] = [];

			const summary = await runFleetRebuild(
				{ includeSelf: true, hosts: ["workstation", "agy01"], json: true },
				{
					stdout: writer,
					homeDir: tempDir,
					logDir: join(tempDir, "logs"),
					execCapture: async (spec) => {
						if (spec.argv[0] === "tailscale") {
							return {
								exitCode: 0,
								stdout: FIXTURE_TAILSCALE_JSON,
								stderr: "",
								timedOut: false,
							};
						}
						probeArgvs.push(spec.argv);
						return makeProbeOk("/Users/tester/.local/bin/dot");
					},
					spawnProcess: (spec) => {
						rebuildArgvs.push(spec.argv);
						return makeFakeProcess({
							stdoutChunks: ["✓ Rebuilt\n"],
							exitCode: 0,
						});
					},
				},
			);

			expect(summary.exitCode).toBe(0);
			expect(probeArgvs.some((argv) => argv[0] === "/bin/sh")).toBe(true);
			expect(probeArgvs.some((argv) => argv[0] === "ssh")).toBe(true);
			expect(
				rebuildArgvs.some(
					(argv) =>
						argv[0] === "/Users/tester/.local/bin/dot" &&
						argv[1] === "rebuild" &&
						argv[2] === "--latest",
				),
			).toBe(true);
			expect(rebuildArgvs.some((argv) => argv[0] === "ssh")).toBe(true);

			const parsed = JSON.parse(writer.output) as FleetRebuildSummary;
			expect(parsed.exitCode).toBe(0);
			expect(parsed.hosts).toHaveLength(2);
			expect(parsed.hosts.every((h) => h.logPath !== null)).toBe(true);
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	test("handles empty fleet, spawn exceptions, and invalid timeout", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "fleet-edge-"));
		try {
			await expect(runFleetRebuild({ timeoutMs: 0 })).rejects.toThrow(
				/Timeout must be greater than zero/,
			);

			// Empty fleet (no dot hosts)
			const emptyWriter = makeBufferWriter(false);
			const emptySummary = await runFleetRebuild(
				{},
				{
					stdout: emptyWriter,
					execCapture: async () => ({
						exitCode: 0,
						stdout: JSON.stringify({ BackendState: "Running", Peer: {} }),
						stderr: "",
						timedOut: false,
					}),
				},
			);
			expect(emptySummary.exitCode).toBe(1);
			expect(emptyWriter.output).toContain(
				"No online Tailscale machines running dot were found.",
			);
			expect(formatDryRunPlan(emptySummary, true)).toContain(
				"No online Tailscale machines running dot were found.",
			);
			expect(formatFinalSummary(emptySummary, tempDir, true)).toContain(
				"No online Tailscale machines running dot were found.",
			);

			// Spawn exception caught cleanly and written to host log
			const errWriter = makeBufferWriter(false);
			const errSummary = await runFleetRebuild(
				{ hosts: ["agy01"], plain: true },
				{
					stdout: errWriter,
					homeDir: tempDir,
					logDir: join(tempDir, "err-logs"),
					execCapture: async (spec) => {
						if (spec.argv[0] === "tailscale") {
							return {
								exitCode: 0,
								stdout: FIXTURE_TAILSCALE_JSON,
								stderr: "",
								timedOut: false,
							};
						}
						return makeProbeOk("/home/tester/.local/bin/dot");
					},
					spawnProcess: () => {
						throw new Error("spawn EACCES");
					},
				},
			);
			expect(errSummary.exitCode).toBe(1);
			expect(errSummary.hosts[0]).toMatchObject({
				status: "failed",
				reason: "spawn EACCES",
			});
			expect(errWriter.output).toContain("[agy01] ✗ spawn EACCES");
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});
});

describe("default local process runners (no SSH/tailscale)", () => {
	test("defaultExecCapture captures stdin/stdout/stderr, timeouts, aborts, and ENOENT", async () => {
		const ok = await defaultExecCapture({
			argv: ["/bin/sh", "-s"],
			stdin: "echo hello-out; echo hello-err >&2\n",
		});
		expect(ok.exitCode).toBe(0);
		expect(ok.stdout.trim()).toBe("hello-out");
		expect(ok.stderr.trim()).toBe("hello-err");
		expect(ok.timedOut).toBe(false);

		const timedOut = await defaultExecCapture(
			{ argv: ["/bin/sh", "-c", "sleep 5"] },
			{ timeoutMs: 40 },
		);
		expect(timedOut.timedOut).toBe(true);

		// A TERM-resistant grandchild must not outlive the timeout and keep the
		// pipes open. The process-group kill plus bounded drain makes this
		// deterministic on Linux (dash forks) and macOS.
		const stubborn = await defaultExecCapture(
			{ argv: ["/bin/sh", "-c", "trap '' TERM; (sleep 5) & wait"] },
			{ timeoutMs: 40 },
		);
		expect(stubborn.timedOut).toBe(true);

		const aborted = new AbortController();
		aborted.abort();
		const abortedRes = await defaultExecCapture(
			{ argv: ["/bin/sh", "-c", "echo nope"] },
			{ signal: aborted.signal },
		);
		expect(abortedRes.exitCode).toBe(130);

		const missing = await defaultExecCapture({
			argv: ["/nonexistent-fleet-test-binary"],
		});
		expect(missing.spawnError).toBeDefined();
	});

	test("defaultSpawnProcess streams stdout/stderr and supports kill()", async () => {
		const proc = defaultSpawnProcess({
			argv: ["/bin/sh", "-s"],
			stdin: "echo line-1; echo err-1 >&2\n",
		});
		const [code, out, err] = await Promise.all([
			proc.exited,
			proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
			proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
		]);
		expect(code).toBe(0);
		expect(out.trim()).toBe("line-1");
		expect(err.trim()).toBe("err-1");
		// Calling kill after exit is safe.
		proc.kill("SIGTERM");

		// Verify bytesStream helper as well.
		const sample = await new Response(bytesStream(["a", "b"])).text();
		expect(sample).toBe("ab");
	});
});

/**
 * Fleet orchestration for `dot fleet rebuild`.
 *
 * Discovers online macOS and Linux peers via `tailscale status --json`,
 * probes each candidate over SSH (or locally for `--include-self`) via
 * `/bin/sh -s` to verify `dot` availability and unattended `sudo -n`,
 * then runs `dot rebuild --latest` across ready hosts in parallel with
 * per-host log capture and a live TTY dashboard.
 */

import { createWriteStream } from "node:fs";
import { isAbsolute, join } from "node:path";
import { colors } from "./config.ts";
import { ensureDir } from "./fs.ts";
import { displayPath, homeDir } from "./platform.ts";
import { formatDuration } from "./rebuild_log.ts";

/** Default maximum number of hosts rebuilt simultaneously. */
export const DEFAULT_CONCURRENCY = 4;

/** Default maximum number of candidates probed simultaneously. */
export const DEFAULT_PROBE_CONCURRENCY = 8;

/** Default per-host rebuild timeout (4 hours). */
export const DEFAULT_REBUILD_TIMEOUT_MS = 4 * 60 * 60 * 1000;

/** Default per-host probe timeout (15 seconds). */
export const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

/** Grace period between SIGTERM and SIGKILL when stopping a child process. */
export const INTERRUPT_KILL_GRACE_MS = 5_000;

/** Post-exit grace for draining captured pipes before cancelling them. */
export const STREAM_DRAIN_GRACE_MS = 2_000;

/** Default live dashboard redraw throttle interval. */
export const DEFAULT_DASHBOARD_INTERVAL_MS = 250;

/** Command invoked to query the local Tailscale daemon. */
export const TAILSCALE_STATUS_CMD: readonly string[] = [
	"tailscale",
	"status",
	"--json",
];

/**
 * POSIX `/bin/sh -s` probe script sent over stdin. Works regardless of the
 * remote user's login shell (for example Nushell on macOS minis).
 */
export const PROBE_SCRIPT = [
	'dot_path=""',
	'if [ -x "$HOME/.local/bin/dot" ]; then',
	'  dot_path="$HOME/.local/bin/dot"',
	"else",
	'  dot_path="$(command -v dot 2>/dev/null || true)"',
	"fi",
	'if [ -n "$dot_path" ] && [ -x "$dot_path" ]; then',
	"  printf 'DOT_OK\\nDOT_PATH=%s\\n' \"$dot_path\"",
	"else",
	"  printf 'DOT_MISSING\\n'",
	"fi",
	"if sudo -n true 2>/dev/null; then",
	"  printf 'SUDO_OK\\n'",
	"else",
	"  printf 'SUDO_MISSING\\n'",
	"fi",
].join("\n") + "\n";

/**
 * POSIX `/bin/sh -s <dotPath>` rebuild script sent over stdin. The resolved
 * `dot` path is passed as positional argument `$1`, never interpolated.
 */
export const REBUILD_SCRIPT = 'exec "$1" rebuild --latest\n';

/** Safe hostname pattern: alphanumeric boundaries, no leading dash or shell chars. */
const SAFE_HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;

/**
 * Safe absolute POSIX executable path. Disallows whitespace, quotes, and
 * POSIX/Nushell metacharacters so passing it through `ssh <host> /bin/sh -s <path>`
 * can never trigger shell interpolation on a Nushell or POSIX login shell.
 */
const SAFE_DOT_PATH_RE = /^\/[A-Za-z0-9._/@+-]+$/;

export type SupportedFleetOs = "macos" | "linux";

export interface DiscoveredHost {
	/** Canonical host identifier (SSH target for peers; hostname for self). */
	host: string;
	/** Raw `HostName` reported by Tailscale. */
	hostName: string;
	/** Short MagicDNS label before the first dot, when available. */
	dnsShortName: string;
	/** Normalized `DNSName` without a trailing dot, when available. */
	dnsName: string;
	/** Normalized OS label ("macos" or "linux"). */
	os: SupportedFleetOs;
	/** Raw OS label reported by Tailscale (e.g. "macOS", "linux"). */
	rawOs: string;
	/** True when this entry represents the local machine (`Self`). */
	isSelf: boolean;
	/** ACL tags reported by Tailscale, if any. */
	tags: string[];
}

export interface TailscaleNodeSummary {
	host: string;
	hostName: string;
	dnsShortName: string;
	dnsName: string;
	os: string;
	online: boolean;
	isSelf: boolean;
	tags: string[];
}

export interface TailscaleDiscovery {
	backendState: string | null;
	totalPeers: number;
	allNodes: TailscaleNodeSummary[];
	candidates: DiscoveredHost[];
}

export type ProbeOutcomeKind =
	| "ready"
	| "dot_missing"
	| "sudo_missing"
	| "ssh_failed"
	| "malformed"
	| "invalid_dot_path";

export interface ProbeResult {
	kind: ProbeOutcomeKind;
	dotOk: boolean;
	sudoOk: boolean;
	dotPath: string | null;
	reason: string | null;
}

export interface ProbeHostResult extends ProbeResult {
	host: string;
	os: SupportedFleetOs;
	isSelf: boolean;
	durationMs: number;
}

export type HostStatus =
	| "waiting"
	| "probing"
	| "queued"
	| "running"
	| "ok"
	| "failed"
	| "skipped";

export interface HostRunResult {
	host: string;
	os: SupportedFleetOs;
	isSelf: boolean;
	status: "ready" | "ok" | "failed" | "skipped";
	dotPath: string | null;
	exitCode: number | null;
	durationMs: number;
	logPath: string | null;
	lastStep: string | null;
	lastError: string | null;
	reason: string | null;
	timedOut: boolean;
	interrupted: boolean;
}

export interface ExcludedHostResult {
	host: string;
	os: SupportedFleetOs;
	isSelf: boolean;
	probeKind: ProbeOutcomeKind;
	reason: string;
}

export interface FleetRebuildOptions {
	hosts?: string[];
	includeSelf?: boolean;
	concurrency?: number;
	timeoutMs?: number;
	dryRun?: boolean;
	json?: boolean;
	plain?: boolean;
}

export interface FleetRebuildSummary {
	mode: "dry-run" | "rebuild";
	startedAt: string;
	finishedAt: string;
	durationMs: number;
	interrupted: boolean;
	exitCode: number;
	logDir: string | null;
	options: {
		hosts: string[];
		includeSelf: boolean;
		concurrency: number;
		timeoutMs: number;
		dryRun: boolean;
	};
	discovery: {
		totalPeers: number;
		candidates: DiscoveredHost[];
	};
	probe: ProbeHostResult[];
	hosts: HostRunResult[];
	excluded: ExcludedHostResult[];
	summary: {
		ready: number;
		ok: number;
		failed: number;
		skipped: number;
		excluded: number;
	};
}

export interface ProcessCommandSpec {
	argv: string[];
	stdin?: string;
}

export interface CaptureResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	spawnError?: string;
}

export interface SpawnedProcess {
	stdout: ReadableStream<Uint8Array> | null;
	stderr: ReadableStream<Uint8Array> | null;
	exited: Promise<number>;
	kill(signal?: "SIGTERM" | "SIGKILL"): void;
}

export interface OutputWriter {
	write(chunk: string): void;
	isTTY?: boolean;
	columns?: number;
}

export interface FleetDeps {
	execCapture?: (
		spec: ProcessCommandSpec,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	) => Promise<CaptureResult>;
	spawnProcess?: (spec: ProcessCommandSpec) => SpawnedProcess;
	stdout?: OutputWriter;
	stderr?: Pick<OutputWriter, "write">;
	homeDir?: string;
	logDir?: string;
	now?: () => Date;
	probeConcurrency?: number;
	probeTimeoutMs?: number;
	killGraceMs?: number;
	dashboardIntervalMs?: number;
	signal?: AbortSignal;
	handleSignals?: boolean;
}

/** Parse a positive human duration such as `90s`, `30m`, `4h`, or `1h30m`. */
export function parseDurationMs(raw: string): number {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error(
			'Invalid duration "". Use values like 90s, 30m, 4h, or 1h30m.',
		);
	}

	const tokenRe = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gi;
	let totalMs = 0;
	let matchedLength = 0;
	let match: RegExpExecArray | null;

	while ((match = tokenRe.exec(trimmed)) !== null) {
		if (match.index !== matchedLength) {
			const gap = trimmed.slice(matchedLength, match.index);
			if (gap.trim().length > 0) {
				throw new Error(
					`Invalid duration "${raw}". Use values like 90s, 30m, 4h, or 1h30m.`,
				);
			}
		}

		const amount = Number(match[1]);
		const unit = match[2]!.toLowerCase();
		if (!Number.isFinite(amount) || amount < 0) {
			throw new Error(
				`Invalid duration "${raw}". Use values like 90s, 30m, 4h, or 1h30m.`,
			);
		}

		switch (unit) {
			case "ms":
				totalMs += amount;
				break;
			case "s":
				totalMs += amount * 1000;
				break;
			case "m":
				totalMs += amount * 60 * 1000;
				break;
			case "h":
				totalMs += amount * 60 * 60 * 1000;
				break;
			case "d":
				totalMs += amount * 24 * 60 * 60 * 1000;
				break;
		}
		matchedLength = tokenRe.lastIndex;
	}

	if (matchedLength === 0 || trimmed.slice(matchedLength).trim().length > 0) {
		throw new Error(
			`Invalid duration "${raw}". Use values like 90s, 30m, 4h, or 1h30m.`,
		);
	}

	const rounded = Math.round(totalMs);
	if (rounded <= 0) {
		throw new Error(`Duration must be greater than zero (got "${raw}").`);
	}
	return rounded;
}

/** Validate `--concurrency` as a positive integer. */
export function validateConcurrency(value: number): number {
	if (!Number.isInteger(value) || value < 1) {
		throw new Error(
			`Invalid concurrency "${value}". Must be an integer >= 1.`,
		);
	}
	return value;
}

/** Validate a hostname is safe to pass as an SSH argv target and log filename. */
export function isSafeHostname(host: string): boolean {
	return SAFE_HOSTNAME_RE.test(host) && !host.includes("..");
}

/** Assert a hostname is safe and, when provided, present in the discovered set. */
export function assertValidHost(
	host: string,
	allowedHosts?: ReadonlySet<string>,
): void {
	if (!isSafeHostname(host)) {
		throw new Error(`Unsafe hostname rejected: "${host}"`);
	}
	if (allowedHosts && !allowedHosts.has(host)) {
		throw new Error(`Host "${host}" is not in the discovered Tailscale set.`);
	}
}

/** Validate an absolute executable path returned by a host probe. */
export function isValidDotPath(dotPath: string): boolean {
	if (!dotPath || !isAbsolute(dotPath) || !dotPath.startsWith("/")) {
		return false;
	}
	if (!SAFE_DOT_PATH_RE.test(dotPath)) return false;
	if (dotPath.split("/").includes("..")) return false;
	return true;
}

/** Assert a probed `dot` executable path is absolute and shell-safe. */
export function assertValidDotPath(dotPath: string): void {
	if (!isValidDotPath(dotPath)) {
		throw new Error(`Invalid dot executable path: "${dotPath}"`);
	}
}

/** Build the SSH argv + stdin script to probe a discovered remote peer. */
export function buildSshProbeCommand(
	host: string,
	allowedHosts?: ReadonlySet<string>,
): ProcessCommandSpec {
	assertValidHost(host, allowedHosts);
	return {
		argv: [
			"ssh",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=5",
			"--",
			host,
			"/bin/sh",
			"-s",
		],
		stdin: PROBE_SCRIPT,
	};
}

/** Build the local `/bin/sh -s` command to probe `--include-self`. */
export function buildLocalProbeCommand(): ProcessCommandSpec {
	return {
		argv: ["/bin/sh", "-s"],
		stdin: PROBE_SCRIPT,
	};
}

/**
 * Build the SSH argv + stdin script to run `dot rebuild --latest` on a ready
 * remote peer. `dotPath` is passed as argv (`$1`), never interpolated into the
 * shell script.
 */
export function buildSshRebuildCommand(
	host: string,
	dotPath: string,
	allowedHosts?: ReadonlySet<string>,
): ProcessCommandSpec {
	assertValidHost(host, allowedHosts);
	assertValidDotPath(dotPath);
	return {
		argv: [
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
			host,
			"/bin/sh",
			"-s",
			dotPath,
		],
		stdin: REBUILD_SCRIPT,
	};
}

/** Which read-only or converging `dot projects` action to run on a peer. */
export type ProjectsRemoteMode = "status" | "sync";

/**
 * POSIX `/bin/sh -s <dotPath>` scripts for remote `dot projects` queries.
 *
 * `--json` keeps remote output machine-readable across SSH. `sync` always
 * applies because `dot projects sync --fleet` is the converge action; the
 * local dry run never reaches a peer.
 */
export const PROJECTS_REMOTE_SCRIPTS: Record<ProjectsRemoteMode, string> = {
	status: 'exec "$1" projects status --json\n',
	sync: 'exec "$1" projects sync --apply --json\n',
};

/** Build the SSH argv + stdin script to run `dot projects` on a peer. */
export function buildSshProjectsCommand(
	host: string,
	dotPath: string,
	mode: ProjectsRemoteMode,
	allowedHosts?: ReadonlySet<string>,
): ProcessCommandSpec {
	assertValidHost(host, allowedHosts);
	assertValidDotPath(dotPath);
	return {
		argv: [
			"ssh",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=5",
			"--",
			host,
			"/bin/sh",
			"-s",
			dotPath,
		],
		stdin: PROJECTS_REMOTE_SCRIPTS[mode],
	};
}

/** Build the local command to run `dot rebuild --latest` on self. */
export function buildLocalRebuildCommand(dotPath: string): ProcessCommandSpec {
	assertValidDotPath(dotPath);
	return {
		argv: [dotPath, "rebuild", "--latest"],
	};
}

/** Format a run timestamp directory name (`YYYYMMDD-HHMMSS`) in local time. */
export function formatRunTimestamp(date: Date = new Date()): string {
	const y = date.getFullYear();
	const m = String(date.getMonth() + 1).padStart(2, "0");
	const d = String(date.getDate()).padStart(2, "0");
	const hh = String(date.getHours()).padStart(2, "0");
	const mm = String(date.getMinutes()).padStart(2, "0");
	const ss = String(date.getSeconds()).padStart(2, "0");
	return `${y}${m}${d}-${hh}${mm}${ss}`;
}

/** Directory holding per-host logs for one fleet rebuild invocation. */
export function fleetRunLogDir(
	home: string = homeDir(),
	now: Date = new Date(),
): string {
	return join(home, ".local/state/dotfiles/fleet", formatRunTimestamp(now));
}

/** Per-host log path inside a fleet run log directory. */
export function fleetHostLogPath(runLogDir: string, host: string): string {
	assertValidHost(host);
	return join(runLogDir, `${host}.log`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeDnsName(value: unknown): {
	dnsName: string;
	dnsShortName: string;
} {
	if (typeof value !== "string") return { dnsName: "", dnsShortName: "" };
	const trimmed = value.trim().replace(/\.+$/, "");
	if (!trimmed) return { dnsName: "", dnsShortName: "" };
	const firstLabel = trimmed.split(".")[0] ?? "";
	return { dnsName: trimmed, dnsShortName: firstLabel };
}

function normalizeSupportedOs(rawOs: string): SupportedFleetOs | null {
	const lower = rawOs.trim().toLowerCase();
	if (lower === "macos" || lower === "darwin") return "macos";
	if (lower === "linux") return "linux";
	return null;
}

function parseNode(
	raw: unknown,
	isSelf: boolean,
): TailscaleNodeSummary | null {
	if (!isRecord(raw)) return null;
	const hostName = typeof raw.HostName === "string" ? raw.HostName.trim() : "";
	const { dnsName, dnsShortName } = normalizeDnsName(raw.DNSName);
	const os = typeof raw.OS === "string" ? raw.OS.trim() : "";
	const online = raw.Online === true;
	const tags = Array.isArray(raw.Tags)
		? raw.Tags.filter((tag): tag is string => typeof tag === "string")
		: [];

	// Prefer HostName for the local machine (e.g. "bring-the-heat-yo") and
	// MagicDNS short label for peers (matches Tailscale DNS & SSH aliases),
	// falling back cleanly when either is empty or generic.
	const preferred = isSelf
		? (isSafeHostname(hostName) ? hostName : dnsShortName)
		: (isSafeHostname(dnsShortName)
			? dnsShortName
			: (isSafeHostname(hostName) && hostName.toLowerCase() !== "localhost"
				? hostName
				: ""));

	return {
		host: preferred,
		hostName,
		dnsShortName,
		dnsName,
		os,
		online,
		isSelf,
		tags,
	};
}

/**
 * Parse `tailscale status --json` output into online macOS/Linux candidates.
 * Throws a descriptive error if the payload is malformed or Tailscale is not
 * running.
 */
export function parseTailscaleStatus(
	rawJson: string,
	options: { includeSelf?: boolean } = {},
): TailscaleDiscovery {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch (error) {
		throw new Error(
			`Failed to parse \`tailscale status --json\` output: ${errorMessage(error)}`,
			{ cause: error },
		);
	}

	if (!isRecord(parsed)) {
		throw new Error("Unexpected `tailscale status --json` output (not an object).");
	}

	const backendState = typeof parsed.BackendState === "string"
		? parsed.BackendState
		: null;
	if (backendState !== null && backendState !== "Running") {
		throw new Error(
			`Tailscale is not running (state: ${backendState}). Start Tailscale and try again.`,
		);
	}

	const allNodes: TailscaleNodeSummary[] = [];
	if (parsed.Self !== undefined && parsed.Self !== null) {
		const selfNode = parseNode(parsed.Self, true);
		if (selfNode) allNodes.push(selfNode);
	}

	const rawPeers: unknown[] = [];
	if (Array.isArray(parsed.Peer)) {
		rawPeers.push(...parsed.Peer);
	} else if (isRecord(parsed.Peer)) {
		rawPeers.push(...Object.values(parsed.Peer));
	}

	for (const rawPeer of rawPeers) {
		const peerNode = parseNode(rawPeer, false);
		if (peerNode) allNodes.push(peerNode);
	}

	const includeSelf = options.includeSelf === true;
	const seen = new Set<string>();
	const candidates: DiscoveredHost[] = [];

	for (const node of allNodes) {
		if (node.isSelf && !includeSelf) continue;
		if (!node.online) continue;
		const os = normalizeSupportedOs(node.os);
		if (!os) continue;
		if (!node.host || !isSafeHostname(node.host)) continue;

		const key = node.host.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);

		candidates.push({
			host: node.host,
			hostName: node.hostName,
			dnsShortName: node.dnsShortName,
			dnsName: node.dnsName,
			os,
			rawOs: node.os,
			isSelf: node.isSelf,
			tags: node.tags,
		});
	}

	candidates.sort((a, b) => a.host.localeCompare(b.host));

	return {
		backendState,
		totalPeers: rawPeers.length,
		allNodes,
		candidates,
	};
}

function matchesNodeName(
	node: {
		host: string;
		hostName: string;
		dnsShortName: string;
		dnsName: string;
	},
	queryLower: string,
): boolean {
	return (
		node.host.toLowerCase() === queryLower ||
		node.hostName.toLowerCase() === queryLower ||
		node.dnsShortName.toLowerCase() === queryLower ||
		node.dnsName.toLowerCase() === queryLower
	);
}

/**
 * Apply repeatable `--host <name>` filtering against discovered candidates.
 * Throws if any requested host was not discovered (with context when the host
 * is self, offline, or an unsupported OS).
 */
export function filterDiscoveredHosts(
	discovery: TailscaleDiscovery,
	requestedHosts: readonly string[],
	options: { includeSelf?: boolean } = {},
): DiscoveredHost[] {
	const cleaned = requestedHosts
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	if (cleaned.length === 0) return [...discovery.candidates];

	const selected: DiscoveredHost[] = [];
	const seenHosts = new Set<string>();

	for (const requested of cleaned) {
		const lower = requested.toLowerCase();
		const match = discovery.candidates.find((candidate) =>
			matchesNodeName(candidate, lower)
		);
		if (!match) {
			const other = discovery.allNodes.find((node) =>
				matchesNodeName(node, lower)
			);
			if (other?.isSelf && !options.includeSelf) {
				throw new Error(
					`Requested host "${requested}" is the local machine; pass --include-self to include it.`,
				);
			}
			if (other && !other.online) {
				throw new Error(
					`Requested host "${requested}" is offline in Tailscale.`,
				);
			}
			if (other && !normalizeSupportedOs(other.os)) {
				throw new Error(
					`Requested host "${requested}" runs unsupported OS "${other.os || "unknown"}" (only macOS and Linux are supported).`,
				);
			}
			const available = discovery.candidates.map((c) => c.host).join(", ");
			throw new Error(
				`Requested host "${requested}" was not found among online macOS/Linux Tailscale peers${
					available ? ` (discovered: ${available})` : " (none discovered)"
				}.`,
			);
		}

		if (!seenHosts.has(match.host)) {
			seenHosts.add(match.host);
			selected.push(match);
		}
	}

	return selected;
}

/** Redact IPv4/IPv6 literals from SSH diagnostic lines before display. */
function redactIpAddresses(text: string): string {
	return text
		.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>")
		.replace(/\b(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}\b/g, "<ip>");
}

/** Produce a concise, IP-free summary of an SSH probe failure. */
export function summarizeSshError(stderr: string, exitCode: number): string {
	const clean = stripAnsi(stderr).trim();
	if (/operation timed out|connection timed out/i.test(clean)) {
		return "SSH connection timed out";
	}
	if (/connection refused/i.test(clean)) {
		return "SSH connection refused";
	}
	if (/permission denied/i.test(clean)) {
		return "SSH authentication failed";
	}
	if (/host key verification failed/i.test(clean)) {
		return "SSH host key verification failed";
	}
	if (/could not resolve hostname/i.test(clean)) {
		return "SSH could not resolve hostname";
	}
	if (/no route to host|network is unreachable/i.test(clean)) {
		return "SSH host unreachable";
	}
	const firstLine = clean
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (firstLine) {
		return redactIpAddresses(firstLine);
	}
	return `SSH probe failed (exit ${exitCode})`;
}

/** Parse the output of the `/bin/sh -s` host probe. */
export function parseProbeOutput(capture: CaptureResult): ProbeResult {
	if (capture.spawnError) {
		return {
			kind: "ssh_failed",
			dotOk: false,
			sudoOk: false,
			dotPath: null,
			reason: capture.spawnError,
		};
	}
	if (capture.timedOut) {
		return {
			kind: "ssh_failed",
			dotOk: false,
			sudoOk: false,
			dotPath: null,
			reason: "probe timed out",
		};
	}
	if (capture.exitCode !== 0) {
		return {
			kind: "ssh_failed",
			dotOk: false,
			sudoOk: false,
			dotPath: null,
			reason: summarizeSshError(capture.stderr, capture.exitCode),
		};
	}

	const lines = stripAnsi(capture.stdout)
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);

	let hasDotOk = false;
	let hasDotMissing = false;
	let hasSudoOk = false;
	let hasSudoMissing = false;
	let rawDotPath: string | null = null;

	for (const line of lines) {
		if (line === "DOT_OK") hasDotOk = true;
		else if (line === "DOT_MISSING") hasDotMissing = true;
		else if (line === "SUDO_OK") hasSudoOk = true;
		else if (line === "SUDO_MISSING") hasSudoMissing = true;
		else if (line.startsWith("DOT_PATH=")) {
			rawDotPath = line.slice("DOT_PATH=".length).trim();
		}
	}

	if (hasDotMissing && !hasDotOk) {
		return {
			kind: "dot_missing",
			dotOk: false,
			sudoOk: hasSudoOk && !hasSudoMissing,
			dotPath: null,
			reason: "dot not installed",
		};
	}

	if (!hasDotOk || (hasDotOk && hasDotMissing)) {
		return {
			kind: "malformed",
			dotOk: false,
			sudoOk: false,
			dotPath: null,
			reason: "malformed probe output",
		};
	}

	if (!rawDotPath || !isValidDotPath(rawDotPath)) {
		return {
			kind: "invalid_dot_path",
			dotOk: true,
			sudoOk: hasSudoOk && !hasSudoMissing,
			dotPath: null,
			reason: rawDotPath
				? `invalid dot path returned by probe: ${rawDotPath}`
				: "probe did not return an absolute dot path",
		};
	}

	if (hasSudoMissing && !hasSudoOk) {
		return {
			kind: "sudo_missing",
			dotOk: true,
			sudoOk: false,
			dotPath: rawDotPath,
			reason: "needs sudo auth",
		};
	}

	if (!hasSudoOk || (hasSudoOk && hasSudoMissing)) {
		return {
			kind: "malformed",
			dotOk: true,
			sudoOk: false,
			dotPath: rawDotPath,
			reason: "malformed probe output (missing sudo status)",
		};
	}

	return {
		kind: "ready",
		dotOk: true,
		sudoOk: true,
		dotPath: rawDotPath,
		reason: null,
	};
}

/**
 * Strip ANSI escape sequences (CSI, OSC, and single-byte ESC) from terminal
 * output so logs, plain output, and dashboard rows stay legible.
 */
export function stripAnsi(value: string): string {
	let result = "";
	let index = 0;

	while (index < value.length) {
		const code = value.charCodeAt(index);
		if (code === 27) {
			const next = value[index + 1];
			// CSI sequence: ESC [ ... final byte in 0x40..0x7E
			if (next === "[") {
				index += 2;
				while (index < value.length) {
					const ch = value.charCodeAt(index);
					index++;
					if (ch >= 0x40 && ch <= 0x7e) break;
				}
				continue;
			}
			// OSC sequence: ESC ] ... BEL or ST (ESC \)
			if (next === "]") {
				index += 2;
				while (index < value.length) {
					const ch = value.charCodeAt(index);
					if (ch === 7) {
						index++;
						break;
					}
					if (ch === 27 && value[index + 1] === "\\") {
						index += 2;
						break;
					}
					index++;
				}
				continue;
			}
			// Single-character ESC sequence
			index += next !== undefined ? 2 : 1;
			continue;
		}
		result += value[index];
		index++;
	}

	return result;
}

/** Normalize a raw streamed line for display (resolve `\r`, strip ANSI & control chars). */
export function cleanOutputLine(rawLine: string): string {
	// Take the final non-empty carriage-return overwrite segment, if present.
	const segments = rawLine.split("\r");
	let chosen = "";
	for (let i = segments.length - 1; i >= 0; i--) {
		const candidate = stripAnsi(segments[i]!).trim();
		if (candidate.length > 0) {
			chosen = candidate;
			break;
		}
	}
	// Replace remaining control chars and collapse whitespace runs.
	let normalized = "";
	for (let i = 0; i < chosen.length; i++) {
		const code = chosen.charCodeAt(i);
		normalized += code < 32 || code === 127 ? " " : chosen[i];
	}
	return normalized.replace(/\s+/g, " ").trim();
}

/** Whether a cleaned line is transient pnpm/download progress noise. */
export function isIgnoredProgressLine(cleanLine: string): boolean {
	if (!cleanLine) return true;
	if (/^Progress:\s/i.test(cleanLine)) return true;
	if (/^Packages:\s/i.test(cleanLine)) return true;
	if (/^(?:Downloading|Resolving):?\s/i.test(cleanLine)) return true;
	if (/^[+-]+$/.test(cleanLine)) return true;
	if (/^[⠁-⣿⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏|/\\.\s─━═]+$/.test(cleanLine)) return true;
	return false;
}

/** Whether a cleaned line represents a meaningful rebuild step. */
export function isMeaningfulStepLine(cleanLine: string): boolean {
	if (isIgnoredProgressLine(cleanLine)) return false;
	return (
		cleanLine.startsWith("==>") ||
		cleanLine.startsWith("→") ||
		cleanLine.startsWith("✓") ||
		cleanLine.startsWith("✗") ||
		cleanLine.startsWith("⚠") ||
		/\bBuilding\b/.test(cleanLine) ||
		/\bActivating\b/.test(cleanLine) ||
		/\berror:/i.test(cleanLine)
	);
}

/** Whether a cleaned line indicates a failure/error worth highlighting on exit != 0. */
export function isErrorLine(cleanLine: string): boolean {
	if (isIgnoredProgressLine(cleanLine)) return false;
	return (
		cleanLine.startsWith("✗") ||
		/\berror:/i.test(cleanLine) ||
		/^fatal:/i.test(cleanLine) ||
		/^ERR_PNPM_/i.test(cleanLine) ||
		/^ssh:/i.test(cleanLine) ||
		/\bPermission denied\b/i.test(cleanLine) ||
		/\bConnection (?:refused|closed|timed out|reset)\b/i.test(cleanLine)
	);
}

/** Compute the command exit code from the run outcome. */
export function computeFleetExitCode(params: {
	interrupted: boolean;
	readyCount: number;
	failedCount: number;
	skippedCount: number;
}): number {
	if (params.interrupted) return 130;
	if (params.failedCount > 0 || params.skippedCount > 0) return 1;
	if (params.readyCount === 0) return 1;
	return 0;
}

/** Run `fn` over `items` with at most `concurrency` in-flight workers. */
export async function runWithConcurrency<T>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, index: number) => Promise<void>,
	shouldStop?: () => boolean,
): Promise<void> {
	if (items.length === 0) return;
	const limit = Math.max(1, Math.min(concurrency, items.length));
	let cursor = 0;

	const workers: Promise<void>[] = [];
	for (let i = 0; i < limit; i++) {
		workers.push(
			(async () => {
				while (true) {
					if (shouldStop?.()) return;
					const index = cursor++;
					if (index >= items.length) return;
					await fn(items[index]!, index);
				}
			})(),
		);
	}
	await Promise.all(workers);
}

/** State tracked per visible host row in the live TTY dashboard. */
export interface DashboardRow {
	host: string;
	status: HostStatus;
	startedAtMs: number | null;
	finishedAtMs: number | null;
	step: string;
}

function truncateText(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (text.length <= maxWidth) return text;
	if (maxWidth === 1) return "…";
	return `${text.slice(0, maxWidth - 1)}…`;
}

function colorizeStatus(status: HostStatus, padded: string): string {
	switch (status) {
		case "waiting":
		case "queued":
			return `\x1b[2m${padded}\x1b[0m`;
		case "probing":
			return colors.cyan(padded);
		case "running":
			return colors.bold(colors.blue(padded));
		case "ok":
			return colors.green(padded);
		case "failed":
			return colors.red(padded);
		case "skipped":
			return colors.yellow(padded);
	}
}

/** Render one dashboard frame as an array of single-line strings. */
export function renderDashboardFrame(
	rows: readonly DashboardRow[],
	nowMs: number,
	columns = 100,
	useColor = true,
): string[] {
	const safeCols = Math.max(50, columns);
	const hostWidth = Math.max(
		4,
		...rows.map((row) => row.host.length),
	);
	const statusWidth = 8;
	const elapsedWidth = 10;
	const fixedWidth = hostWidth + statusWidth + elapsedWidth + 6;
	const stepWidth = Math.max(16, safeCols - fixedWidth);

	const counts = {
		running: 0,
		probing: 0,
		ok: 0,
		failed: 0,
		skipped: 0,
	};
	for (const row of rows) {
		if (row.status === "running") counts.running++;
		else if (row.status === "probing") counts.probing++;
		else if (row.status === "ok") counts.ok++;
		else if (row.status === "failed") counts.failed++;
		else if (row.status === "skipped") counts.skipped++;
	}

	const summaryText = truncateText(
		`Fleet rebuild — ${rows.length} host${rows.length === 1 ? "" : "s"} (${counts.running} running, ${counts.ok} ok, ${counts.failed} failed, ${counts.skipped} skipped)`,
		safeCols,
	);
	const headerLine = `${"HOST".padEnd(hostWidth)}  ${
		"STATUS".padEnd(statusWidth)
	}  ${"ELAPSED".padEnd(elapsedWidth)}  ${truncateText("STEP", stepWidth)}`;

	const lines: string[] = [
		useColor ? colors.bold(summaryText) : summaryText,
		useColor ? colors.bold(headerLine) : headerLine,
	];

	for (const row of rows) {
		const elapsedText = row.startedAtMs === null
			? "--"
			: formatDuration((row.finishedAtMs ?? nowMs) - row.startedAtMs);
		const paddedStatus = row.status.padEnd(statusWidth);
		const renderedStatus = useColor
			? colorizeStatus(row.status, paddedStatus)
			: paddedStatus;
		const stepText = truncateText(row.step || "--", stepWidth);
		lines.push(
			`${row.host.padEnd(hostWidth)}  ${renderedStatus}  ${
				elapsedText.padEnd(elapsedWidth)
			}  ${stepText}`,
		);
	}

	return lines;
}

/**
 * Live TTY dashboard controller with throttled step redraws, immediate redraws
 * on state transitions, and idempotent cursor hide/restore.
 */
export class FleetDashboard {
	private readonly writer: OutputWriter;
	private readonly now: () => number;
	private readonly intervalMs: number;
	private rows: DashboardRow[] = [];
	private renderedLines = 0;
	private cursorHidden = false;
	private lastDrawMs = 0;
	private dirty = false;
	private active = false;
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(options: {
		writer: OutputWriter;
		now?: () => number;
		intervalMs?: number;
	}) {
		this.writer = options.writer;
		this.now = options.now ?? (() => Date.now());
		this.intervalMs = options.intervalMs ?? DEFAULT_DASHBOARD_INTERVAL_MS;
	}

	start(initialRows: DashboardRow[]): void {
		this.rows = initialRows.map((row) => ({ ...row }));
		this.active = true;
		if (!this.cursorHidden) {
			this.writer.write("\x1b[?25l");
			this.cursorHidden = true;
		}
		this.draw(true);
		this.timer = setInterval(() => {
			if (!this.active) return;
			const hasRunning = this.rows.some(
				(row) => row.status === "running" || row.status === "probing",
			);
			if (this.dirty || hasRunning) {
				this.draw(true);
			}
		}, this.intervalMs);
		// Allow the event loop to exit even if stop() was skipped unexpectedly.
		if (
			typeof this.timer === "object" && this.timer !== null &&
			"unref" in this.timer && typeof this.timer.unref === "function"
		) {
			this.timer.unref();
		}
	}

	updateRow(
		host: string,
		patch: Partial<Omit<DashboardRow, "host">>,
		stateChanged: boolean,
	): void {
		const row = this.rows.find((entry) => entry.host === host);
		if (!row) return;
		Object.assign(row, patch);
		this.draw(stateChanged);
	}

	removeRow(host: string): void {
		const before = this.rows.length;
		this.rows = this.rows.filter((entry) => entry.host !== host);
		if (this.rows.length !== before) {
			this.draw(true);
		}
	}

	draw(force = false): void {
		if (!this.active) return;
		const nowMs = this.now();
		if (!force && nowMs - this.lastDrawMs < this.intervalMs) {
			this.dirty = true;
			return;
		}
		this.dirty = false;
		this.lastDrawMs = nowMs;

		const lines = renderDashboardFrame(
			this.rows,
			nowMs,
			this.writer.columns ?? 100,
			true,
		);
		let buf = "";
		if (this.renderedLines > 0) {
			buf += `\x1b[${this.renderedLines}A\r`;
		}
		for (const line of lines) {
			buf += `\x1b[2K${line}\n`;
		}
		buf += "\x1b[0J";
		this.writer.write(buf);
		this.renderedLines = lines.length;
	}

	restoreCursor(): void {
		if (this.cursorHidden) {
			this.writer.write("\x1b[?25h");
			this.cursorHidden = false;
		}
	}

	stop(): void {
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
		if (this.active) {
			this.draw(true);
			this.active = false;
		}
		this.restoreCursor();
	}
}

/** Default `execCapture` implementation backed by `Bun.spawn`. */
export async function defaultExecCapture(
	spec: ProcessCommandSpec,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<CaptureResult> {
	if (options.signal?.aborted) {
		return {
			exitCode: 130,
			stdout: "",
			stderr: "aborted",
			timedOut: false,
		};
	}

	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(spec.argv, {
			env: { ...process.env },
			stdin: spec.stdin !== undefined ? "pipe" : "ignore",
			stdout: "pipe",
			stderr: "pipe",
			// Own process group so a timeout or abort can kill descendants
			// (ssh, ProxyCommand, shells) that would otherwise hold the pipes
			// open after the direct child exits.
			detached: true,
		});
	} catch (error) {
		return {
			exitCode: 127,
			stdout: "",
			stderr: "",
			timedOut: false,
			spawnError: errorMessage(error),
		};
	}

	if (spec.stdin !== undefined && proc.stdin && typeof proc.stdin !== "number") {
		try {
			proc.stdin.write(spec.stdin);
			await proc.stdin.end();
		} catch {
			// Child exited before consuming stdin.
		}
	}

	let timedOut = false;
	const killChild = () => {
		try {
			process.kill(-proc.pid, "SIGKILL");
		} catch {
			try {
				proc.kill("SIGKILL");
			} catch {
				// Already exited.
			}
		}
	};

	const timer = options.timeoutMs !== undefined
		? setTimeout(() => {
			timedOut = true;
			killChild();
		}, options.timeoutMs)
		: null;

	const onAbort = () => killChild();
	options.signal?.addEventListener("abort", onAbort, { once: true });

	const stdoutReader = collectStream(proc.stdout);
	const stderrReader = collectStream(proc.stderr);

	try {
		const exitCode = await proc.exited;
		// A descendant outside the killed group can still hold the pipe. Bound
		// the drain after the direct child exits so a probe can never hang on a
		// leaked writer.
		const stdout = await settleCapture(stdoutReader);
		const stderr = await settleCapture(stderrReader);
		return { exitCode, stdout, stderr, timedOut };
	} finally {
		if (timer !== null) clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}

/** Collector for one piped stream with an explicit cancel path. */
function collectStream(
	stream: ReadableStream<Uint8Array> | null | number | undefined,
): { cancel: () => void; text: Promise<string> } | null {
	if (!stream || typeof stream === "number") return null;
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	const reading = (async () => {
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				text += decoder.decode(value, { stream: true });
			}
		} catch {
			// Cancelled or closed; return what was read.
		}
		return text;
	})();
	return {
		cancel: () => {
			reader.cancel().catch(() => {});
		},
		text: reading,
	};
}

/** Wait for a stream to finish, cancelling it after a short post-exit grace. */
async function settleCapture(
	collector: { cancel: () => void; text: Promise<string> } | null,
): Promise<string> {
	if (!collector) return "";
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), STREAM_DRAIN_GRACE_MS);
	});
	const result = await Promise.race([collector.text, timedOut]);
	if (timer !== undefined) clearTimeout(timer);
	if (result === null) {
		collector.cancel();
		return "";
	}
	return result;
}

/** Default `spawnProcess` implementation backed by `Bun.spawn`. */
export function defaultSpawnProcess(spec: ProcessCommandSpec): SpawnedProcess {
	const proc = Bun.spawn(spec.argv, {
		env: { ...process.env },
		stdin: spec.stdin !== undefined ? "pipe" : "ignore",
		stdout: "pipe",
		stderr: "pipe",
		// Own process group so interrupt/timeout kills reach ssh, its
		// ProxyCommand, and any local wrapper children together.
		detached: true,
	});

	if (spec.stdin !== undefined && proc.stdin && typeof proc.stdin !== "number") {
		try {
			proc.stdin.write(spec.stdin);
			void proc.stdin.end();
		} catch {
			// Child closed stdin early.
		}
	}

	return {
		stdout: proc.stdout && typeof proc.stdout !== "number" ? proc.stdout : null,
		stderr: proc.stderr && typeof proc.stderr !== "number" ? proc.stderr : null,
		exited: proc.exited,
		kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
			try {
				process.kill(-proc.pid, signal);
			} catch {
				try {
					proc.kill(signal);
				} catch {
					// Child already exited.
				}
			}
		},
	};
}

/** Discover online Tailscale peers by running `tailscale status --json`. */
export async function discoverTailscalePeers(
	options: {
		includeSelf?: boolean;
		hosts?: readonly string[];
	} = {},
	deps: Pick<FleetDeps, "execCapture" | "signal"> = {},
): Promise<{
	discovery: TailscaleDiscovery;
	candidates: DiscoveredHost[];
}> {
	const execCapture = deps.execCapture ?? defaultExecCapture;
	const capture = await execCapture(
		{ argv: [...TAILSCALE_STATUS_CMD] },
		{ timeoutMs: DEFAULT_PROBE_TIMEOUT_MS, signal: deps.signal },
	);

	if (capture.spawnError) {
		throw new Error(
			`Could not run \`tailscale status --json\` (${capture.spawnError}). Is Tailscale installed and on PATH?`,
		);
	}
	if (capture.timedOut) {
		throw new Error(
			"Timed out waiting for `tailscale status --json`. Is the Tailscale daemon running?",
		);
	}
	if (capture.exitCode !== 0) {
		const detail = capture.stderr.trim() || capture.stdout.trim() ||
			"is the Tailscale daemon running?";
		throw new Error(
			`\`tailscale status --json\` failed (exit ${capture.exitCode}): ${detail}`,
		);
	}

	const discovery = parseTailscaleStatus(capture.stdout, {
		includeSelf: options.includeSelf,
	});
	const candidates = filterDiscoveredHosts(discovery, options.hosts ?? [], {
		includeSelf: options.includeSelf,
	});

	return { discovery, candidates };
}

/** Consume a byte stream line by line, flushing trailing partial lines at EOF. */
async function consumeLines(
	stream: ReadableStream<Uint8Array> | null,
	onRawLine: (line: string) => void,
): Promise<void> {
	if (!stream) return;
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let newlineIndex = buffer.indexOf("\n");
			while (newlineIndex !== -1) {
				onRawLine(buffer.slice(0, newlineIndex));
				buffer = buffer.slice(newlineIndex + 1);
				newlineIndex = buffer.indexOf("\n");
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) {
			onRawLine(buffer);
		}
	} catch {
		// Stream cancelled after process termination.
	} finally {
		reader.releaseLock();
	}
}

/** Terminate a child with SIGTERM and escalate to SIGKILL after `graceMs`. */
function terminateChildWithGrace(
	child: SpawnedProcess,
	graceMs: number,
): { cancel: () => void; escalateNow: () => void } {
	let settled = false;
	child.kill("SIGTERM");
	const killTimer = setTimeout(() => {
		if (!settled) {
			child.kill("SIGKILL");
		}
	}, graceMs);

	return {
		cancel: () => {
			settled = true;
			clearTimeout(killTimer);
		},
		escalateNow: () => {
			if (!settled) {
				settled = true;
				clearTimeout(killTimer);
				child.kill("SIGKILL");
			}
		},
	};
}

function closeWriteStream(
	stream: ReturnType<typeof createWriteStream>,
): Promise<void> {
	return new Promise((resolve, reject) => {
		stream.on("error", reject);
		stream.end(() => resolve());
	});
}

/** Format the dry-run discovery and probe plan for human display. */
export function formatDryRunPlan(
	summary: FleetRebuildSummary,
	useColor = false,
): string {
	const lines: string[] = [];
	lines.push("");
	const title = "Fleet rebuild plan (dry run)";
	lines.push(
		useColor
			? `${colors.bold(colors.cyan("==>"))} ${colors.bold(title)}`
			: `==> ${title}`,
	);

	const readyHosts = summary.probe.filter((entry) => entry.kind === "ready");
	const skippedHosts = summary.hosts.filter((entry) =>
		entry.status === "skipped"
	);

	if (readyHosts.length === 0 && skippedHosts.length === 0) {
		const msg = "No online Tailscale machines running dot were found.";
		lines.push(useColor ? `${colors.yellow("⚠")} ${msg}` : `⚠ ${msg}`);
	} else {
		const hostWidth = Math.max(
			4,
			...readyHosts.map((h) => h.host.length),
			...skippedHosts.map((h) => h.host.length),
		);
		const osWidth = 7;
		const statusWidth = 8;

		lines.push(
			`  ${"HOST".padEnd(hostWidth)}  ${"OS".padEnd(osWidth)}  ${
				"STATUS".padEnd(statusWidth)
			}  DETAIL`,
		);

		for (const entry of readyHosts) {
			const modeLabel = entry.isSelf ? " (local)" : "";
			const statusCol = "ready".padEnd(statusWidth);
			lines.push(
				`  ${entry.host.padEnd(hostWidth)}  ${entry.os.padEnd(osWidth)}  ${
					useColor ? colors.green(statusCol) : statusCol
				}  ${entry.dotPath}${modeLabel}`,
			);
		}
		for (const entry of skippedHosts) {
			const statusCol = "skipped".padEnd(statusWidth);
			lines.push(
				`  ${entry.host.padEnd(hostWidth)}  ${entry.os.padEnd(osWidth)}  ${
					useColor ? colors.yellow(statusCol) : statusCol
				}  ${entry.reason ?? "skipped"}`,
			);
		}
	}

	if (summary.excluded.length > 0) {
		lines.push("");
		lines.push(
			`Excluded peers (${summary.excluded.length}): ${
				summary.excluded
					.map((entry) => `${entry.host} (${entry.reason})`)
					.join(", ")
			}`,
		);
	}

	lines.push("");
	lines.push(
		`Plan: ${summary.summary.ready} ready, ${summary.summary.skipped} skipped, ${summary.summary.excluded} excluded (dry run — no rebuilds started)`,
	);

	return `${lines.join("\n")}\n`;
}

/** Format the final post-run summary table for human display. */
export function formatFinalSummary(
	summary: FleetRebuildSummary,
	home = homeDir(),
	useColor = false,
): string {
	const lines: string[] = [];
	lines.push("");
	const heading = summary.interrupted
		? "Fleet rebuild summary (interrupted)"
		: "Fleet rebuild summary";
	lines.push(
		useColor
			? `${colors.bold(colors.cyan("==>"))} ${colors.bold(heading)}`
			: `==> ${heading}`,
	);

	if (summary.hosts.length === 0) {
		const msg = "No online Tailscale machines running dot were found.";
		lines.push(useColor ? `${colors.yellow("⚠")} ${msg}` : `⚠ ${msg}`);
	} else {
		const hostWidth = Math.max(
			4,
			...summary.hosts.map((host) => host.host.length),
		);
		const statusWidth = 8;
		const durWidth = 10;

		lines.push(
			`  ${"HOST".padEnd(hostWidth)}  ${"STATUS".padEnd(statusWidth)}  ${
				"DURATION".padEnd(durWidth)
			}  LOG / DETAIL`,
		);

		for (const host of summary.hosts) {
			const duration = host.status === "skipped" && host.durationMs === 0
				? "--"
				: formatDuration(host.durationMs);
			const logDisplay = host.logPath ? displayPath(host.logPath, home) : "--";
			const detailParts: string[] = [];
			if (host.status !== "ok") {
				const reason = host.lastError ?? host.reason ??
					(host.exitCode !== null ? `exit ${host.exitCode}` : null);
				if (reason) detailParts.push(reason);
			}
			if (host.logPath) detailParts.push(logDisplay);
			const detail = detailParts.length > 0 ? detailParts.join(" — ") : "--";
			const paddedStatus = host.status.padEnd(statusWidth);
			const renderedStatus = useColor && host.status !== "ready"
				? colorizeStatus(host.status, paddedStatus)
				: paddedStatus;

			lines.push(
				`  ${host.host.padEnd(hostWidth)}  ${renderedStatus}  ${
					duration.padEnd(durWidth)
				}  ${detail}`,
			);
		}
	}

	if (summary.excluded.length > 0) {
		lines.push(
			`Excluded peers (${summary.excluded.length}): ${
				summary.excluded
					.map((entry) => `${entry.host} (${entry.reason})`)
					.join(", ")
			}`,
		);
	}

	if (summary.logDir) {
		lines.push(`Logs: ${displayPath(summary.logDir, home)}`);
	}
	lines.push(
		`Result: ${summary.summary.ok} succeeded, ${summary.summary.failed} failed, ${summary.summary.skipped} skipped`,
	);

	return `${lines.join("\n")}\n`;
}

/**
 * Execute the full `dot fleet rebuild` workflow:
 * discover -> probe -> (dry-run plan OR parallel rebuild with logs & UI) -> summary.
 */
export async function runFleetRebuild(
	options: FleetRebuildOptions = {},
	deps: FleetDeps = {},
): Promise<FleetRebuildSummary> {
	const startedAt = (deps.now ?? (() => new Date()))();
	const nowFn = deps.now ?? (() => new Date());
	const nowMs = () => nowFn().getTime();

	const concurrency = validateConcurrency(
		options.concurrency ?? DEFAULT_CONCURRENCY,
	);
	const timeoutMs = options.timeoutMs ?? DEFAULT_REBUILD_TIMEOUT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new Error(`Timeout must be greater than zero (got ${timeoutMs}ms).`);
	}

	const includeSelf = options.includeSelf === true;
	const dryRun = options.dryRun === true;
	const jsonMode = options.json === true;
	const plainFlag = options.plain === true;
	const requestedHosts = (options.hosts ?? [])
		.map((h) => h.trim())
		.filter((h) => h.length > 0);
	const explicitFilter = requestedHosts.length > 0;

	const stdout: OutputWriter = deps.stdout ?? {
		write: (chunk: string) => {
			process.stdout.write(chunk);
		},
		isTTY: process.stdout.isTTY === true,
		columns: process.stdout.columns,
	};
	const execCapture = deps.execCapture ?? defaultExecCapture;
	const spawnProcess = deps.spawnProcess ?? defaultSpawnProcess;
	const resolvedHome = deps.homeDir ?? homeDir();
	const probeConcurrency = deps.probeConcurrency ?? DEFAULT_PROBE_CONCURRENCY;
	const probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const killGraceMs = deps.killGraceMs ?? INTERRUPT_KILL_GRACE_MS;
	const useDashboard = !jsonMode && !plainFlag && !dryRun &&
		stdout.isTTY === true;
	const usePlain = !jsonMode && !dryRun && !useDashboard;
	const useColor = stdout.isTTY === true && !plainFlag &&
		!process.env.NO_COLOR;

	const abortController = new AbortController();
	let interrupted = false;
	const activeChildren = new Set<{
		child: SpawnedProcess;
		terminator?: { cancel: () => void; escalateNow: () => void };
	}>();

	const triggerInterrupt = () => {
		const alreadyInterrupted = interrupted;
		interrupted = true;
		abortController.abort();
		for (const active of activeChildren) {
			if (alreadyInterrupted && active.terminator) {
				active.terminator.escalateNow();
			} else if (!active.terminator) {
				active.terminator = terminateChildWithGrace(active.child, killGraceMs);
			}
		}
	};

	const onExternalAbort = () => triggerInterrupt();
	if (deps.signal) {
		if (deps.signal.aborted) {
			triggerInterrupt();
		} else {
			deps.signal.addEventListener("abort", onExternalAbort, { once: true });
		}
	}

	const handleSignals = deps.handleSignals === true;
	const onSigInt = () => triggerInterrupt();
	const onSigTerm = () => triggerInterrupt();
	if (handleSignals) {
		process.on("SIGINT", onSigInt);
		process.on("SIGTERM", onSigTerm);
	}

	const dashboard = useDashboard
		? new FleetDashboard({
			writer: stdout,
			now: nowMs,
			intervalMs: deps.dashboardIntervalMs,
		})
		: null;

	try {
		const { discovery, candidates } = await discoverTailscalePeers(
			{ includeSelf, hosts: requestedHosts },
			{ execCapture, signal: abortController.signal },
		);
		const allowedHosts = new Set(candidates.map((candidate) => candidate.host));

		if (dashboard && candidates.length > 0) {
			dashboard.start(
				candidates.map((candidate) => ({
					host: candidate.host,
					status: "waiting",
					startedAtMs: null,
					finishedAtMs: null,
					step: "waiting to probe",
				})),
			);
		}

		// Phase 1: probe candidates in parallel under the probe concurrency cap.
		const probeResults: Array<ProbeHostResult | undefined> = Array.from({
			length: candidates.length,
		});
		await runWithConcurrency(
			candidates,
			probeConcurrency,
			async (candidate, index) => {
				const probeStart = nowMs();
				dashboard?.updateRow(
					candidate.host,
					{ status: "probing", step: "probing dot & sudo..." },
					true,
				);
				if (usePlain) {
					stdout.write(`[${candidate.host}] probing...\n`);
				}

				const spec = candidate.isSelf
					? buildLocalProbeCommand()
					: buildSshProbeCommand(candidate.host, allowedHosts);
				const capture = await execCapture(spec, {
					timeoutMs: probeTimeoutMs,
					signal: abortController.signal,
				});
				const parsed = parseProbeOutput(capture);
				const probeEntry: ProbeHostResult = {
					host: candidate.host,
					os: candidate.os,
					isSelf: candidate.isSelf,
					durationMs: Math.max(0, nowMs() - probeStart),
					...parsed,
				};
				probeResults[index] = probeEntry;

				if (parsed.kind === "ready") {
					dashboard?.updateRow(
						candidate.host,
						{ status: "queued", step: "queued for rebuild" },
						true,
					);
					if (usePlain) {
						stdout.write(`[${candidate.host}] ready (${parsed.dotPath})\n`);
					}
				} else if (
					parsed.kind === "sudo_missing" ||
					parsed.kind === "invalid_dot_path" ||
					explicitFilter
				) {
					const reason = parsed.reason ?? "skipped";
					dashboard?.updateRow(
						candidate.host,
						{ status: "skipped", step: reason },
						true,
					);
					if (usePlain) {
						stdout.write(`[${candidate.host}] skipped: ${reason}\n`);
					}
				} else {
					dashboard?.removeRow(candidate.host);
				}
			},
			() => interrupted,
		);

		const readyHosts: ProbeHostResult[] = [];
		const excludedHosts: ExcludedHostResult[] = [];
		const hostResultsByName = new Map<string, HostRunResult>();

		for (let i = 0; i < candidates.length; i++) {
			const candidate = candidates[i]!;
			const probed = probeResults[i];
			if (!probed) {
				// Interrupted before probing started.
				hostResultsByName.set(candidate.host, {
					host: candidate.host,
					os: candidate.os,
					isSelf: candidate.isSelf,
					status: "skipped",
					dotPath: null,
					exitCode: null,
					durationMs: 0,
					logPath: null,
					lastStep: null,
					lastError: null,
					reason: "interrupted",
					timedOut: false,
					interrupted: true,
				});
				continue;
			}

			if (probed.kind === "ready" && probed.dotPath) {
				readyHosts.push(probed);
			} else if (
				probed.kind === "sudo_missing" ||
				probed.kind === "invalid_dot_path" ||
				explicitFilter
			) {
				hostResultsByName.set(candidate.host, {
					host: candidate.host,
					os: candidate.os,
					isSelf: candidate.isSelf,
					status: "skipped",
					dotPath: probed.dotPath,
					exitCode: null,
					durationMs: 0,
					logPath: null,
					lastStep: null,
					lastError: null,
					reason: probed.reason ?? "skipped",
					timedOut: false,
					interrupted: false,
				});
			} else {
				excludedHosts.push({
					host: candidate.host,
					os: candidate.os,
					isSelf: candidate.isSelf,
					probeKind: probed.kind,
					reason: probed.reason ?? probed.kind,
				});
			}
		}

		// Dry-run stops after discovery + probe and never rebuilds or creates logs.
		if (dryRun) {
			for (const ready of readyHosts) {
				hostResultsByName.set(ready.host, {
					host: ready.host,
					os: ready.os,
					isSelf: ready.isSelf,
					status: "ready",
					dotPath: ready.dotPath,
					exitCode: null,
					durationMs: 0,
					logPath: null,
					lastStep: "ready (dry run)",
					lastError: null,
					reason: null,
					timedOut: false,
					interrupted: false,
				});
			}

			const orderedHosts = candidates
				.map((c) => hostResultsByName.get(c.host))
				.filter((entry): entry is HostRunResult => entry !== undefined);
			const finishedAt = nowFn();
			const skippedCount = orderedHosts.filter((h) => h.status === "skipped")
				.length;
			const exitCode = computeFleetExitCode({
				interrupted,
				readyCount: readyHosts.length,
				failedCount: 0,
				skippedCount,
			});

			const summary: FleetRebuildSummary = {
				mode: "dry-run",
				startedAt: startedAt.toISOString(),
				finishedAt: finishedAt.toISOString(),
				durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
				interrupted,
				exitCode,
				logDir: null,
				options: {
					hosts: requestedHosts,
					includeSelf,
					concurrency,
					timeoutMs,
					dryRun: true,
				},
				discovery: {
					totalPeers: discovery.totalPeers,
					candidates,
				},
				probe: probeResults.filter(
					(entry): entry is ProbeHostResult => entry !== undefined,
				),
				hosts: orderedHosts,
				excluded: excludedHosts,
				summary: {
					ready: readyHosts.length,
					ok: 0,
					failed: 0,
					skipped: skippedCount,
					excluded: excludedHosts.length,
				},
			};

			if (jsonMode) {
				stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
			} else {
				stdout.write(formatDryRunPlan(summary, useColor));
			}
			return summary;
		}

		// Phase 2: rebuild ready hosts in parallel under `--concurrency`.
		let runLogDir: string | null = null;
		if (readyHosts.length > 0 && !interrupted) {
			runLogDir = deps.logDir ?? fleetRunLogDir(resolvedHome, startedAt);
			await ensureDir(runLogDir);
		}

		await runWithConcurrency(
			readyHosts,
			concurrency,
			async (ready) => {
				const hostStartMs = nowMs();
				const logPath = fleetHostLogPath(runLogDir!, ready.host);
				const logStream = createWriteStream(logPath, {
					flags: "a",
					mode: 0o600,
				});
				logStream.write(
					`=== dot fleet rebuild (${ready.host}) — ${
						new Date(hostStartMs).toISOString()
					} ===\n`,
				);

				dashboard?.updateRow(
					ready.host,
					{
						status: "running",
						startedAtMs: hostStartMs,
						finishedAtMs: null,
						step: "starting rebuild...",
					},
					true,
				);
				if (usePlain) {
					stdout.write(`[${ready.host}] starting rebuild...\n`);
				}

				const spec = ready.isSelf
					? buildLocalRebuildCommand(ready.dotPath!)
					: buildSshRebuildCommand(ready.host, ready.dotPath!, allowedHosts);

				let lastStep: string | null = null;
				let lastError: string | null = null;
				let lastNonNoise: string | null = null;
				let timedOut = false;
				let exitCode: number | null = null;
				let spawnFailure: string | null = null;

				const handleLine = (rawLine: string) => {
					const withoutCr = rawLine.endsWith("\r")
						? rawLine.slice(0, -1)
						: rawLine;
					logStream.write(`${withoutCr}\n`);

					const clean = cleanOutputLine(rawLine);
					if (!clean) return;

					if (usePlain) {
						stdout.write(`[${ready.host}] ${clean}\n`);
					}

					if (isIgnoredProgressLine(clean)) return;
					lastNonNoise = clean;

					if (isErrorLine(clean)) {
						lastError = clean;
					}
					if (isMeaningfulStepLine(clean)) {
						lastStep = clean;
						dashboard?.updateRow(ready.host, { step: clean }, false);
					}
				};

				let child: SpawnedProcess | null = null;
				let activeEntry: {
					child: SpawnedProcess;
					terminator?: { cancel: () => void; escalateNow: () => void };
				} | null = null;
				let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
				const timeoutState: {
					terminator: { cancel: () => void; escalateNow: () => void } | null;
				} = { terminator: null };

				try {
					child = spawnProcess(spec);
					activeEntry = { child };
					activeChildren.add(activeEntry);

					timeoutHandle = setTimeout(() => {
						timedOut = true;
						if (child) {
							timeoutState.terminator = terminateChildWithGrace(
								child,
								killGraceMs,
							);
						}
					}, timeoutMs);

					// If an interrupt arrived right as spawn returned, kill immediately.
					if (interrupted) {
						activeEntry.terminator = terminateChildWithGrace(
							child,
							killGraceMs,
						);
					}

					const [code] = await Promise.all([
						child.exited,
						consumeLines(child.stdout, handleLine),
						consumeLines(child.stderr, handleLine),
					]);
					exitCode = code;
				} catch (error) {
					spawnFailure = errorMessage(error);
					lastError = spawnFailure;
					logStream.write(`✗ ${spawnFailure}\n`);
					if (usePlain) {
						stdout.write(`[${ready.host}] ✗ ${spawnFailure}\n`);
					}
				} finally {
					if (timeoutHandle !== null) clearTimeout(timeoutHandle);
					timeoutState.terminator?.cancel();
					if (activeEntry) {
						activeEntry.terminator?.cancel();
						activeChildren.delete(activeEntry);
					}
				}

				const hostEndMs = nowMs();
				const durationMs = Math.max(0, hostEndMs - hostStartMs);
				const hostInterrupted = interrupted && exitCode !== 0;
				const ok = !spawnFailure && !timedOut && !hostInterrupted &&
					exitCode === 0;
				const status: "ok" | "failed" = ok ? "ok" : "failed";

				let reason: string | null = null;
				if (timedOut) {
					reason = `timed out after ${formatDuration(timeoutMs)}`;
					if (!lastError) lastError = reason;
				} else if (hostInterrupted) {
					reason = "interrupted";
				} else if (spawnFailure) {
					reason = spawnFailure;
				} else if (!ok) {
					reason = lastError ?? lastStep ?? lastNonNoise ??
						`exited with code ${exitCode ?? 1}`;
				}

				logStream.write(
					`=== exit ${exitCode ?? 1} (${status}${
						reason ? `: ${reason}` : ""
					}) — ${new Date(hostEndMs).toISOString()} (${
						formatDuration(durationMs)
					}) ===\n`,
				);
				await closeWriteStream(logStream);

				const finalStep = ok
					? (lastStep ?? "rebuild complete")
					: (timedOut ? reason! : (lastError ?? reason ?? "failed"));
				dashboard?.updateRow(
					ready.host,
					{
						status,
						finishedAtMs: hostEndMs,
						step: finalStep,
					},
					true,
				);
				if (usePlain) {
					stdout.write(
						`[${ready.host}] ${status} (${formatDuration(durationMs)})${
							reason ? `: ${reason}` : ""
						}\n`,
					);
				}

				hostResultsByName.set(ready.host, {
					host: ready.host,
					os: ready.os,
					isSelf: ready.isSelf,
					status,
					dotPath: ready.dotPath,
					exitCode,
					durationMs,
					logPath,
					lastStep,
					lastError,
					reason,
					timedOut,
					interrupted: hostInterrupted,
				});
			},
			() => interrupted,
		);

		// Mark any ready host that never started because of an interrupt as skipped.
		for (const ready of readyHosts) {
			if (!hostResultsByName.has(ready.host)) {
				dashboard?.updateRow(
					ready.host,
					{ status: "skipped", step: "interrupted" },
					true,
				);
				hostResultsByName.set(ready.host, {
					host: ready.host,
					os: ready.os,
					isSelf: ready.isSelf,
					status: "skipped",
					dotPath: ready.dotPath,
					exitCode: null,
					durationMs: 0,
					logPath: null,
					lastStep: null,
					lastError: null,
					reason: "interrupted",
					timedOut: false,
					interrupted: true,
				});
			}
		}

		dashboard?.stop();

		const orderedHosts = candidates
			.map((candidate) => hostResultsByName.get(candidate.host))
			.filter((entry): entry is HostRunResult => entry !== undefined);
		const okCount = orderedHosts.filter((h) => h.status === "ok").length;
		const failedCount = orderedHosts.filter((h) => h.status === "failed")
			.length;
		const skippedCount = orderedHosts.filter((h) => h.status === "skipped")
			.length;
		const finishedAt = nowFn();
		const exitCode = computeFleetExitCode({
			interrupted,
			readyCount: readyHosts.length,
			failedCount,
			skippedCount,
		});

		const summary: FleetRebuildSummary = {
			mode: "rebuild",
			startedAt: startedAt.toISOString(),
			finishedAt: finishedAt.toISOString(),
			durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
			interrupted,
			exitCode,
			logDir: runLogDir,
			options: {
				hosts: requestedHosts,
				includeSelf,
				concurrency,
				timeoutMs,
				dryRun: false,
			},
			discovery: {
				totalPeers: discovery.totalPeers,
				candidates,
			},
			probe: probeResults.filter(
				(entry): entry is ProbeHostResult => entry !== undefined,
			),
			hosts: orderedHosts,
			excluded: excludedHosts,
			summary: {
				ready: readyHosts.length,
				ok: okCount,
				failed: failedCount,
				skipped: skippedCount,
				excluded: excludedHosts.length,
			},
		};

		if (jsonMode) {
			stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
		} else {
			stdout.write(formatFinalSummary(summary, resolvedHome, useColor));
		}

		return summary;
	} finally {
		dashboard?.stop();
		if (deps.signal) {
			deps.signal.removeEventListener("abort", onExternalAbort);
		}
		if (handleSignals) {
			process.off("SIGINT", onSigInt);
			process.off("SIGTERM", onSigTerm);
		}
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

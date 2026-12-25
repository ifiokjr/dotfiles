/**
 * Discovery and safety planning for `dot clean --only devices` on macOS.
 *
 * The command shuts down only devices that are BOTH older than an idle
 * threshold AND have no live client naming them (xcodebuild, Flutter, patrol,
 * agent-device, adb shell/logcat, …). Anything ambiguous keeps the device.
 * Discovery and preview are strictly read-only: shutdown commands are only
 * returned/run on explicit --apply.
 */

import { basename } from "node:path";
import { runCommand } from "./config.ts";

/** Default idle threshold before a booted simulator/emulator may be shut down. */
export const DEFAULT_DEVICE_IDLE_HOURS = 6;
/** Warn (never act) when fseventsd's resident set exceeds 4 GiB. */
export const FSEVENTSD_WARN_BYTES = 4 * 1024 * 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;

export interface ProcessEntry {
	pid: number;
	ppid: number;
	elapsedSeconds: number | null;
	rssBytes: number;
	command: string;
}

/** Parse BSD/macOS `ps` elapsed time: `[[dd-]hh:]mm:ss`. */
export function parseElapsedSeconds(value: string): number | null {
	const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(value.trim());
	if (!match) return null;
	const days = match[1] ? Number(match[1]) : 0;
	const hours = match[2] ? Number(match[2]) : 0;
	const minutes = Number(match[3]);
	const seconds = Number(match[4]);
	if (![days, hours, minutes, seconds].every(Number.isFinite)) return null;
	if (minutes > 59 || seconds > 59) return null;
	return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

/** Parse `ps -ax -ww -E -o pid=,ppid=,etime=,rss=,command=` output. */
export function parsePsOutput(stdout: string): ProcessEntry[] {
	const entries: ProcessEntry[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(line);
		if (!match) continue;
		const pid = Number(match[1]);
		const ppid = Number(match[2]);
		const rssKb = Number(match[4]);
		const command = match[5].trim();
		if (
			!Number.isSafeInteger(pid) ||
			!Number.isSafeInteger(ppid) ||
			!Number.isFinite(rssKb) ||
			!command
		) {
			continue;
		}
		entries.push({
			pid,
			ppid,
			elapsedSeconds: parseElapsedSeconds(match[3]),
			rssBytes: rssKb * 1024,
			command,
		});
	}
	return entries;
}

/**
 * Read all processes with BSD/macOS-friendly flags. `-E` appends each
 * process environment, which exposes `SIMULATOR_UDID=…` for simulator device
 * processes; a plain command-line fallback is tried when `-E` is unsupported.
 */
export async function readProcessTable(): Promise<ProcessEntry[] | null> {
	const attempts = [
		["ps", "-ax", "-ww", "-E", "-o", "pid=,ppid=,etime=,rss=,command="],
		["ps", "-ax", "-ww", "-e", "-o", "pid=,ppid=,etime=,rss=,command="],
		["ps", "-ax", "-ww", "-o", "pid=,ppid=,etime=,rss=,command="],
	];
	for (const args of attempts) {
		try {
			const { success, stdout } = await runCommand(args, {
				stdout: "piped",
				stderr: "null",
			});
			if (success && stdout && stdout.trim().length > 0) {
				const entries = parsePsOutput(stdout);
				if (entries.length > 0) return entries;
			}
		} catch {
			// `ps` missing or failed; try the next invocation form.
		}
	}
	return null;
}

export interface SimulatorDevice {
	udid: string;
	name: string;
	lastBootedAtMs: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonOutput(stdout: string): unknown {
	try {
		return JSON.parse(stdout);
	} catch {
		// simctl can occasionally print warnings before the JSON payload.
	}
	const start = stdout.indexOf("{");
	const end = stdout.lastIndexOf("}");
	if (start === -1 || end <= start) return null;
	try {
		return JSON.parse(stdout.slice(start, end + 1));
	} catch {
		return null;
	}
}

/** Parse `xcrun simctl list devices --json`, keeping only Booted entries. */
export function parseSimctlBootedDevices(
	stdout: string,
): SimulatorDevice[] | null {
	const parsed = parseJsonOutput(stdout);
	if (!isRecord(parsed) || !isRecord(parsed.devices)) return null;
	const result: SimulatorDevice[] = [];
	for (const runtimeDevices of Object.values(parsed.devices)) {
		if (!Array.isArray(runtimeDevices)) continue;
		for (const item of runtimeDevices) {
			if (!isRecord(item)) continue;
			const state = typeof item.state === "string" ? item.state : "";
			if (state.toLowerCase() !== "booted") continue;
			const udid = typeof item.udid === "string" ? item.udid.trim() : "";
			if (!udid) continue;
			const name = typeof item.name === "string" && item.name.trim()
				? item.name.trim()
				: udid;
			const rawBooted = item.lastBootedAt;
			const bootedMs = typeof rawBooted === "string"
				? Date.parse(rawBooted)
				: typeof rawBooted === "number"
				? rawBooted
				: Number.NaN;
			result.push({
				udid,
				name,
				lastBootedAtMs: Number.isFinite(bootedMs) ? bootedMs : null,
			});
		}
	}
	return result;
}

/** List booted simulators; null means xcrun/simctl itself failed. */
export async function discoverBootedSimulators(): Promise<
	SimulatorDevice[] | null
> {
	try {
		const { success, stdout } = await runCommand(
			["xcrun", "simctl", "list", "devices", "--json"],
			{ stdout: "piped", stderr: "null" },
		);
		if (!success || !stdout) return null;
		return parseSimctlBootedDevices(stdout);
	} catch {
		return null;
	}
}

export interface AdbEmulator {
	serial: string;
	/** Emulator console port; adb's transport port is port + 1. */
	port: number;
	state: string;
	avdName: string | null;
}

/** Parse `adb devices -l`, keeping running `emulator-<port>` entries. */
export function parseAdbEmulatorDevices(stdout: string): AdbEmulator[] {
	const bySerial = new Map<string, AdbEmulator>();
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (
			!line || line.startsWith("List of devices") || line.startsWith("*")
		) {
			continue;
		}
		const fields = line.split(/\s+/);
		const serial = fields[0] ?? "";
		const match = /^emulator-(\d+)$/.exec(serial);
		if (!match) continue;
		const port = Number(match[1]);
		if (!Number.isInteger(port) || port <= 0) continue;
		const state = fields[1] ?? "";
		if (!state) continue;
		bySerial.set(serial, { serial, port, state, avdName: null });
	}
	return [...bySerial.values()];
}

/** List running Android emulators; null means adb itself failed. */
export async function discoverRunningEmulators(): Promise<
	AdbEmulator[] | null
> {
	try {
		const { success, stdout } = await runCommand(["adb", "devices", "-l"], {
			stdout: "piped",
			stderr: "null",
		});
		if (!success || stdout === undefined) return null;
		return parseAdbEmulatorDevices(stdout);
	} catch {
		return null;
	}
}

/** Extract the AVD name from `adb -s <serial> emu avd name` output. */
export function parseAdbAvdName(stdout: string): string | null {
	const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(
		Boolean,
	);
	const first = lines.find((line) => line.toUpperCase() !== "OK");
	if (!first) return null;
	if (/^error:/i.test(first) || first.toLowerCase() === "unknown") return null;
	return first;
}

/** Query the running AVD name through adb; null when unavailable. */
export async function queryAdbAvdName(serial: string): Promise<string | null> {
	try {
		const { success, stdout } = await runCommand(
			["adb", "-s", serial, "emu", "avd", "name"],
			{ stdout: "piped", stderr: "null" },
		);
		if (!success || !stdout) return null;
		return parseAdbAvdName(stdout);
	} catch {
		return null;
	}
}

/** `xcrun simctl shutdown <udid>` (only called on explicit --apply). */
export async function shutdownSimulator(udid: string): Promise<boolean> {
	try {
		const { success } = await runCommand(
			["xcrun", "simctl", "shutdown", udid],
			{ stdout: "null", stderr: "null" },
		);
		return success;
	} catch {
		return false;
	}
}

/** `adb -s <serial> emu kill` (only called on explicit --apply). */
export async function shutdownEmulator(serial: string): Promise<boolean> {
	try {
		const { success } = await runCommand(
			["adb", "-s", serial, "emu", "kill"],
			{ stdout: "null", stderr: "null" },
		);
		return success;
	} catch {
		return false;
	}
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether `command` names `token` as a whole identifier (case-insensitive). */
export function commandMentionsToken(
	command: string,
	token: string,
): boolean {
	if (!token) return false;
	const pattern = new RegExp(
		`(^|[^A-Za-z0-9_-])${escapeRegExp(token)}(?=$|[^A-Za-z0-9_-])`,
		"i",
	);
	return pattern.test(command);
}

function hasSimulatorEnv(command: string, udid: string): boolean {
	const pattern = new RegExp(
		`(?:^|\\s)SIMULATOR_UDID=${escapeRegExp(udid)}(?=\\s|$)`,
		"i",
	);
	return pattern.test(command);
}

function commandReferencesDeviceData(command: string, udid: string): boolean {
	return command.toLowerCase().includes(
		`/coresimulator/devices/${udid.toLowerCase()}`,
	);
}

/** Simulator runtime/system processes (not external clients). */
export function isSimulatorInfrastructure(command: string): boolean {
	return /(?:^|[/\s])launchd_sim(?:\s|$)/.test(command) ||
		command.includes("SimulatorTrampoline") ||
		command.includes("/CoreSimulator/Profiles/Runtimes/") ||
		command.includes("/RuntimeRoot/") ||
		command.includes("CoreSimulatorService");
}

function executableToken(command: string): string {
	return command.trim().split(/\s+/)[0] ?? "";
}

function isSimulatorAppProcess(command: string, udid: string): boolean {
	return executableToken(command).toLowerCase().includes(
		`/coresimulator/devices/${udid.toLowerCase()}/data/containers/bundle/`,
	);
}

function isSimulatorAssociatedProcess(
	command: string,
	udid: string,
): boolean {
	if (hasSimulatorEnv(command, udid)) return true;
	if (
		isSimulatorInfrastructure(command) &&
		(commandMentionsToken(command, udid) ||
			commandReferencesDeviceData(command, udid))
	) {
		return true;
	}
	return isSimulatorAppProcess(command, udid);
}

function isEmulatorExecutable(command: string): boolean {
	const first = command.trim().split(/\s+/)[0] ?? "";
	return /(?:^|\/)qemu-system-[A-Za-z0-9_]+$/.test(first) ||
		/(?:^|\/)(?:emulator|emulator-headless)$/.test(first);
}

/** Whether a process is the Android emulator/qemu process itself. */
export function isEmulatorProcess(command: string): boolean {
	return isEmulatorExecutable(command);
}

/** Extract `<name>` from `-avd <name>` / `-avd=<name>` in an emulator arg list. */
export function parseAvdArg(command: string): string | null {
	const match = /(?:^|\s)-avd(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/
		.exec(command);
	const name = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
	return name.trim() || null;
}

function mentionsAndroidPort(command: string, emulator: AdbEmulator): boolean {
	if (commandMentionsToken(command, emulator.serial)) return true;
	for (const port of [emulator.port, emulator.port + 1]) {
		if (new RegExp(`:${port}(?![0-9])`).test(command)) return true;
		if (
			new RegExp(
				`(?:^|\\s)-{1,2}ports?(?:=|\\s+)${port}(?![0-9])`,
			).test(command)
		) {
			return true;
		}
	}
	return false;
}

function mentionsAndroidDevice(
	command: string,
	emulator: AdbEmulator,
	avdName: string | null,
): boolean {
	if (mentionsAndroidPort(command, emulator)) return true;
	return avdName !== null && commandMentionsToken(command, avdName);
}

function emulatorProcessMatches(
	command: string,
	emulator: AdbEmulator,
	avdName: string | null,
): boolean {
	if (!isEmulatorProcess(command)) return false;
	const parsedAvd = parseAvdArg(command);
	if (parsedAvd !== null) {
		if (avdName !== null) return parsedAvd === avdName;
		return mentionsAndroidPort(command, emulator);
	}
	if (avdName !== null) {
		return commandMentionsToken(command, avdName) ||
			mentionsAndroidPort(command, emulator);
	}
	return mentionsAndroidPort(command, emulator);
}

const ADB_SESSION_SUBCOMMANDS = new Set([
	"shell",
	"logcat",
	"jdwp",
	"bugreport",
	"exec-out",
	"emu",
	"install",
	"uninstall",
	"push",
	"pull",
	"forward",
	"reverse",
	"reboot",
	"root",
	"unroot",
	"remount",
	"sideload",
	"wait-for-device",
	"wait-for-any-device",
]);

function hasDeviceSelectorFlag(command: string): boolean {
	return /(?:^|\s)(?:-d|--device-id|--device|--udid|--serial)(?:=|\s|$)/
		.test(command);
}

function adbUnscopedTarget(command: string): "android" | null {
	const tokens = command.trim().split(/\s+/);
	let index = 1;
	let subcommand: string | null = null;
	while (index < tokens.length) {
		const token = tokens[index] ?? "";
		if (token === "-s" || token === "--serial") return null;
		if (token === "-d") return null;
		if (token === "-e") {
			index++;
			continue;
		}
		if (token === "-H" || token === "-P" || token === "-L" || token === "-t") {
			index += 2;
			continue;
		}
		if (token.startsWith("-")) {
			index++;
			continue;
		}
		subcommand = token;
		break;
	}
	if (!subcommand || !ADB_SESSION_SUBCOMMANDS.has(subcommand)) return null;
	return "android";
}

function simctlUnscopedTarget(command: string): "ios" | null {
	const tokens = command.trim().split(/\s+/);
	const index = tokens.findIndex((token) =>
		token === "simctl" || token.endsWith("/simctl")
	);
	if (index === -1) return null;
	let cursor = index + 1;
	while (cursor < tokens.length) {
		const token = tokens[cursor] ?? "";
		if (token === "--set") {
			cursor += 2;
			continue;
		}
		if (token.startsWith("-")) {
			cursor++;
			continue;
		}
		break;
	}
	const subcommand = tokens[cursor];
	if (!subcommand || subcommand === "list" || subcommand === "help") {
		return null;
	}
	const rest = tokens.slice(cursor + 1).join(" ");
	if (
		/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
			.test(rest)
	) {
		// Targets another specific simulator; explicit matches handle ours.
		return null;
	}
	return "ios";
}

function xcodebuildUnscopedTarget(command: string): "ios" | null {
	if (/(?:^|\s)-destination(?:\s+|=)/.test(command)) {
		if (/(?:^|[=, ])(?:id|name)=/.test(command)) return null;
		if (/generic\//.test(command)) return null;
		if (/platform=(?:macOS|OS X)(?:\b|$)/i.test(command)) return null;
		return "ios";
	}
	return "ios";
}

function flutterUnscopedTarget(command: string): "all" | null {
	const tokens = command.trim().split(/\s+/);
	const base = basename(tokens[0] ?? "");
	const isDartTool = command.includes("flutter_tools.snapshot");
	const isFlutter = base === "flutter";
	if (!isFlutter && !isDartTool) return null;
	const subcommands = new Set(["run", "test", "drive", "attach"]);
	const hasDeviceSubcommand = tokens.some((token) => subcommands.has(token));
	if (!hasDeviceSubcommand) return null;
	if (hasDeviceSelectorFlag(command)) return null;
	return "all";
}

function hasPatrolOrAgentDevice(command: string): boolean {
	const tokens = command.trim().split(/\s+/);
	const base = basename(tokens[0] ?? "");
	return base.startsWith("patrol") ||
		base === "agent-device" ||
		commandMentionsToken(command, "agent-device") ||
		/\/patrol_cli(?:\/|\s|$)/.test(command) ||
		commandMentionsToken(command, "patrol");
}

/** Known clients running without any device selector: they could use any booted device. */
export function unscopedClientTarget(
	command: string,
): "all" | "ios" | "android" | null {
	const tokens = command.trim().split(/\s+/);
	const base = basename(tokens[0] ?? "");
	if (base === "adb") return adbUnscopedTarget(command);
	if (
		tokens.some((token) => token === "simctl" || token.endsWith("/simctl"))
	) {
		return simctlUnscopedTarget(command);
	}
	if (
		base === "xcodebuild" ||
		tokens.some((token) =>
			token === "xcodebuild" || token.endsWith("/xcodebuild")
		)
	) {
		return xcodebuildUnscopedTarget(command);
	}
	if (base === "flutter" || command.includes("flutter_tools.snapshot")) {
		return flutterUnscopedTarget(command);
	}
	if (hasPatrolOrAgentDevice(command)) {
		if (hasDeviceSelectorFlag(command)) return null;
		// Flutter integration clients can target either platform.
		return "all";
	}
	return null;
}

function processClientLabel(process: ProcessEntry): string {
	const first = process.command.trim().split(/\s+/)[0] ?? "process";
	return `${basename(first) || "process"} (pid ${process.pid})`;
}

function simulatorMemoryBytes(
	processes: ProcessEntry[],
	udid: string,
): number | null {
	const associated = new Set<number>();
	const children = new Map<number, number[]>();
	for (const process of processes) {
		const list = children.get(process.ppid) ?? [];
		list.push(process.pid);
		children.set(process.ppid, list);
		if (isSimulatorAssociatedProcess(process.command, udid)) {
			associated.add(process.pid);
		}
	}
	if (associated.size === 0) return null;
	const included = new Set(associated);
	const queue = [...associated];
	while (queue.length > 0) {
		const pid = queue.pop() ?? 0;
		for (const child of children.get(pid) ?? []) {
			if (included.has(child)) continue;
			included.add(child);
			queue.push(child);
		}
	}
	let bytes = 0;
	for (const process of processes) {
		if (included.has(process.pid)) bytes += process.rssBytes;
	}
	return bytes;
}

function deriveAvdName(
	emulator: AdbEmulator,
	processes: ProcessEntry[],
	emulatorCount: number,
): string | null {
	const viaPort = new Set<string>();
	for (const process of processes) {
		if (!isEmulatorProcess(process.command)) continue;
		if (!mentionsAndroidPort(process.command, emulator)) continue;
		const avd = parseAvdArg(process.command);
		if (avd) viaPort.add(avd);
	}
	if (viaPort.size === 1) return [...viaPort][0] ?? null;
	if (emulatorCount === 1) {
		const all = new Set<string>();
		for (const process of processes) {
			if (!isEmulatorProcess(process.command)) continue;
			const avd = parseAvdArg(process.command);
			if (avd) all.add(avd);
		}
		if (all.size === 1) return [...all][0] ?? null;
	}
	return null;
}

export interface DeviceDecision {
	kind: "ios" | "android";
	/** Simulator UDID or adb serial. */
	id: string;
	name: string;
	port: number | null;
	ageSeconds: number | null;
	memoryBytes: number | null;
	liveClients: string[];
	keepReasons: string[];
	eligible: boolean;
}

export interface PlanDeviceCleanupInput {
	simulators: SimulatorDevice[];
	emulators: AdbEmulator[];
	processes: ProcessEntry[] | null;
	thresholdHours: number;
	nowMs?: number;
	selfPid?: number;
}

/** Format an age in seconds compactly, e.g. `3d 4h` or `45m`. */
export function formatDeviceAge(seconds: number): string {
	const total = Math.max(0, Math.floor(seconds));
	const days = Math.floor(total / 86400);
	const hours = Math.floor((total % 86400) / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	if (minutes > 0) return `${minutes}m`;
	return `${total}s`;
}

/**
 * Decide which booted simulators and running emulators are safe to shut down.
 * Pure over the supplied process snapshot so every branch is testable.
 */
export function planDeviceCleanup(
	input: PlanDeviceCleanupInput,
): DeviceDecision[] {
	const nowMs = input.nowMs ?? Date.now();
	const selfPid = input.selfPid ?? process.pid;
	const thresholdMs = input.thresholdHours * HOUR_MS;
	const processes =
		input.processes?.filter((process) => process.pid !== selfPid) ?? null;
	const decisions: DeviceDecision[] = [];

	const resolvedAvds = new Map<string, string | null>();
	for (const emulator of input.emulators) {
		let avd = emulator.avdName;
		if (!avd && processes) {
			avd = deriveAvdName(emulator, processes, input.emulators.length);
		}
		resolvedAvds.set(emulator.serial, avd);
	}

	for (const simulator of input.simulators) {
		const { udid, name } = simulator;
		const memoryBytes = processes
			? simulatorMemoryBytes(processes, udid)
			: null;
		let ageSeconds: number | null = null;
		if (simulator.lastBootedAtMs !== null) {
			const ageMs = nowMs - simulator.lastBootedAtMs;
			if (ageMs >= 0) ageSeconds = ageMs / 1000;
		}
		if (ageSeconds === null && processes) {
			const elapsed = processes
				.filter((process) =>
					isSimulatorAssociatedProcess(process.command, udid)
				)
				.map((process) => process.elapsedSeconds)
				.filter((value): value is number => value !== null);
			if (elapsed.length > 0) ageSeconds = Math.max(...elapsed);
		}

		const clients: string[] = [];
		const keepReasons: string[] = [];
		if (processes === null) {
			keepReasons.push(
				"process table unavailable (cannot verify live clients)",
			);
		} else {
			for (const process of processes) {
				if (isSimulatorAssociatedProcess(process.command, udid)) {
					if (isSimulatorAppProcess(process.command, udid)) {
						clients.push(`app ${processClientLabel(process)}`);
					}
					continue;
				}
				if (isSimulatorInfrastructure(process.command)) continue;
				if (
					commandMentionsToken(process.command, udid) ||
					commandMentionsToken(process.command, name)
				) {
					clients.push(processClientLabel(process));
					continue;
				}
				const unscoped = unscopedClientTarget(process.command);
				if (unscoped === "ios" || unscoped === "all") {
					clients.push(`${processClientLabel(process)} (unscoped)`);
				}
			}
		}
		if (ageSeconds === null) {
			keepReasons.push("age unknown");
		} else if (ageSeconds * 1000 <= thresholdMs) {
			keepReasons.push(`younger than ${input.thresholdHours}h`);
		}
		if (clients.length > 0) {
			keepReasons.push(`in use by ${clients.join(", ")}`);
		}
		decisions.push({
			kind: "ios",
			id: udid,
			name,
			port: null,
			ageSeconds,
			memoryBytes,
			liveClients: clients,
			keepReasons,
			eligible: keepReasons.length === 0,
		});
	}

	for (const emulator of input.emulators) {
		const avd = resolvedAvds.get(emulator.serial) ?? null;
		let memoryBytes: number | null = null;
		let ageSeconds: number | null = null;
		const emulatorPids = new Set<number>();
		if (processes) {
			let bytes = 0;
			let oldestElapsed: number | null = null;
			for (const process of processes) {
				if (
					!emulatorProcessMatches(
						process.command,
						emulator,
						avd,
					)
				) {
					continue;
				}
				emulatorPids.add(process.pid);
				bytes += process.rssBytes;
				if (
					process.elapsedSeconds !== null &&
					(oldestElapsed === null ||
						process.elapsedSeconds > oldestElapsed)
				) {
					oldestElapsed = process.elapsedSeconds;
				}
			}
			if (emulatorPids.size > 0) {
				memoryBytes = bytes;
				ageSeconds = oldestElapsed;
			}
		}

		const clients: string[] = [];
		const keepReasons: string[] = [];
		if (processes === null) {
			keepReasons.push(
				"process table unavailable (cannot verify live clients)",
			);
		} else {
			for (const process of processes) {
				if (emulatorPids.has(process.pid)) continue;
				if (mentionsAndroidDevice(process.command, emulator, avd)) {
					clients.push(processClientLabel(process));
					continue;
				}
				const unscoped = unscopedClientTarget(process.command);
				if (unscoped === "android" || unscoped === "all") {
					clients.push(`${processClientLabel(process)} (unscoped)`);
				}
			}
		}
		if (emulator.state !== "device") {
			keepReasons.push(`adb state "${emulator.state}"`);
		}
		if (avd === null) {
			keepReasons.push("AVD name unknown (cannot verify live clients)");
		}
		if (ageSeconds === null) {
			keepReasons.push("age unknown");
		} else if (ageSeconds * 1000 <= thresholdMs) {
			keepReasons.push(`younger than ${input.thresholdHours}h`);
		}
		if (clients.length > 0) {
			keepReasons.push(`in use by ${clients.join(", ")}`);
		}
		decisions.push({
			kind: "android",
			id: emulator.serial,
			name: avd ?? emulator.serial,
			port: emulator.port,
			ageSeconds,
			memoryBytes,
			liveClients: clients,
			keepReasons,
			eligible: keepReasons.length === 0,
		});
	}

	return decisions;
}

/** Total resident bytes of fseventsd, or null when no such process is present. */
export function fseventsdBytes(processes: ProcessEntry[]): number | null {
	let found = false;
	let bytes = 0;
	for (const process of processes) {
		const first = process.command.trim().split(/\s+/)[0] ?? "";
		if (basename(first) !== "fseventsd") continue;
		found = true;
		bytes += process.rssBytes;
	}
	return found ? bytes : null;
}

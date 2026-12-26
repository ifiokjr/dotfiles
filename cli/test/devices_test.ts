import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cleanCategoryWanted,
	cleanDevices,
	DEFAULT_DEVICE_IDLE_HOURS,
	fseventsdWarningMessage,
	validateDeviceHours,
	warnFseventsdMemory,
} from "../commands/clean.ts";
import {
	formatDeviceAge,
	FSEVENTSD_WARN_BYTES,
	fseventsdBytes,
	isEmulatorProcess,
	isPassiveSimulatorWatcher,
	parseAdbAvdName,
	parseAdbEmulatorDevices,
	parseAvdArg,
	parseElapsedSeconds,
	parsePsOutput,
	parseSimctlBootedDevices,
	planDeviceCleanup,
	type ProcessEntry,
	queryAdbAvdName,
	readProcessTable,
	shutdownEmulator,
	shutdownSimulator,
	unscopedClientTarget,
} from "../lib/devices.ts";

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const OLD_SIM = "11111111-1111-4111-8111-111111111111";
const YOUNG_SIM = "22222222-2222-4222-8222-222222222222";

const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const printfLines = (text: string) =>
	text.replace(/\n$/, "").split("\n").map((line) => shQuote(line)).join(" ");

const simctlJson = (bootedAt: string, extra = ""): string =>
	JSON.stringify(
		{
			devices: {
				"com.apple.CoreSimulator.SimRuntime.iOS-18-5": [
					{
						lastBootedAt: bootedAt,
						dataPath:
							`/Users/me/Library/Developer/CoreSimulator/Devices/${OLD_SIM}/data`,
						dataPathSize: 20_000_000_000,
						logPath:
							`/Users/me/Library/Developer/CoreSimulator/Devices/${OLD_SIM}/data/Library/Logs/CoreSimulator/system.log`,
						udid: OLD_SIM,
						isAvailable: true,
						deviceTypeIdentifier:
							"com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro",
						state: "Booted",
						name: "iPhone 16 Pro",
					},
					{
						udid: YOUNG_SIM,
						isAvailable: true,
						state: "Shutdown",
						name: "iPhone 16",
					},
					...(extra ? JSON.parse(extra) : []),
				],
			},
		},
		null,
		2,
	);

const adbDevicesOutput = [
	"List of devices attached",
	"emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1",
	"1A2B3C4D                 device usb:1-1 product:physical model:Pixel_7 device:panther transport_id:2",
	"",
].join("\n");

function psLine(
	pid: number,
	ppid: number,
	etime: string,
	rssKb: number,
	command: string,
): string {
	return `${String(pid).padStart(5)} ${String(ppid).padStart(5)} ${
		etime.padStart(9)
	} ${String(rssKb).padStart(8)} ${command}`;
}

/** Real macOS `ps -ax -ww -E -o pid=,ppid=,etime=,rss=,command=` lines. */
const REAL_PS_LINES = {
	emulator5556:
		"  704     1 02-13:04:59 304208 /Users/dev/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd whelmo-store-16x9 -no-audio -no-window -no-metrics -gpu auto -no-boot-anim -port 5556 -camera-back imagefile:/Users/dev/.cache/serve-emu/camera/emulator-5556-back.png",
	emulator5572:
		"51218     1 14:42:41 1399312 /Users/dev/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd lk-spoken-34 -port 5572 -no-window -no-audio -no-boot-anim -no-snapshot -no-metrics -memory 4096 -cores 4 -gpu auto",
	launchdSim:
		` 9320     1 14:04:56  21568 launchd_sim /Users/dev/Library/Developer/CoreSimulator/Devices/${OLD_SIM}/data/var/run/launchd_bootstrap.plist`,
	insetsApp:
		`17970 73426 14:33:29  21504 /Users/dev/Library/Developer/CoreSimulator/Devices/${OLD_SIM}/data/Containers/Bundle/Application/11111111-1111-4111-8111-111111111112/Insets.app/Insets`,
	app:
		`59084  9320 13:44:28  66032 /Users/dev/Library/Developer/CoreSimulator/Devices/${OLD_SIM}/data/Containers/Bundle/Application/11111111-1111-4111-8111-111111111113/App.app/App`,
	disclaimerWatcher:
		`74329 35770 15:38:29    768 /Applications/Claude.app/Contents/Helpers/disclaimer -- xcrun simctl spawn ${OLD_SIM} notifyutil -v -w com.apple.backboardd.orientation -w com.apple.mobile.SubstantialTransition`,
	simctlWatcher:
		`74337 74329 15:38:29   2992 /Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/bin/simctl spawn ${OLD_SIM} notifyutil -v -w com.apple.backboardd.orientation -w com.apple.mobile.SubstantialTransition`,
	xcodebuild:
		`22836  3430 39:23  35024 /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild test-without-building -project Ears.xcodeproj -scheme Ears -destination id=${OLD_SIM} -derivedDataPath /private/tmp/scratch/dd`,
	earsRunner:
		`23518 73426 39:20 100640 /Users/dev/Library/Developer/CoreSimulator/Devices/${OLD_SIM}/data/Containers/Bundle/Application/11111111-1111-4111-8111-111111111114/Ears-Runner.app/Ears-Runner`,
};

const simulatorProcess = (
	pid: number,
	ppid: number,
	elapsed: string,
	rssKb: number,
	udid: string,
	extra = "",
) =>
	psLine(
		pid,
		ppid,
		elapsed,
		rssKb,
		`/Applications/Xcode.app/Contents/Developer/Platforms/iPhoneOS.platform/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS.simruntime/Contents/Resources/RuntimeRoot/sbin/launchd_sim -x SIMULATOR_UDID=${udid}${extra}`,
	);

const idleOldPs = [
	psLine(1, 0, "10-00:00:00", 20_000, "/sbin/launchd"),
	psLine(
		120,
		1,
		"01:00:00",
		200_000,
		"/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/FSEvents.framework/Versions/A/Support/fseventsd",
	),
	simulatorProcess(410, 1, "4-12:00:00", 1_500_000, OLD_SIM),
	psLine(
		411,
		410,
		"4-11:59:00",
		500_000,
		"/Applications/Xcode.app/Contents/Developer/Platforms/iPhoneOS.platform/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS.simruntime/Contents/Resources/RuntimeRoot/System/Library/CoreServices/SpringBoard.app/SpringBoard SIMULATOR_UDID=" +
			OLD_SIM,
	),
	psLine(
		520,
		1,
		"2-10:00:00",
		4_000_000,
		"/Users/me/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd Pixel_9_API_35 -netdelay none -netspeed full",
	),
	"",
].join("\n");

const youngPs = [
	psLine(1, 0, "10-00:00:00", 20_000, "/sbin/launchd"),
	simulatorProcess(410, 1, "01:30:00", 1_250_000, OLD_SIM),
	psLine(
		520,
		1,
		"01:30:00",
		2_000_000,
		"/Users/me/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd Pixel_9_API_35 -netdelay none",
	),
	"",
].join("\n");

const inUsePs = [
	psLine(1, 0, "10-00:00:00", 20_000, "/sbin/launchd"),
	simulatorProcess(410, 1, "4-12:00:00", 1_500_000, OLD_SIM),
	psLine(
		520,
		1,
		"2-10:00:00",
		4_000_000,
		"/Users/me/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd Pixel_9_API_35",
	),
	psLine(
		700,
		1,
		"00:30:00",
		350_000,
		`xcodebuild -destination 'platform=iOS Simulator,id=${OLD_SIM}' -scheme App test`,
	),
	psLine(
		701,
		1,
		"00:10:00",
		90_000,
		"adb -s emulator-5554 logcat -v time",
	),
	"",
].join("\n");

interface FakeBinOptions {
	includeXcrun?: boolean;
	xcrunJson?: string;
	xcrunListFails?: boolean;
	xcrunShutdownFails?: boolean;
	includeAdb?: boolean;
	adbDevices?: string;
	adbAvdNames?: Record<string, string>;
	adbAvdFails?: boolean;
	adbDevicesFails?: boolean;
	adbKillFails?: boolean;
	includePs?: boolean;
	psOutput?: string;
	psFailsWithEnv?: boolean;
}

interface FakeBin {
	binDir: string;
	logPath: string;
}

async function withFakeBin<T>(
	options: FakeBinOptions,
	action: (fake: FakeBin) => Promise<T>,
): Promise<T> {
	const binDir = await mkdtemp(join(tmpdir(), "fake-devices-"));
	const logPath = join(binDir, "calls.log");
	await writeFile(logPath, "", "utf8");

	if (options.includeXcrun !== false) {
		const xcrunPath = join(binDir, "xcrun");
		const json = options.xcrunJson ?? simctlJson("2026-12-21T00:00:00.000Z");
		const script = [
			"#!/bin/sh",
			`printf '%s\\n' "xcrun $*" >> ${shQuote(logPath)}`,
			`if [ "$1" = "--version" ]; then printf '%s\\n' 'xcrun version 65.0'; exit 0; fi`,
			`if [ "$1" = "simctl" ] && [ "$2" = "list" ] && [ "$3" = "devices" ] && [ "$4" = "--json" ]; then`,
			`  if [ "${options.xcrunListFails ? 1 : 0}" = "1" ]; then exit 1; fi`,
			`  printf '%s\\n' ${printfLines(json)}`,
			"  exit 0",
			"fi",
			`if [ "$1" = "simctl" ] && [ "$2" = "shutdown" ]; then`,
			`  if [ "${options.xcrunShutdownFails ? 1 : 0}" = "1" ]; then exit 1; fi`,
			"  exit 0",
			"fi",
			"exit 1",
			"",
		].join("\n");
		await writeFile(xcrunPath, script, "utf8");
		await chmod(xcrunPath, 0o755);
	}

	if (options.includeAdb !== false) {
		const adbPath = join(binDir, "adb");
		const names = options.adbAvdNames ?? {
			"emulator-5554": "Pixel_9_API_35",
		};
		const cases = Object.entries(names).map(([serial, avd]) =>
			`    ${shQuote(serial)}) printf '%s\\n' ${shQuote(avd)} 'OK'; exit 0;;`
		).join("\n");
		const devices = options.adbDevices ?? adbDevicesOutput;
		const script = [
			"#!/bin/sh",
			`printf '%s\\n' "adb $*" >> ${shQuote(logPath)}`,
			`if [ "$1" = "--version" ]; then printf '%s\\n' 'Android Debug Bridge version 1.0.41'; exit 0; fi`,
			`if [ "$1" = "devices" ]; then`,
			`  if [ "${options.adbDevicesFails ? 1 : 0}" = "1" ]; then exit 1; fi`,
			`  printf '%s\\n' ${printfLines(devices)}`,
			"  exit 0",
			"fi",
			`if [ "$1" = "-s" ] && [ "$3" = "emu" ] && [ "$4" = "avd" ] && [ "$5" = "name" ]; then`,
			`  if [ "${
				options.adbAvdFails ? 1 : 0
			}" = "1" ]; then printf '%s\\n' 'error: device offline'; exit 0; fi`,
			'  case "$2" in',
			cases,
			"    *) exit 1;;",
			"  esac",
			"fi",
			`if [ "$1" = "-s" ] && [ "$3" = "emu" ] && [ "$4" = "kill" ]; then`,
			`  if [ "${options.adbKillFails ? 1 : 0}" = "1" ]; then exit 1; fi`,
			"  exit 0",
			"fi",
			"exit 1",
			"",
		].join("\n");
		await writeFile(adbPath, script, "utf8");
		await chmod(adbPath, 0o755);
	}

	if (options.includePs !== false) {
		const psPath = join(binDir, "ps");
		const output = options.psOutput ?? idleOldPs;
		const script = [
			"#!/bin/sh",
			`printf '%s\\n' "ps $*" >> ${shQuote(logPath)}`,
			`if [ "${
				options.psFailsWithEnv ? 1 : 0
			}" = "1" ] && { [ "$3" = "-E" ] || [ "$3" = "-e" ]; }; then exit 1; fi`,
			`printf '%s\\n' ${printfLines(output)}`,
			"exit 0",
			"",
		].join("\n");
		await writeFile(psPath, script, "utf8");
		await chmod(psPath, 0o755);
	}

	const originalPath = process.env.PATH ?? "";
	process.env.PATH = binDir;
	try {
		return await action({ binDir, logPath });
	} finally {
		process.env.PATH = originalPath;
		await rm(binDir, { recursive: true, force: true });
	}
}

async function readLog(logPath: string): Promise<string> {
	return await Bun.file(logPath).text();
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

async function captureOutput<T>(
	action: () => Promise<T>,
): Promise<{ result: T; output: string; errors: string }> {
	const logs: string[] = [];
	const errors: string[] = [];
	const originalLog = console.log;
	const originalError = console.error;
	console.log = (...args: unknown[]) => {
		logs.push(args.map(String).join(" "));
	};
	console.error = (...args: unknown[]) => {
		errors.push(args.map(String).join(" "));
	};
	try {
		const result = await action();
		return {
			result,
			output: logs.join("\n").replace(ANSI, ""),
			errors: errors.join("\n").replace(ANSI, ""),
		};
	} finally {
		console.log = originalLog;
		console.error = originalError;
	}
}

function processEntry(
	pid: number,
	command: string,
	rssBytes: number,
	elapsedSeconds: number | null = 3600,
	ppid = 1,
): ProcessEntry {
	return { pid, ppid, command, rssBytes, elapsedSeconds };
}

test("parseElapsedSeconds handles BSD etime formats", () => {
	expect(parseElapsedSeconds("03:04")).toBe(184);
	expect(parseElapsedSeconds("12:34:56")).toBe(45_296);
	expect(parseElapsedSeconds("2-10:30:00")).toBe(2 * 86400 + 10 * 3600 + 1800);
	expect(parseElapsedSeconds("1-00:00:01")).toBe(86401);
	expect(parseElapsedSeconds("bogus")).toBeNull();
	expect(parseElapsedSeconds("01:60:00")).toBeNull();
});

test("parsePsOutput parses realistic macOS rows and keeps env", () => {
	const rows = parsePsOutput(
		[
			"  410     1  4-12:00:00  1500000 /Applications/Xcode.app/launchd_sim -x SIMULATOR_UDID=abc",
			"not a process line",
			" 520 1 2-10:00:00 4000000 /Users/me/Android/qemu-system-aarch64 -avd Pixel_9_API_35",
			"",
		].join("\n"),
	);
	expect(rows).toHaveLength(2);
	expect(rows[0]).toEqual({
		pid: 410,
		ppid: 1,
		elapsedSeconds: 4 * 86400 + 12 * 3600,
		rssBytes: 1_500_000 * 1024,
		command: "/Applications/Xcode.app/launchd_sim -x SIMULATOR_UDID=abc",
	});
	expect(rows[1]?.elapsedSeconds).toBe(2 * 86400 + 10 * 3600);
});

test("readProcessTable falls back when ps rejects -E", async () => {
	await withFakeBin({
		includeXcrun: false,
		includeAdb: false,
		includePs: true,
		psOutput: idleOldPs,
		psFailsWithEnv: true,
	}, async ({ logPath }) => {
		const rows = await readProcessTable();
		expect(rows?.length).toBeGreaterThan(0);
		const log = await readLog(logPath);
		expect(log).toContain("ps -ax -ww -E -o");
		expect(log).toContain("ps -ax -ww -e -o");
		expect(log).toContain("ps -ax -ww -o");
	});
});

test("parseSimctlBootedDevices keeps only booted entries", () => {
	const devices = parseSimctlBootedDevices(
		simctlJson(
			"2026-12-21T00:00:00.000Z",
			JSON.stringify([{
				udid: "33333333-3333-4333-8333-333333333333",
				state: "Booted",
				name: "No boot date",
			}]),
		),
	);
	expect(devices).toHaveLength(2);
	expect(devices?.[0]).toEqual({
		udid: OLD_SIM,
		name: "iPhone 16 Pro",
		lastBootedAtMs: Date.parse("2026-12-21T00:00:00.000Z"),
	});
	expect(devices?.[1]?.lastBootedAtMs).toBeNull();
	expect(parseSimctlBootedDevices("not json")).toBeNull();
	expect(
		parseSimctlBootedDevices(
			`warning\n${simctlJson("2026-12-21T00:00:00.000Z")}`,
		),
	).toHaveLength(1);
});

test("parseAdbEmulatorDevices keeps only emulator transports", () => {
	const emulators = parseAdbEmulatorDevices(adbDevicesOutput);
	expect(emulators).toEqual([
		{
			serial: "emulator-5554",
			port: 5554,
			state: "device",
			avdName: null,
		},
	]);
	expect(parseAdbAvdName("Pixel_9_API_35\nOK\n")).toBe("Pixel_9_API_35");
	expect(parseAdbAvdName("error: device offline")).toBeNull();
	expect(parseAdbAvdName("OK")).toBeNull();
});

test("parseAvdArg and isEmulatorProcess recognize emulator commands", () => {
	const command5556 = parsePsOutput(REAL_PS_LINES.emulator5556)[0]?.command ??
		"";
	const command5572 = parsePsOutput(REAL_PS_LINES.emulator5572)[0]?.command ??
		"";
	expect(parseAvdArg(command5556)).toBe("whelmo-store-16x9");
	expect(parseAvdArg(command5572)).toBe("lk-spoken-34");
	expect(parseAvdArg(`emulator -avd="Pixel 9"`)).toBe("Pixel 9");
	expect(isEmulatorProcess(command5556)).toBe(true);
	expect(isEmulatorProcess(command5572)).toBe(true);
	expect(isEmulatorProcess("/Users/me/android/emulator/emulator -avd Foo"))
		.toBe(true);
	expect(isEmulatorProcess("adb -s emulator-5554 shell")).toBe(false);
});

test("unscopedClientTarget identifies clients that do not name a device", () => {
	expect(unscopedClientTarget("adb shell")).toBe("android");
	expect(unscopedClientTarget("adb -e logcat -v time")).toBe("android");
	expect(unscopedClientTarget("adb -s emulator-5554 shell")).toBeNull();
	expect(unscopedClientTarget("adb devices -l")).toBeNull();
	expect(unscopedClientTarget("xcrun simctl io booted screenshot out.png"))
		.toBe(
			"ios",
		);
	expect(unscopedClientTarget("xcrun simctl list devices --json")).toBeNull();
	expect(
		unscopedClientTarget(
			"xcrun simctl io 99999999-9999-4999-8999-999999999999 screenshot",
		),
	).toBeNull();
	expect(unscopedClientTarget("xcodebuild -scheme App test")).toBe("ios");
	expect(
		unscopedClientTarget("xcodebuild -destination 'platform=macOS' build"),
	).toBeNull();
	expect(
		unscopedClientTarget(
			`xcodebuild -destination 'platform=iOS Simulator,id=${OLD_SIM}' test`,
		),
	).toBeNull();
	expect(unscopedClientTarget("flutter run")).toBe("all");
	expect(unscopedClientTarget("flutter test -d emulator-5554")).toBeNull();
	expect(unscopedClientTarget("patrol test")).toBe("all");
	expect(unscopedClientTarget("agent-device open")).toBe("all");
	expect(unscopedClientTarget("node /tmp/agent-device/index.js")).toBe("all");
	expect(unscopedClientTarget("bash -lc echo hi")).toBeNull();
});

test("planDeviceCleanup selects only old idle devices", () => {
	const processes = parsePsOutput(idleOldPs);
	const decisions = planDeviceCleanup({
		simulators: [{
			udid: OLD_SIM,
			name: "iPhone 16 Pro",
			lastBootedAtMs: Date.parse("2026-12-21T00:00:00.000Z"),
		}],
		emulators: [{
			serial: "emulator-5554",
			port: 5554,
			state: "device",
			avdName: "Pixel_9_API_35",
		}],
		processes,
		thresholdHours: DEFAULT_DEVICE_IDLE_HOURS,
		nowMs: NOW,
	});
	expect(decisions.map((device) => device.eligible)).toEqual([true, true]);
	expect(decisions[0]?.memoryBytes).toBe(2_000_000 * 1024);
	expect(decisions[1]?.memoryBytes).toBe(4_000_000 * 1024);
	expect(decisions[1]?.ageSeconds).toBe(2 * 86400 + 10 * 3600);
});

test("planDeviceCleanup keeps young, in-use, unknown, and unscoped devices", () => {
	const simBase = {
		udid: OLD_SIM,
		name: "iPhone 16 Pro",
		lastBootedAtMs: Date.parse("2026-12-21T00:00:00.000Z"),
	};
	const emuBase = {
		serial: "emulator-5554",
		port: 5554,
		state: "device",
		avdName: "Pixel_9_API_35",
	};
	const baseProcesses: ProcessEntry[] = [
		processEntry(410, `launchd_sim SIMULATOR_UDID=${OLD_SIM}`, 1_000_000),
		processEntry(
			520,
			"/Users/me/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd Pixel_9_API_35",
			2_000_000,
			2 * 86400 + 10 * 3600,
		),
	];

	const young = planDeviceCleanup({
		simulators: [{
			...simBase,
			lastBootedAtMs: NOW - 90 * 60 * 1000,
		}],
		emulators: [{
			...emuBase,
			port: 5554,
		}],
		processes: [
			baseProcesses[0]!,
			processEntry(
				521,
				"/Users/me/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd Pixel_9_API_35",
				2_000_000,
				90 * 60,
			),
		],
		thresholdHours: 6,
		nowMs: NOW,
	});
	expect(young[0]?.eligible).toBe(false);
	expect(young[0]?.keepReasons.join(" ")).toContain("younger than 6h");
	expect(young[1]?.eligible).toBe(false);
	expect(young[1]?.keepReasons.join(" ")).toContain("younger than 6h");

	const override = planDeviceCleanup({
		simulators: [{
			...simBase,
			lastBootedAtMs: NOW - 90 * 60 * 1000,
		}],
		emulators: [],
		processes: [baseProcesses[0]!],
		thresholdHours: 1,
		nowMs: NOW,
	});
	expect(override[0]?.eligible).toBe(true);

	const inUse = planDeviceCleanup({
		simulators: [simBase],
		emulators: [emuBase],
		processes: [
			...baseProcesses,
			processEntry(
				700,
				`xcodebuild -destination 'platform=iOS Simulator,id=${OLD_SIM}' test`,
				300_000,
			),
			processEntry(701, "adb -s emulator-5554 logcat", 80_000),
		],
		thresholdHours: 6,
		nowMs: NOW,
	});
	expect(inUse[0]?.eligible).toBe(false);
	expect(inUse[0]?.keepReasons.join(" ")).toContain("xcodebuild");
	expect(inUse[1]?.eligible).toBe(false);
	expect(inUse[1]?.keepReasons.join(" ")).toContain("adb");

	const unscoped = planDeviceCleanup({
		simulators: [simBase],
		emulators: [emuBase],
		processes: [
			...baseProcesses,
			processEntry(702, "adb shell", 20_000),
			processEntry(703, "flutter run", 100_000),
		],
		thresholdHours: 6,
		nowMs: NOW,
	});
	expect(unscoped[0]?.eligible).toBe(false);
	expect(unscoped[0]?.keepReasons.join(" ")).toContain("unscoped");
	expect(unscoped[1]?.eligible).toBe(false);
	expect(unscoped[1]?.keepReasons.join(" ")).toContain("unscoped");

	const unavailable = planDeviceCleanup({
		simulators: [simBase],
		emulators: [emuBase],
		processes: null,
		thresholdHours: 6,
		nowMs: NOW,
	});
	expect(unavailable.every((device) => !device.eligible)).toBe(true);
	expect(unavailable[0]?.keepReasons).toContain(
		"process table unavailable (cannot verify live clients)",
	);

	const unknown = planDeviceCleanup({
		simulators: [{
			udid: "44444444-4444-4444-8444-444444444444",
			name: "No Age",
			lastBootedAtMs: null,
		}],
		emulators: [{
			serial: "emulator-5556",
			port: 5556,
			state: "offline",
			avdName: null,
		}],
		processes: [
			processEntry(1, "/sbin/launchd", 100_000),
		],
		thresholdHours: 6,
		nowMs: NOW,
	});
	expect(unknown[0]?.keepReasons).toContain("age unknown");
	expect(unknown[0]?.eligible).toBe(false);
	expect(unknown[1]?.keepReasons.join(" ")).toContain("adb state");
	expect(unknown[1]?.keepReasons).toContain(
		"AVD name unknown (cannot verify live clients)",
	);
});

test("planDeviceCleanup handles simulator apps, fallback age, AVD derivation, and self", () => {
	const appProcess = processEntry(
		800,
		`/Users/me/Library/Developer/CoreSimulator/Devices/${OLD_SIM}/data/Containers/Bundle/Application/ABC/App.app/App SIMULATOR_UDID=${OLD_SIM}`,
		500_000,
	);
	const decision = planDeviceCleanup({
		simulators: [{
			udid: OLD_SIM,
			name: "iPhone 16 Pro",
			lastBootedAtMs: null,
		}],
		emulators: [{
			serial: "emulator-5554",
			port: 5554,
			state: "device",
			avdName: null,
		}],
		processes: [
			processEntry(1, "/sbin/launchd", 100_000),
			processEntry(
				410,
				`launchd_sim -x SIMULATOR_UDID=${OLD_SIM}`,
				1_000_000,
				4 * 86400,
			),
			appProcess,
			processEntry(
				520,
				"/Users/me/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd Pixel_9_API_35",
				2_000_000,
				2 * 86400,
			),
			// This is the current process and must be ignored.
			processEntry(999, `cat ${OLD_SIM}`, 100, 86400 * 9),
		],
		thresholdHours: 6,
		nowMs: NOW,
		selfPid: 999,
	});
	expect(decision[0]?.ageSeconds).toBe(4 * 86400);
	expect(decision[0]?.memoryBytes).toBe(1_500_000);
	expect(decision[0]?.eligible).toBe(true);
	expect(decision[0]?.liveClients).toEqual([]);
	expect(decision[1]?.name).toBe("Pixel_9_API_35");
	expect(decision[1]?.eligible).toBe(true);
});

test("real macOS ps lines: old idle emulators are eligible with age and memory", () => {
	const processes = parsePsOutput(
		[REAL_PS_LINES.emulator5556, REAL_PS_LINES.emulator5572, ""].join("\n"),
	);
	const decisions = planDeviceCleanup({
		simulators: [],
		emulators: [
			{ serial: "emulator-5556", port: 5556, state: "device", avdName: null },
			{ serial: "emulator-5572", port: 5572, state: "device", avdName: null },
		],
		processes,
		thresholdHours: DEFAULT_DEVICE_IDLE_HOURS,
		nowMs: NOW,
	});
	expect(decisions.map((device) => device.eligible)).toEqual([true, true]);
	expect(decisions[0]).toMatchObject({
		name: "whelmo-store-16x9",
		ageSeconds: parseElapsedSeconds("02-13:04:59"),
		memoryBytes: 304_208 * 1024,
		liveClients: [],
		keepReasons: [],
	});
	expect(decisions[1]).toMatchObject({
		name: "lk-spoken-34",
		ageSeconds: parseElapsedSeconds("14:42:41"),
		memoryBytes: 1_399_312 * 1024,
		liveClients: [],
		keepReasons: [],
	});
});

test("real macOS ps lines: old simulator with only apps and notifyutil watcher is eligible", () => {
	const processes = parsePsOutput(
		[
			REAL_PS_LINES.launchdSim,
			REAL_PS_LINES.insetsApp,
			REAL_PS_LINES.app,
			REAL_PS_LINES.disclaimerWatcher,
			REAL_PS_LINES.simctlWatcher,
			"",
		].join("\n"),
	);
	const [decision] = planDeviceCleanup({
		simulators: [{
			udid: OLD_SIM,
			name: "iPhone 16 Pro",
			lastBootedAtMs: Date.parse("2026-12-21T00:00:00.000Z"),
		}],
		emulators: [],
		processes,
		thresholdHours: DEFAULT_DEVICE_IDLE_HOURS,
		nowMs: NOW,
	});
	expect(decision?.eligible).toBe(true);
	expect(decision?.liveClients).toEqual([]);
	expect(decision?.keepReasons).toEqual([]);
	expect(decision?.memoryBytes).toBe((21_568 + 21_504 + 66_032) * 1024);
	expect(formatDeviceAge(decision?.ageSeconds ?? 0)).toBe("4d 12h");
});

test("real macOS ps lines: xcodebuild keeps the simulator", () => {
	const processes = parsePsOutput(
		[
			REAL_PS_LINES.launchdSim,
			REAL_PS_LINES.insetsApp,
			REAL_PS_LINES.app,
			REAL_PS_LINES.xcodebuild,
			REAL_PS_LINES.earsRunner,
			"",
		].join("\n"),
	);
	const [decision] = planDeviceCleanup({
		simulators: [{
			udid: OLD_SIM,
			name: "iPhone 16 Pro",
			lastBootedAtMs: Date.parse("2026-12-21T00:00:00.000Z"),
		}],
		emulators: [],
		processes,
		thresholdHours: DEFAULT_DEVICE_IDLE_HOURS,
		nowMs: NOW,
	});
	expect(decision?.eligible).toBe(false);
	expect(decision?.liveClients).toEqual(["xcodebuild (pid 22836)"]);
	expect(decision?.keepReasons).toEqual(["in use by xcodebuild (pid 22836)"]);
});

test("real macOS ps lines: adb logcat keeps its emulator", () => {
	const processes = parsePsOutput(
		[
			REAL_PS_LINES.emulator5556,
			REAL_PS_LINES.emulator5572,
			psLine(900, 1, "10:00", 20_000, "adb -s emulator-5556 logcat -v time"),
			"",
		].join("\n"),
	);
	const decisions = planDeviceCleanup({
		simulators: [],
		emulators: [
			{
				serial: "emulator-5556",
				port: 5556,
				state: "device",
				avdName: "whelmo-store-16x9",
			},
			{
				serial: "emulator-5572",
				port: 5572,
				state: "device",
				avdName: "lk-spoken-34",
			},
		],
		processes,
		thresholdHours: DEFAULT_DEVICE_IDLE_HOURS,
		nowMs: NOW,
	});
	expect(decisions[0]?.eligible).toBe(false);
	expect(decisions[0]?.liveClients).toEqual(["adb (pid 900)"]);
	expect(decisions[0]?.keepReasons).toEqual(["in use by adb (pid 900)"]);
	expect(decisions[1]?.eligible).toBe(true);
});

test("only the passive notifyutil -w watcher form is ignored", () => {
	expect(isPassiveSimulatorWatcher(REAL_PS_LINES.disclaimerWatcher, OLD_SIM))
		.toBe(true);
	expect(isPassiveSimulatorWatcher(REAL_PS_LINES.simctlWatcher, OLD_SIM))
		.toBe(true);
	expect(
		isPassiveSimulatorWatcher(
			`xcrun simctl spawn ${OLD_SIM} notifyutil -p com.example.active`,
			OLD_SIM,
		),
	).toBe(false);
	expect(
		isPassiveSimulatorWatcher(
			`xcrun simctl spawn ${OLD_SIM} launchctl list`,
			OLD_SIM,
		),
	).toBe(false);

	const processes = parsePsOutput(
		[
			REAL_PS_LINES.launchdSim,
			REAL_PS_LINES.app,
			psLine(
				901,
				1,
				"01:00",
				1_000,
				`xcrun simctl spawn ${OLD_SIM} notifyutil -p com.example.active`,
			),
			"",
		].join("\n"),
	);
	const [decision] = planDeviceCleanup({
		simulators: [{
			udid: OLD_SIM,
			name: "iPhone 16 Pro",
			lastBootedAtMs: Date.parse("2026-12-21T00:00:00.000Z"),
		}],
		emulators: [],
		processes,
		thresholdHours: DEFAULT_DEVICE_IDLE_HOURS,
		nowMs: NOW,
	});
	expect(decision?.eligible).toBe(false);
	expect(decision?.keepReasons.join(" ")).toContain("in use by");
});

test("fseventsd helpers warn only above 4 GiB without acting", () => {
	const processes = parsePsOutput(
		[
			psLine(
				120,
				1,
				"01:00:00",
				23_068_672,
				"/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/FSEvents.framework/Versions/A/Support/fseventsd",
			),
			"",
		].join("\n"),
	);
	const bytes = fseventsdBytes(processes);
	expect(bytes).toBe(23_068_672 * 1024);
	expect(fseventsdWarningMessage(bytes)).toContain("fseventsd");
	expect(fseventsdWarningMessage(bytes)).toContain("sudo");
	expect(fseventsdWarningMessage(FSEVENTSD_WARN_BYTES)).toBeNull();
	expect(fseventsdWarningMessage(null)).toBeNull();
	expect(
		fseventsdBytes(parsePsOutput(psLine(1, 0, "01:00", 100, "/sbin/launchd"))),
	)
		.toBeNull();
});

test("cleanDevices is a no-op on Linux", async () => {
	await withFakeBin({}, async ({ logPath }) => {
		const { result, output } = await captureOutput(() =>
			cleanDevices({ apply: true, platform: "linux" })
		);
		expect(result).toEqual({ freed: 0, failed: false });
		expect(output).toContain("macOS-only");
		expect(await readLog(logPath)).toBe("");
	});
});

test("preview lists old idle devices with age and memory but never mutates", async () => {
	await withFakeBin({}, async ({ logPath }) => {
		const { result, output } = await captureOutput(() =>
			cleanDevices({ apply: false, platform: "darwin", now: NOW })
		);
		expect(result).toEqual({ freed: 0, failed: false });
		expect(output).toContain("iPhone 16 Pro");
		expect(output).toContain("Pixel_9_API_35");
		expect(output).toContain("up 4d 12h");
		expect(output).toContain("up 2d 10h");
		expect(output).toMatch(/GB RSS/);
		expect(output).toContain(
			"would shut down (booted > 6h, no detected client now)",
		);
		expect(output).toContain(
			"2 device(s) booted more than 6h ago with no detected client",
		);
		expect(output).toContain("paused sessions may qualify");
		const log = await readLog(logPath);
		expect(log).toContain("xcrun simctl list devices --json");
		expect(log).toContain("adb devices -l");
		expect(log).toContain("adb -s emulator-5554 emu avd name");
		expect(log).not.toContain("simctl shutdown");
		expect(log).not.toContain("emu kill");
	});
});

test("apply shuts down only old idle devices", async () => {
	await withFakeBin({}, async ({ logPath }) => {
		const { result, output } = await captureOutput(() =>
			cleanDevices({ apply: true, platform: "darwin", now: NOW })
		);
		expect(result).toEqual({ freed: 0, failed: false });
		expect(output).toContain("Shut down simulator iPhone 16 Pro");
		expect(output).toContain("Shut down emulator Pixel_9_API_35");
		const log = await readLog(logPath);
		expect(log).toContain(`xcrun simctl shutdown ${OLD_SIM}`);
		expect(log).toContain("adb -s emulator-5554 emu kill");
	});
});

test("young devices are kept and apply mutates nothing", async () => {
	await withFakeBin({
		xcrunJson: simctlJson("2026-12-25T10:30:00.000Z"),
		psOutput: youngPs,
	}, async ({ logPath }) => {
		const { result, output } = await captureOutput(() =>
			cleanDevices({
				apply: true,
				platform: "darwin",
				now: NOW,
				hours: DEFAULT_DEVICE_IDLE_HOURS,
			})
		);
		expect(result).toEqual({ freed: 0, failed: false });
		expect(output).toContain("kept (younger than 6h)");
		expect(output).not.toContain("would shut down");
		expect(output).toContain(
			"No devices booted more than 6h ago with no detected client",
		);
		const log = await readLog(logPath);
		expect(log).not.toContain("simctl shutdown");
		expect(log).not.toContain("emu kill");
	});
});

test("in-use devices are kept and apply mutates nothing", async () => {
	await withFakeBin({ psOutput: inUsePs }, async ({ logPath }) => {
		const { result, output } = await captureOutput(() =>
			cleanDevices({ apply: true, platform: "darwin", now: NOW })
		);
		expect(result).toEqual({ freed: 0, failed: false });
		expect(output).toContain("kept (in use by xcodebuild");
		expect(output).toContain("kept (in use by adb");
		const log = await readLog(logPath);
		expect(log).not.toContain("simctl shutdown");
		expect(log).not.toContain("emu kill");
	});
});

test("missing xcrun or adb skips that platform and handles the other", async () => {
	await withFakeBin({ includeXcrun: false }, async ({ logPath }) => {
		const { output } = await captureOutput(() =>
			cleanDevices({ apply: false, platform: "darwin", now: NOW })
		);
		expect(output).toContain("xcrun not found; skipping iOS simulators");
		expect(output).toContain("emulator Pixel_9_API_35");
		expect(output).toContain("would shut down");
		const log = await readLog(logPath);
		expect(log).not.toContain("xcrun");
	});

	await withFakeBin({ includeAdb: false }, async ({ logPath }) => {
		const { output } = await captureOutput(() =>
			cleanDevices({ apply: false, platform: "darwin", now: NOW })
		);
		expect(output).toContain("adb not found; skipping Android emulators");
		expect(output).toContain("simulator iPhone 16 Pro");
		expect(output).toContain("would shut down");
		const log = await readLog(logPath);
		expect(log).not.toContain("adb");
	});

	await withFakeBin({
		includeXcrun: false,
		includeAdb: false,
		includePs: false,
	}, async ({ logPath }) => {
		const { result, output } = await captureOutput(() =>
			cleanDevices({ apply: true, platform: "darwin", now: NOW })
		);
		expect(result).toEqual({ freed: 0, failed: false });
		expect(output).toContain("xcrun not found");
		expect(output).toContain("adb not found");
		expect(output).toContain(
			"No booted iOS simulators or running Android emulators",
		);
		expect(await readLog(logPath)).toBe("");
	});
});

test("missing ps keeps every device even with --apply", async () => {
	await withFakeBin({ includePs: false }, async ({ logPath }) => {
		const { result, output } = await captureOutput(() =>
			cleanDevices({ apply: true, platform: "darwin", now: NOW })
		);
		expect(result).toEqual({ freed: 0, failed: false });
		expect(output).toContain(
			"ps unavailable; keeping all devices (cannot verify live clients)",
		);
		expect(output).toContain(
			"kept (process table unavailable (cannot verify live clients); age unknown)",
		);
		const log = await readLog(logPath);
		expect(log).not.toContain("simctl shutdown");
		expect(log).not.toContain("emu kill");
	});
});

test("failing discovery and AVD queries keep devices safely", async () => {
	await withFakeBin({
		xcrunListFails: true,
		adbDevicesFails: true,
	}, async ({ logPath }) => {
		const { result, output } = await captureOutput(() =>
			cleanDevices({ apply: true, platform: "darwin", now: NOW })
		);
		expect(result).toEqual({ freed: 0, failed: false });
		expect(output).toContain("Could not list booted iOS simulators");
		expect(output).toContain("Could not list running Android emulators");
		const log = await readLog(logPath);
		expect(log).not.toContain("simctl shutdown");
		expect(log).not.toContain("emu kill");
	});

	await withFakeBin({
		adbAvdFails: true,
		psOutput: [
			psLine(1, 0, "10-00:00:00", 20_000, "/sbin/launchd"),
			simulatorProcess(410, 1, "4-12:00:00", 1_500_000, OLD_SIM),
			"",
		].join("\n"),
	}, async ({ logPath }) => {
		const { result, output } = await captureOutput(() =>
			cleanDevices({ apply: true, platform: "darwin", now: NOW })
		);
		expect(result).toEqual({ freed: 0, failed: false });
		expect(output).toContain("AVD name unknown");
		const log = await readLog(logPath);
		expect(log).not.toContain("emu kill");
	});
});

test("apply reports failed shutdowns without throwing", async () => {
	await withFakeBin({
		xcrunShutdownFails: true,
		adbKillFails: true,
	}, async ({ logPath }) => {
		const { result, output, errors } = await captureOutput(() =>
			cleanDevices({ apply: true, platform: "darwin", now: NOW })
		);
		expect(result).toEqual({ freed: 0, failed: true });
		expect(output).not.toContain("Shut down");
		expect(errors).toContain("Failed to shut down simulator");
		expect(errors).toContain("Failed to shut down emulator");
		const log = await readLog(logPath);
		expect(log).toContain("emu kill");
	});
});

test("a failed shutdown does not prevent attempts on other devices", async () => {
	await withFakeBin({ xcrunShutdownFails: true }, async ({ logPath }) => {
		const { result, output, errors } = await captureOutput(() =>
			cleanDevices({ apply: true, platform: "darwin", now: NOW })
		);
		expect(result).toEqual({ freed: 0, failed: true });
		expect(errors).toContain("Failed to shut down simulator");
		expect(output).toContain("Shut down emulator Pixel_9_API_35");
		const log = await readLog(logPath);
		expect(log).toContain(`xcrun simctl shutdown ${OLD_SIM}`);
		expect(log).toContain("adb -s emulator-5554 emu kill");
	});
});

test("fseventsd warning prints without running sudo or signals", async () => {
	const psOutput = [
		psLine(
			120,
			1,
			"01:00:00",
			23_068_672,
			"/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/FSEvents.framework/Versions/A/Support/fseventsd",
		),
		"",
	].join("\n");
	await withFakeBin({
		includeXcrun: false,
		includeAdb: false,
		psOutput,
	}, async ({ logPath }) => {
		const { output } = await captureOutput(() =>
			cleanDevices({ apply: false, platform: "darwin", now: NOW })
		);
		expect(output).toContain("fseventsd is using 22 GB RSS");
		expect(output).toContain("sudo");
		const log = await readLog(logPath);
		expect(log).not.toContain("sudo");
		expect(log).not.toContain("killall");
		expect(log).toContain("ps -ax -ww -E");
	});
});

test("warnFseventsdMemory accepts a preloaded process table", async () => {
	const { output } = await captureOutput(() =>
		warnFseventsdMemory([
			processEntry(
				120,
				"/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/FSEvents.framework/Versions/A/Support/fseventsd",
				23_068_672 * 1024,
			),
		])
	);
	expect(output).toContain("fseventsd is using 22 GB RSS");
	const quiet = await captureOutput(() =>
		warnFseventsdMemory([processEntry(1, "/sbin/launchd", 100_000)])
	);
	expect(quiet.output).toBe("");
	expect(await warnFseventsdMemory(null)).toBeNull();
});

test("category selection excludes devices unless explicitly requested", () => {
	expect(cleanCategoryWanted([], "devices")).toBe(false);
	expect(cleanCategoryWanted([], "sessions")).toBe(true);
	expect(cleanCategoryWanted(["sessions"], "devices")).toBe(false);
	expect(cleanCategoryWanted(["devices"], "devices")).toBe(true);
	expect(cleanCategoryWanted(["devices"], "sessions")).toBe(false);
	expect(cleanCategoryWanted(["devices", "sessions"], "sessions")).toBe(true);
});

test("device hours validate non-negative finite values", () => {
	expect(validateDeviceHours(DEFAULT_DEVICE_IDLE_HOURS)).toBeNull();
	expect(validateDeviceHours(0)).toBeNull();
	expect(validateDeviceHours(1.5)).toBeNull();
	expect(validateDeviceHours(-1)).toContain("--device-hours");
	expect(validateDeviceHours(Number.NaN)).toContain("--device-hours");
});

test("formatDeviceAge formats days, hours, minutes, and seconds", () => {
	expect(formatDeviceAge(0)).toBe("0s");
	expect(formatDeviceAge(45)).toBe("45s");
	expect(formatDeviceAge(60 * 45)).toBe("45m");
	expect(formatDeviceAge(3600 * 2 + 600)).toBe("2h 10m");
	expect(formatDeviceAge(86400 * 2)).toBe("2d");
	expect(formatDeviceAge(86400 * 2 + 3600 * 3)).toBe("2d 3h");
});

test("shutdown helpers fail safely when binaries are missing", async () => {
	await withFakeBin({
		includeXcrun: false,
		includeAdb: false,
		includePs: false,
	}, async () => {
		expect(await shutdownSimulator(OLD_SIM)).toBe(false);
		expect(await shutdownEmulator("emulator-5554")).toBe(false);
		expect(await queryAdbAvdName("emulator-5554")).toBeNull();
		expect(await readProcessTable()).toBeNull();
	});
});

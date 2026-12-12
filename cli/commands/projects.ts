/**
 * `dot projects` — converge every machine on one canonical project layout.
 *
 * The MacBook, the Linux box, and the Mac minis each keep repositories under a
 * different root and had accumulated a different subset, so work started on
 * one machine was simply absent on the others. The checked-in manifest in
 * `lib/projects_manifest.ts` is the single source of truth: `status` reports
 * drift against it, `sync` clones what is missing without touching anything
 * that already exists, and `capture` turns a machine back into a candidate
 * manifest for review rather than rewriting the manifest in place.
 *
 * `--fleet` runs the same operation on every online Tailscale peer over
 * `/bin/sh -s`, so a Nushell login shell on a mini changes nothing.
 */

import { Command } from "@jsr/cliffy__command";
import {
	printError,
	printHeader,
	printInfo,
	printSuccess,
	printWarning,
} from "../lib/config.ts";
import {
	buildSshProbeCommand,
	buildSshProjectsCommand,
	DEFAULT_PROBE_TIMEOUT_MS,
	defaultExecCapture,
	type DiscoveredHost,
	discoverTailscalePeers,
	parseProbeOutput,
	runWithConcurrency,
	type SupportedFleetOs,
} from "../lib/fleet.ts";
import { exists } from "../lib/fs.ts";
import { displayPath } from "../lib/platform.ts";
import {
	captureManifest,
	planProjects,
	type ProjectPlan,
	projectRoot,
	syncProjects,
} from "../lib/projects.ts";
import {
	PROJECT_MANIFEST,
	type ProjectEntry,
} from "../lib/projects_manifest.ts";

/** Hosts queried in parallel by `--fleet`. */
const FLEET_CONCURRENCY = 4;

/** Per-host budget for a `dot projects` query; clones can be slow. */
const FLEET_PROJECTS_TIMEOUT_MS = 2 * 60 * 1000;

interface RemoteStatus {
	root: string;
	present: number;
	missing: number;
	conflicts: number;
	occupied: number;
}

interface RemoteFailure {
	path: string;
	error: string;
}

interface RemoteSync {
	root: string;
	cloned: string[];
	failed: RemoteFailure[];
}

interface HostResult<T> {
	host: string;
	os: SupportedFleetOs;
	ok: boolean;
	value?: T;
	error?: string;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseStatusJson(stdout: string): Parsed<RemoteStatus> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch (error) {
		return { ok: false, error: `invalid JSON: ${errorMessage(error)}` };
	}
	if (!isRecord(parsed)) return { ok: false, error: "expected a JSON object" };

	const root = typeof parsed.root === "string" ? parsed.root : null;
	const present = finiteNumber(parsed.present);
	const missing = finiteNumber(parsed.missing);
	const conflicts = finiteNumber(parsed.conflicts);
	const occupied = finiteNumber(parsed.occupied);
	if (
		root === null || present === null || missing === null ||
		conflicts === null || occupied === null
	) {
		return { ok: false, error: "missing project status fields" };
	}
	return {
		ok: true,
		value: { root, present, missing, conflicts, occupied },
	};
}

function parseRemoteFailure(value: unknown): RemoteFailure | null {
	if (!isRecord(value)) return null;
	const path = typeof value.path === "string" ? value.path : null;
	const error = typeof value.error === "string" ? value.error : null;
	if (path === null || error === null) return null;
	return { path, error };
}

function parseSyncJson(stdout: string): Parsed<RemoteSync> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch (error) {
		return { ok: false, error: `invalid JSON: ${errorMessage(error)}` };
	}
	if (!isRecord(parsed)) return { ok: false, error: "expected a JSON object" };

	const root = typeof parsed.root === "string" ? parsed.root : null;
	const cloned = Array.isArray(parsed.cloned) &&
			parsed.cloned.every((item): item is string => typeof item === "string")
		? parsed.cloned
		: null;
	const failures = Array.isArray(parsed.failed)
		? parsed.failed.map(parseRemoteFailure)
		: null;
	if (
		root === null || cloned === null || failures === null ||
		failures.some((failure) => failure === null)
	) {
		return { ok: false, error: "missing project sync fields" };
	}
	return {
		ok: true,
		value: {
			root,
			cloned,
			failed: failures.filter(
				(failure): failure is RemoteFailure => failure !== null,
			),
		},
	};
}

function failedHost<T>(
	candidate: DiscoveredHost,
	error: string,
): HostResult<T> {
	return { host: candidate.host, os: candidate.os, ok: false, error };
}

function firstLine(text: string): string {
	return text.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0) ?? "";
}

/**
 * Probe one peer for `dot`, then run a fixed `dot projects` action over
 * `/bin/sh -s` and parse its JSON.
 *
 * A valid payload wins over a non-zero exit code: `status` exits 1 when the
 * host has drifted and `sync` exits 1 when a clone failed, but both still
 * print the result this command needs.
 */
async function runProjectsOnHost<T>(
	candidate: DiscoveredHost,
	allowedHosts: ReadonlySet<string>,
	mode: "status" | "sync",
	parse: (stdout: string) => Parsed<T>,
): Promise<HostResult<T>> {
	const execCapture = defaultExecCapture;
	const probe = parseProbeOutput(
		await execCapture(
			buildSshProbeCommand(candidate.host, allowedHosts),
			{ timeoutMs: DEFAULT_PROBE_TIMEOUT_MS },
		),
	);
	if (probe.kind !== "ready" || probe.dotPath === null) {
		return failedHost(candidate, probe.reason ?? probe.kind);
	}

	const capture = await execCapture(
		buildSshProjectsCommand(candidate.host, probe.dotPath, mode, allowedHosts),
		{ timeoutMs: FLEET_PROJECTS_TIMEOUT_MS },
	);
	if (capture.spawnError) return failedHost(candidate, capture.spawnError);
	if (capture.timedOut) return failedHost(candidate, "timed out");

	const parsed = capture.stdout.trim() ? parse(capture.stdout) : null;
	if (parsed?.ok) {
		return {
			host: candidate.host,
			os: candidate.os,
			ok: true,
			value: parsed.value,
		};
	}
	if (capture.exitCode !== 0) {
		const detail = firstLine(capture.stderr);
		return failedHost(candidate, detail || `exit ${capture.exitCode}`);
	}
	return failedHost(
		candidate,
		parsed?.ok === false ? parsed.error : "empty response",
	);
}

async function runFleet<T>(
	mode: "status" | "sync",
	parse: (stdout: string) => Parsed<T>,
): Promise<{ hosts: HostResult<T>[]; discovered: number }> {
	const { candidates } = await discoverTailscalePeers();
	const allowedHosts = new Set(candidates.map((candidate) => candidate.host));
	const hosts: HostResult<T>[] = [];
	await runWithConcurrency(candidates, FLEET_CONCURRENCY, async (candidate) => {
		hosts.push(await runProjectsOnHost(candidate, allowedHosts, mode, parse));
	});
	hosts.sort((a, b) => a.host.localeCompare(b.host));
	return { hosts, discovered: candidates.length };
}

async function fleetStatus(json: boolean): Promise<void> {
	const { hosts, discovered } = await runFleet("status", parseStatusJson);
	if (json) {
		console.log(JSON.stringify({ hosts }, null, 2));
	} else if (discovered === 0) {
		printWarning("No online macOS/Linux Tailscale peers found");
	} else {
		printHeader(
			`Project layout across ${hosts.length} fleet host${
				hosts.length === 1 ? "" : "s"
			}`,
		);
		for (const result of hosts) {
			if (!result.ok || !result.value) {
				printError(`${result.host}: ${result.error ?? "failed"}`);
				continue;
			}
			const { present, missing, conflicts, occupied } = result.value;
			const summary =
				`${present} present, ${missing} missing, ${conflicts} conflicts, ${occupied} occupied`;
			if (missing + conflicts + occupied === 0) {
				printSuccess(`${result.host}: ${summary}`);
			} else {
				printWarning(`${result.host}: ${summary}`);
			}
		}
	}

	const drifted = hosts.some((result) =>
		!result.ok || !result.value ||
		result.value.missing + result.value.conflicts + result.value.occupied >
			0
	);
	if (drifted) process.exitCode = 1;
}

async function fleetSync(json: boolean): Promise<void> {
	const { hosts, discovered } = await runFleet("sync", parseSyncJson);
	if (json) {
		console.log(JSON.stringify({ hosts }, null, 2));
	} else if (discovered === 0) {
		printWarning("No online macOS/Linux Tailscale peers found");
	} else {
		printHeader(
			`Converging ${hosts.length} fleet host${
				hosts.length === 1 ? "" : "s"
			} on the project manifest`,
		);
		for (const result of hosts) {
			if (!result.ok || !result.value) {
				printError(`${result.host}: ${result.error ?? "failed"}`);
				continue;
			}
			const { cloned, failed } = result.value;
			const summary = `${cloned.length} cloned, ${failed.length} failed`;
			if (failed.length === 0) printSuccess(`${result.host}: ${summary}`);
			else printWarning(`${result.host}: ${summary}`);
			for (const failure of failed) {
				printError(`  ${result.host}: ${failure.path}: ${failure.error}`);
			}
		}
	}

	const failed = hosts.some((result) =>
		!result.ok || !result.value || result.value.failed.length > 0
	);
	if (failed) process.exitCode = 1;
}

function describeEntry(entry: ProjectPlan): string {
	switch (entry.state) {
		case "missing":
			return `missing   ${entry.path}  (${entry.origin})`;
		case "conflict":
			return `conflict  ${entry.path}  (expected ${entry.origin}, found ${
				entry.foundOrigin ?? "no origin"
			})`;
		case "occupied":
			return `occupied  ${entry.path}  (exists but is not a git checkout)`;
		case "present":
			return `present   ${entry.path}`;
	}
}

async function localStatus(json: boolean): Promise<void> {
	const root = projectRoot();
	const plan = await planProjects(root, PROJECT_MANIFEST);

	if (json) {
		console.log(JSON.stringify(
			{
				root,
				present: plan.present,
				missing: plan.missing,
				conflicts: plan.conflicts,
				occupied: plan.occupied,
				entries: plan.entries,
			},
			null,
			2,
		));
	} else {
		printHeader(`Project layout at ${displayPath(root)}`);
		for (const entry of plan.entries) {
			if (entry.state === "present") continue;
			if (entry.state === "missing") printInfo(describeEntry(entry));
			else printWarning(describeEntry(entry));
		}
		const summary =
			`${plan.present} present, ${plan.missing} missing, ${plan.conflicts} conflicts, ${plan.occupied} occupied`;
		if (plan.missing + plan.conflicts + plan.occupied === 0) {
			printSuccess(summary);
		} else {
			printWarning(summary);
		}
	}

	if (plan.missing + plan.conflicts + plan.occupied > 0) process.exitCode = 1;
}

async function localSync(apply: boolean, json: boolean): Promise<void> {
	const root = projectRoot();
	const plan = await planProjects(root, PROJECT_MANIFEST);
	const planned = plan.entries
		.filter((entry) => entry.state === "missing")
		.map((entry) => entry.absolutePath);
	const result = await syncProjects(plan, { apply });

	if (json) {
		console.log(JSON.stringify(
			{
				root,
				apply,
				planned,
				cloned: result.cloned,
				failed: result.failed,
			},
			null,
			2,
		));
	} else {
		printHeader(
			`Projects at ${displayPath(root)}${
				apply ? "" : " (dry run — pass --apply to clone)"
			}`,
		);
		if (apply) {
			for (const path of result.cloned) {
				printSuccess(`Cloned ${displayPath(path)}`);
			}
			for (const failure of result.failed) {
				printError(
					`Failed to clone ${displayPath(failure.path)}: ${failure.error}`,
				);
			}
			if (result.cloned.length === 0 && result.failed.length === 0) {
				printSuccess("Every manifest project is already present");
			}
			if (plan.conflicts + plan.occupied > 0) {
				printWarning(
					`${plan.conflicts + plan.occupied} existing path${
						plan.conflicts + plan.occupied === 1 ? "" : "s"
					} left untouched`,
				);
			}
		} else {
			for (const path of planned) {
				printInfo(`would clone ${displayPath(path)}`);
			}
			if (planned.length === 0) {
				printSuccess("Every manifest project is already present");
			} else {
				printInfo(
					`${planned.length} missing project${
						planned.length === 1 ? "" : "s"
					}; re-run with --apply to clone`,
				);
			}
		}
	}

	if (result.failed.length > 0) process.exitCode = 1;
}

function manifestLiteral(entries: readonly ProjectEntry[]): string {
	const lines = entries.map((entry) => {
		const linuxPath = entry.linuxPath
			? `, linuxPath: ${JSON.stringify(entry.linuxPath)}`
			: "";
		return `\t{ path: ${JSON.stringify(entry.path)}, origin: ${
			JSON.stringify(entry.origin)
		}${linuxPath} },`;
	});
	return [
		"export const PROJECT_MANIFEST: readonly ProjectEntry[] = [",
		...lines,
		"];",
	].join("\n");
}

async function localCapture(json: boolean): Promise<void> {
	const root = projectRoot();
	if (!(await exists(root, { isDirectory: true }))) {
		printError(`Project root not found: ${displayPath(root)}`);
		process.exitCode = 1;
		return;
	}

	const { entries, localOnly } = await captureManifest([root]);
	if (json) {
		console.log(JSON.stringify({ entries, localOnly }, null, 2));
		return;
	}

	printHeader(`Candidate manifest from ${displayPath(root)}`);
	console.log(manifestLiteral(entries));
	if (localOnly.length > 0) {
		console.log("");
		console.log(
			"// Local-only checkouts with no origin — decide whether to keep, back up, or remove:",
		);
		for (const path of localOnly) console.log(`//   ${path}`);
	}
	printInfo(
		"Capture is a starting point: review it, then update lib/projects_manifest.ts by hand.",
	);
}

async function guard(action: () => Promise<void>): Promise<void> {
	try {
		await action();
	} catch (error) {
		printError(errorMessage(error));
		process.exitCode = 1;
	}
}

interface StatusOptions {
	json?: boolean;
	fleet?: boolean;
}

interface SyncOptions {
	apply?: boolean;
	json?: boolean;
	fleet?: boolean;
}

interface CaptureOptions {
	json?: boolean;
}

const statusCommand = new Command()
	.description(
		"Report manifest projects that are missing, conflicting with another origin, or occupying a path. Exits 1 when anything is not present.",
	)
	.option("--json", "Output machine-readable JSON")
	.option(
		"--fleet",
		"Check every online macOS/Linux Tailscale peer instead of this machine",
	)
	.action(async (options: StatusOptions) => {
		await guard(async () => {
			if (options.fleet) await fleetStatus(options.json ?? false);
			else await localStatus(options.json ?? false);
		});
	});

const syncCommand = new Command()
	.description(
		"Clone missing manifest projects. Dry-run by default; --apply clones into missing paths only. Existing checkouts, conflicts, and occupied paths are never touched.",
	)
	.option(
		"--apply",
		"Actually clone missing projects (default is a dry-run report)",
	)
	.option("--json", "Output machine-readable JSON")
	.option(
		"--fleet",
		"Run `dot projects sync --apply --json` on every online Tailscale peer and aggregate results",
	)
	.action(async (options: SyncOptions) => {
		await guard(async () => {
			if (options.fleet) await fleetSync(options.json ?? false);
			else await localSync(options.apply ?? false, options.json ?? false);
		});
	});

const captureCommand = new Command()
	.description(
		"Print this machine's project layout as a starting point to review before editing lib/projects_manifest.ts — capture never rewrites the manifest automatically.",
	)
	.option("--json", "Output machine-readable JSON")
	.action(async (options: CaptureOptions) => {
		await guard(() => localCapture(options.json ?? false));
	});

export const projectsCommand = new Command()
	.description(
		"Converge every machine on the fleet's canonical project layout (status, sync, capture)",
	)
	.action(function () {
		this.showHelp();
	})
	.command("status", statusCommand)
	.command("sync", syncCommand)
	.command("capture", captureCommand);

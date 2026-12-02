import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	compareDeterminateVersions,
	DETERMINATE_NIX_VERSION_PATH,
	determinateNixVersionPath,
	determinateTargetVersion,
	determinateUpgradeNeedsConfirmation,
	normalizeDeterminateVersion,
	parseDeterminateCurrentVersion,
	parseDeterminateVersions,
	readDeterminateNixPin,
} from "../commands/rebuild.ts";

// Modeled on real `determinate-nixd version` output, including the stderr
// WARN emitted when the features refresh times out (stderr is discarded by
// the caller, but the stdout body is unchanged).
const VERSION_OUTPUT =
	`2026-09-10T08:59:28.772784Z  WARN determinate_nixd::command::version: Failed to refresh system features and capabilities, e: deadline has elapsed
Determinate Nixd daemon version: 3.21.0
Determinate Nixd client version: 3.21.0
Latest version: 3.22.3

A new version of Determinate Nix is available. Please update Determinate Nix using the command line:

    sudo determinate-nixd upgrade`;

test("parseDeterminateVersions reads the client and latest versions", () => {
	expect(parseDeterminateVersions(VERSION_OUTPUT)).toEqual({
		current: "3.21.0",
		latest: "3.22.3",
	});
});

test("parseDeterminateVersions falls back to the daemon version", () => {
	expect(
		parseDeterminateVersions(
			"Determinate Nixd daemon version: 3.21.0\nLatest version: 3.22.3",
		),
	).toEqual({ current: "3.21.0", latest: "3.22.3" });
});

test("parseDeterminateVersions returns null without a latest version", () => {
	expect(
		parseDeterminateVersions("Determinate Nixd client version: 3.21.0"),
	).toBeNull();
});

test("parseDeterminateVersions returns null for unrecognized output", () => {
	expect(parseDeterminateVersions("")).toBeNull();
	expect(parseDeterminateVersions("nix (Nix) 2.34.6")).toBeNull();
});

test("compareDeterminateVersions orders semver-style versions", () => {
	expect(compareDeterminateVersions("3.21.0", "3.21.0")).toBe(0);
	expect(compareDeterminateVersions("3.21.0", "3.22.3")).toBe(-1);
	expect(compareDeterminateVersions("3.22.3", "3.21.0")).toBe(1);
	expect(compareDeterminateVersions("10.0.0", "9.9.9")).toBe(1);
});

test("compareDeterminateVersions handles missing segments", () => {
	expect(compareDeterminateVersions("3.21", "3.21.0")).toBe(0);
	expect(compareDeterminateVersions("3.21", "3.21.1")).toBe(-1);
	expect(compareDeterminateVersions("4.0", "3.21.9")).toBe(1);
});

test("parseDeterminateCurrentVersion reads up-to-date output", () => {
	const upToDate = `Determinate Nixd daemon version: 3.24.1
Determinate Nixd client version: 3.24.1

You are running the latest version of Determinate Nix.`;

	expect(parseDeterminateCurrentVersion(upToDate)).toBe("3.24.1");
	expect(parseDeterminateVersions(upToDate)).toBeNull();
	expect(parseDeterminateCurrentVersion("nix (Nix) 2.34.6")).toBeNull();
});

test("normalizeDeterminateVersion accepts dotted versions only", () => {
	expect(normalizeDeterminateVersion(" 3.24.1\n")).toBe("3.24.1");
	expect(normalizeDeterminateVersion("v3.24.1")).toBe("3.24.1");
	expect(normalizeDeterminateVersion("3")).toBe("3");
	expect(normalizeDeterminateVersion("")).toBeNull();
	expect(normalizeDeterminateVersion("latest")).toBeNull();
	expect(normalizeDeterminateVersion("3.24.1; rm -rf /")).toBeNull();
});

function installed(current: string, latest: string | null) {
	return { current, latest };
}

test("determinateTargetVersion keeps the pin unless --update advances it", () => {
	expect(
		determinateTargetVersion("3.24.1", installed("3.24.1", "3.25.0"), false),
	).toBe("3.24.1");
	expect(
		determinateTargetVersion("3.24.1", installed("3.24.1", "3.25.0"), true),
	).toBe("3.25.0");
	expect(
		determinateTargetVersion("3.24.1", installed("3.24.1", "3.24.1"), true),
	).toBe("3.24.1");
	expect(
		determinateTargetVersion("3.24.1", installed("3.24.1", "3.23.3"), true),
	).toBe("3.24.1");
	// Already newest: no "Latest version" line, so the installed version is the
	// candidate and --update must not downgrade to the older pin.
	expect(
		determinateTargetVersion("3.24.1", installed("3.25.0", null), true),
	).toBe("3.25.0");
	expect(
		determinateTargetVersion("3.24.1", installed("3.23.3", null), true),
	).toBe("3.24.1");
	expect(
		determinateTargetVersion("3.24.1", installed("3.24.1", "v3.25.0"), true),
	).toBe("3.25.0");
	expect(
		determinateTargetVersion(
			"3.24.1",
			installed("3.24.1", "not-a-version"),
			true,
		),
	).toBe("3.24.1");
});

test("determinateNixVersionPath points at the tracked repo file", () => {
	expect(determinateNixVersionPath("/repo")).toBe(
		join("/repo", DETERMINATE_NIX_VERSION_PATH),
	);
});

test("determinateUpgradeNeedsConfirmation gates only --update changes", () => {
	expect(
		determinateUpgradeNeedsConfirmation({ update: true }, "3.24.3", "3.25.0"),
	).toBe(true);
	expect(
		determinateUpgradeNeedsConfirmation(
			{ update: true, approve: true },
			"3.24.3",
			"3.25.0",
		),
	).toBe(false);
	expect(
		determinateUpgradeNeedsConfirmation(
			{ update: true },
			"3.25.0",
			"3.25.0",
		),
	).toBe(false);
	// Non-update flows (notably --latest) express intent by other means.
	expect(
		determinateUpgradeNeedsConfirmation({}, "3.24.3", "3.25.0"),
	).toBe(false);
});

test("readDeterminateNixPin handles missing, valid, and invalid pins", async () => {
	const dir = await mkdtemp(join(tmpdir(), "determinate-pin-"));
	const pinPath = join(dir, DETERMINATE_NIX_VERSION_PATH);

	try {
		expect(await readDeterminateNixPin(dir)).toBeNull();

		await mkdir(dirname(pinPath), { recursive: true });
		await writeFile(pinPath, " v3.24.1 \n", "utf8");
		expect(await readDeterminateNixPin(dir)).toBe("3.24.1");

		await writeFile(pinPath, "latest\n", "utf8");
		await expect(readDeterminateNixPin(dir)).rejects.toThrow(
			"Invalid Determinate Nix version pin",
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

/**
 * Read and settle pnpm 12 permission requests for the managed global project.
 *
 * pnpm 12 records approvals for lifecycle scripts in
 * `pnpm-workspace.yaml#allowBuilds` and for package-provided agent skills in
 * `pnpm-workspace.yaml#permissions`. Pending requests are only discoverable
 * from an installed `node_modules`, so detection runs against the runtime
 * project at `~/.local/share/pnpm-global`, where the workspace manifest is
 * symlinked back to the repo and `pnpm approve --all` writes the decisions
 * into the tracked file.
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "./config.ts";

/** One package with permissions it has requested but not been granted. */
export interface PendingPnpmPermission {
	package: string;
	permissions: string[];
}

/** Source (Tuckr-managed) and runtime (installed) pnpm global directories. */
export interface PnpmGlobalDirs {
	sourceDir: string;
	runtimeDir: string;
}

/** Resolve the managed pnpm global project locations. */
export function pnpmGlobalDirs(
	home = process.env.HOME ?? "",
	xdgDataHome = process.env.XDG_DATA_HOME,
): PnpmGlobalDirs {
	const dataHome = xdgDataHome && xdgDataHome.length > 0
		? xdgDataHome
		: join(home, ".local/share");

	return {
		sourceDir: join(home, ".config/pnpm-global"),
		runtimeDir: join(dataHome, "pnpm-global"),
	};
}

/**
 * Remove ANSI SGR sequences. Built by hand instead of a regex so the pattern
 * never embeds a literal ESC control character (eslint no-control-regex).
 */
function stripAnsi(value: string): string {
	const escape = String.fromCharCode(27);
	let result = "";
	let index = 0;

	while (index < value.length) {
		if (value[index] === escape && value[index + 1] === "[") {
			index += 2;
			while (index < value.length && value[index] !== "m") index++;
			index++;
			continue;
		}

		result += value[index];
		index++;
	}

	return result;
}

/**
 * Parse the `Awaiting approval:` block from `pnpm permissions list`.
 *
 * The command has no JSON mode; its stable shape is a heading followed by
 * two-space indented `<package>  <permission...>` rows, then a blank line and
 * the "Run pnpm approve" hint. Returns an empty list when nothing is pending.
 */
export function parsePendingPnpmPermissions(
	output: string,
): PendingPnpmPermission[] {
	const lines = stripAnsi(output).split(/\r?\n/);
	const heading = lines.findIndex((line) =>
		line.trim() === "Awaiting approval:"
	);
	if (heading === -1) return [];

	const pending: PendingPnpmPermission[] = [];
	for (const line of lines.slice(heading + 1)) {
		// Rows are indented; the blank separator or the unindented
		// "Run pnpm approve" hint ends the section.
		if (!/^[ \t]/.test(line)) break;

		const trimmed = line.trim();
		const [name, ...permissions] = trimmed.split(/\s+/);
		if (!name || permissions.length === 0) continue;
		pending.push({ package: name, permissions });
	}

	return pending;
}

/** Render one pending row for terminal output. */
export function formatPendingPnpmPermission(
	entry: PendingPnpmPermission,
): string {
	return `${entry.package}  ${entry.permissions.join(" ")}`;
}

/**
 * List pending permissions from the installed runtime project. Returns null
 * when pnpm cannot report them (missing binary, unsupported command, or a
 * broken install), so callers can distinguish "nothing pending" from
 * "could not check".
 */
export async function listPendingPnpmPermissions(
	pnpm: string,
	runtimeDir: string,
): Promise<PendingPnpmPermission[] | null> {
	try {
		const result = await runCommand([pnpm, "permissions", "list"], {
			cwd: runtimeDir,
			stdout: "piped",
			stderr: "piped",
		});
		if (!result.success) return null;
		return parsePendingPnpmPermissions(result.stdout ?? "");
	} catch {
		return null;
	}
}

/**
 * Approve every pending permission. `--all` is non-interactive, and stdin is
 * ignored so a pnpm regression can never hang a rebuild waiting for input.
 */
export async function approveAllPnpmPermissions(
	pnpm: string,
	runtimeDir: string,
): Promise<boolean> {
	try {
		const result = await runCommand([pnpm, "approve", "--all"], {
			cwd: runtimeDir,
			stdin: "null",
		});
		return result.success;
	} catch {
		return false;
	}
}

/**
 * Copy the approved runtime workspace manifest back to the tracked source.
 *
 * pnpm writes approvals by atomically replacing `pnpm-workspace.yaml`, which
 * turns the runtime's symlink to the repo manifest into a regular file. The
 * source keeps the old content, and `pnpm:global:sync` deletes the regular
 * file and recreates the symlink, silently discarding the approval. Persist
 * the approved content before the next sync.
 */
export async function persistApprovedPnpmWorkspace(
	runtimeDir: string,
	sourceDir: string,
): Promise<boolean> {
	const runtimePath = join(runtimeDir, "pnpm-workspace.yaml");
	const sourcePath = join(sourceDir, "pnpm-workspace.yaml");

	try {
		const approved = await readFile(runtimePath, "utf8");
		const current = await readFile(sourcePath, "utf8").catch(() => null);
		if (current !== approved) {
			await writeFile(sourcePath, approved, "utf8");
		}
		return true;
	} catch {
		return false;
	}
}

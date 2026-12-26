/** Reads the agent tooling under test and installs it into a trial. */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "./json.ts";

export const EVALS_DIR = resolve(import.meta.dir, "..");
export const REPO_DIR = resolve(EVALS_DIR, "..");

const AGENTS = "Configs/agents";
const SCRIPTS = "Configs/scripts";
const WAIT_FOR = `${SCRIPTS}/.local/bin/wait-for`;
/** Every way a hook command may refer to the user's hook directory. */
const HOME_HOOKS = /(?:"\$HOME"|\$HOME|\$\{HOME\}|~)\/\.claude\/hooks\//g;

export async function run(cmd: string[], cwd = REPO_DIR): Promise<string> {
	const proc = Bun.spawn(cmd, {
		cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) {
		throw new Error(`${cmd.join(" ")} exited ${code}: ${stderr.trim()}`);
	}
	return stdout.trim();
}

/** Copy with APFS clones, so a trial's skills take almost no space. */
const copyDir = (from: string, to: string): Promise<string> =>
	run(["/bin/cp", "-Rc", from, to]);

/** Copy one helper file with its executable mode. */
const copyFile = (from: string, to: string): Promise<string> =>
	run(["/bin/cp", "-p", from, to]);

/**
 * Freeze the tooling into `dest`, so every trial of a run (and its resumes) sees the same files
 * even while the working tree is being edited.
 */
export async function snapshotTooling(
	dest: string,
	sha?: string,
): Promise<void> {
	if (sha === undefined) return collect(REPO_DIR, dest);

	const checkout = await mkdtemp(join(tmpdir(), "agent-evals-ref-"));
	try {
		const tar = join(checkout, "tooling.tar");
		await run(["git", "archive", "-o", tar, sha, AGENTS, SCRIPTS]);
		await run(["/usr/bin/tar", "-xf", tar, "-C", checkout]);
		await collect(checkout, dest);
	} finally {
		await rm(checkout, { recursive: true, force: true });
	}
}

async function collect(root: string, dest: string): Promise<void> {
	const agents = join(root, AGENTS);
	await mkdir(join(dest, "skills"), { recursive: true });

	const instructions = await Bun.file(join(agents, ".config/agents/AGENTS.md"))
		.text();
	await Bun.write(join(dest, "CLAUDE.md"), instructions);

	const skills = join(agents, ".agents/skills");
	for (const entry of await readdir(skills, { withFileTypes: true })) {
		if (
			entry.name.startsWith(".") ||
			!existsSync(join(skills, entry.name, "SKILL.md"))
		) continue;
		await copyDir(join(skills, entry.name), join(dest, "skills"));
	}

	const hooks = join(agents, ".claude/hooks");
	if (existsSync(hooks)) await copyDir(hooks, dest);

	const waitFor = join(root, WAIT_FOR);
	if (existsSync(waitFor)) await copyFile(waitFor, join(dest, "wait-for"));

	const settings: unknown = await Bun.file(
		join(agents, ".claude/settings.json"),
	).json();
	if (isRecord(settings) && settings.hooks !== undefined) {
		const rewritten: unknown = JSON.parse(
			JSON.stringify({ hooks: settings.hooks }),
			(_key, value: unknown) =>
				typeof value === "string"
					? value.replace(
						HOME_HOOKS,
						() => `"$CLAUDE_PROJECT_DIR"/.claude/hooks/`,
					)
					: value,
		);
		await Bun.write(
			join(dest, "settings.json"),
			JSON.stringify(rewritten, null, "\t"),
		);
	}
}

/** Install a snapshot made by `snapshotTooling` into a trial. */
export async function installTooling(
	snapshot: string,
	trial: string,
): Promise<void> {
	const claude = join(trial, "project/.claude");
	await mkdir(claude, { recursive: true });
	await Bun.write(
		join(trial, "CLAUDE.md"),
		Bun.file(join(snapshot, "CLAUDE.md")),
	);
	await copyDir(join(snapshot, "skills"), claude);
	if (existsSync(join(snapshot, "hooks"))) {
		await copyDir(join(snapshot, "hooks"), claude);
	}
	const waitFor = join(snapshot, "wait-for");
	if (existsSync(waitFor)) {
		await mkdir(join(trial, "bin"), { recursive: true });
		await copyFile(waitFor, join(trial, "bin/wait-for"));
	}

	const settings = Bun.file(join(snapshot, "settings.json"));
	if (await settings.exists()) {
		await Bun.write(join(claude, "settings.json"), settings);
	}
}

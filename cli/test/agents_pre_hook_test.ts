import { expect, test } from "bun:test";
import {
	lstat,
	mkdir,
	mkdtemp,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isNotFoundError } from "../lib/fs.ts";

const cliDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repoDir = dirname(cliDir);
const zcodeGroupDir = join(repoDir, "Configs", "agents", ".zcode");

/** Run the agents pre-hook against a throwaway HOME. */
async function runPreHook(homeDir: string): Promise<boolean> {
	const proc = Bun.spawn(["bash", "pre.sh"], {
		cwd: join(repoDir, "Hooks", "agents"),
		env: { ...process.env, HOME: homeDir },
		stdin: "ignore",
		stderr: "pipe",
		stdout: "pipe",
	});
	const [code] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return code === 0;
}

/** Check whether a path exists without coupling tests to its file type. */
async function pathExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (isNotFoundError(error)) {
			return false;
		}
		throw error;
	}
}

test("agents pre-hook removes stale ZCode config symlinks and empty directories", async () => {
	const homeDir = await mkdtemp(join(tmpdir(), "agents-pre-hook-"));
	const deployedRoot = join(homeDir, ".zcode");
	const agentsDir = join(deployedRoot, "agents");

	try {
		await mkdir(agentsDir, { recursive: true });
		await symlink(
			join(zcodeGroupDir, "AGENTS.md"),
			join(deployedRoot, "AGENTS.md"),
		);
		await symlink(
			join(zcodeGroupDir, "agents", "deep-auditor.md"),
			join(agentsDir, "deep-auditor.md"),
		);
		await symlink(
			join(zcodeGroupDir, "agents", "performance-auditor.md"),
			join(agentsDir, "performance-auditor.md"),
		);
		await symlink(
			join(zcodeGroupDir, "agents", "security-auditor.md"),
			join(agentsDir, "security-auditor.md"),
		);

		expect(await runPreHook(homeDir)).toBe(true);
		expect(await pathExists(join(deployedRoot, "AGENTS.md"))).toBe(false);
		expect(await pathExists(join(agentsDir, "deep-auditor.md"))).toBe(false);
		expect(await pathExists(join(agentsDir, "performance-auditor.md"))).toBe(
			false,
		);
		expect(await pathExists(join(agentsDir, "security-auditor.md"))).toBe(
			false,
		);
		expect(await pathExists(agentsDir)).toBe(false);
		expect(await pathExists(deployedRoot)).toBe(false);
	} finally {
		await rm(homeDir, { recursive: true, force: true });
	}
});

test("agents pre-hook preserves real ZCode files and unrelated symlinks", async () => {
	const homeDir = await mkdtemp(join(tmpdir(), "agents-pre-hook-"));
	const deployedRoot = join(homeDir, ".zcode");
	const agentsDir = join(deployedRoot, "agents");
	const unrelatedTarget = join(homeDir, "somewhere-else.md");

	try {
		await mkdir(agentsDir, { recursive: true });
		await writeFile(join(deployedRoot, "state.json"), "{}", "utf8");
		await writeFile(unrelatedTarget, "real", "utf8");
		await symlink(unrelatedTarget, join(deployedRoot, "AGENTS.md"));
		await symlink(unrelatedTarget, join(agentsDir, "deep-auditor.md"));
		await symlink(
			join(zcodeGroupDir, "agents", "security-auditor.md"),
			join(agentsDir, "security-auditor.md"),
		);

		expect(await runPreHook(homeDir)).toBe(true);
		expect(await pathExists(join(deployedRoot, "state.json"))).toBe(true);
		expect(await pathExists(join(deployedRoot, "AGENTS.md"))).toBe(true);
		expect(await pathExists(join(agentsDir, "deep-auditor.md"))).toBe(true);
		expect(await pathExists(join(agentsDir, "security-auditor.md"))).toBe(
			false,
		);
		expect(await pathExists(agentsDir)).toBe(true);
		expect(await pathExists(deployedRoot)).toBe(true);
	} finally {
		await rm(homeDir, { recursive: true, force: true });
	}
});

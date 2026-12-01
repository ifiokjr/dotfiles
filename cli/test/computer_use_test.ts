import { expect, test } from "bun:test";
import {
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isNotFoundError } from "../lib/fs.ts";

const cliDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repoDir = dirname(cliDir);
const skillDir = join(
	repoDir,
	"Configs",
	"agents",
	".agents",
	"skills",
	"computer-use",
);

test("computer-use MCP config launches the Codex-managed client", async () => {
	const text = await readFile(join(skillDir, "mcp.json"), "utf8");
	const config: unknown = JSON.parse(text);

	expect(isObject(config)).toBe(true);
	if (!isObject(config)) return;
	expect(isObject(config.mcpServers)).toBe(true);
	if (!isObject(config.mcpServers)) return;
	expect(isObject(config.mcpServers["computer-use"])).toBe(true);
	if (!isObject(config.mcpServers["computer-use"])) return;
	expect(config.mcpServers["computer-use"].command).toBe("/bin/sh");
	expect(config.mcpServers["computer-use"].args).toEqual([
		"-c",
		'exec "${CODEX_HOME:-$HOME/.codex}/computer-use/Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient" mcp',
	]);
});

test("agents pre-hook preserves a legacy Codex export before deployment", async () => {
	const homeDir = await mkdtemp(join(tmpdir(), "computer-use-hook-"));
	const deployedDir = join(homeDir, ".agents", "skills", "computer-use");
	const backupDir = join(
		homeDir,
		".agents",
		"computer-use-codex-export",
	);

	try {
		await mkdir(join(deployedDir, "Codex Computer Use.app"), {
			recursive: true,
		});
		await writeFile(join(deployedDir, "SKILL.md"), "legacy", "utf8");
		await writeFile(join(deployedDir, "mcp.json"), "{}", "utf8");

		const runHook = async () => {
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
		};

		expect(await runHook()).toBe(true);
		expect(await pathExists(deployedDir)).toBe(false);
		expect(await pathExists(join(backupDir, "SKILL.md"))).toBe(true);

		expect(await runHook()).toBe(true);
		expect(await pathExists(join(backupDir, "mcp.json"))).toBe(true);
	} finally {
		await rm(homeDir, { recursive: true, force: true });
	}
});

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

/** Narrow parsed JSON before reading the MCP server fields. */
function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

import { describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCli, VERSION } from "../cli.ts";

const cliDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repoDir = dirname(cliDir);
const cliPath = join(cliDir, "cli.ts");

interface CliResult {
	code: number;
	stderr: string;
	stdout: string;
}

function stripAnsi(value: string): string {
	let result = "";
	let index = 0;

	while (index < value.length) {
		if (value.charCodeAt(index) === 27 && value[index + 1] === "[") {
			index += 2;

			while (index < value.length && value[index] !== "m") {
				index++;
			}

			index++;
			continue;
		}

		result += value[index];
		index++;
	}

	return result;
}

function scrubOutput(value: string): string {
	return stripAnsi(value)
		.replaceAll(/[ \t]+$/gm, "")
		.split("\n")
		.map((line) => {
			if (line.startsWith("Platform: ")) return "Platform: <platform>";
			if (line.includes("Platform detected: ")) {
				return line.replace(
					/Platform detected: .*/,
					"Platform detected: <platform>",
				);
			}
			if (line.includes("• Platform: ")) {
				return line.replace(/• Platform: .*/, "• Platform: <platform>");
			}
			if (line.startsWith("Git: ")) return "Git:      <git>";
			if (line.startsWith("Nix: ")) return "Nix:      <nix>";
			if (line.includes("Temporary bootstrap tools: ")) {
				return line.replace(
					/Temporary bootstrap tools: .*/,
					"Temporary bootstrap tools: <tools>",
				);
			}
			if (line.includes("• Android SDK: ")) {
				return line.replace(
					/• Android SDK: .*/,
					"• Android SDK: <android-sdk>",
				);
			}
			if (line.includes("Rosetta 2 is already installed")) return "";

			return line;
		})
		.join("\n")
		.replaceAll("\n\n→ Using preset", "\n→ Using preset")
		.replaceAll(/\n{3,}/g, "\n\n");
}

async function runCli(args: string[]): Promise<CliResult> {
	const proc = Bun.spawn([process.execPath, cliPath, ...args], {
		cwd: cliDir,
		env: {
			...process.env,
			DOTFILES_DIR: repoDir,
			HOME: process.env.HOME ?? repoDir,
			NO_COLOR: "1",
		},
		stdin: "ignore",
		stderr: "pipe",
		stdout: "pipe",
	});

	const [code, stdoutRaw, stderrRaw] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);

	return {
		code,
		stderr: scrubOutput(stderrRaw.replaceAll(repoDir, "<repo>")),
		stdout: scrubOutput(stdoutRaw.replaceAll(repoDir, "<repo>")),
	};
}

async function assertCliSnapshot(args: string[]) {
	const result = await runCli(args);

	expect(result.code).toBe(0);
	expect(result.stdout).toMatchSnapshot();
	expect(result.stderr).toBe("");
}

test("top-level help output is stable", async () => {
	// Exercise the entrypoint builder in-process as well so coverage tracks cli.ts.
	const cli = createCli();
	expect(cli.getName()).toBe("dotfiles");
	expect(cli.getVersion()).toBe(VERSION);

	await assertCliSnapshot(["--help"]);
});

test("fleet rebuild help output is stable", async () => {
	await assertCliSnapshot(["fleet", "rebuild", "--help"]);
});

describe("completion output is stable", () => {
	test("bash", async () => {
		await assertCliSnapshot(["completion", "bash"]);
	});

	test("nushell", async () => {
		await assertCliSnapshot(["completion", "nushell"]);
	});
});

test("version output is stable", async () => {
	await assertCliSnapshot(["version", "--verbose"]);
});

describe("safe command outputs are stable", () => {
	test("groups list", async () => {
		await assertCliSnapshot(["groups", "list"]);
	});

	test("groups info", async () => {
		await assertCliSnapshot(["groups", "info", "bash"]);
	});

	test("setup dry run", async () => {
		await assertCliSnapshot([
			"setup",
			"--dry-run",
			"--preset",
			"ci",
			"--skip-nix",
			"--no-confirm",
		]);
	});
});

test("invalid rebuild flag combinations fail", async () => {
	const result = await runCli(["rebuild", "--force"]);

	expect(result.code).toBe(1);
	expect(result.stderr).toMatchSnapshot();
});

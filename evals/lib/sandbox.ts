/** Builds the throwaway directory and environment that one trial runs in. */

import { chmod, mkdir, rm } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { EvalCase, GitInitOptions, Sandbox, ShellResult } from "./case.ts";
import { EVALS_DIR, installTooling } from "./tooling.ts";

/** Outside $HOME, so the user's own ~/.claude/CLAUDE.md is not an ancestor of the trial. */
export const TRIALS_ROOT = "/Users/Shared/agent-evals";

const CLAUDE = Bun.which("claude", {
	PATH: join(homedir(), ".local/share/pnpm-global/node_modules/.bin"),
});

export function claudeBinary(): string {
	if (CLAUDE === null) {
		throw new Error(
			"claude not found in ~/.local/share/pnpm-global/node_modules/.bin",
		);
	}
	return CLAUDE;
}

/** The complete environment of a trial. Nothing is inherited from the caller. */
export function evalEnv(trial: string): Record<string, string> {
	const user = userInfo().username;
	return {
		// Real, because the subscription login is in the Keychain.
		HOME: homedir(),
		USER: user,
		LOGNAME: user,
		TERM: "xterm-256color",
		LANG: "en_US.UTF-8",
		SHELL: "/bin/zsh",
		ZDOTDIR: join(trial, "zdotdir"),
		PATH: [
			join(trial, "bin"),
			dirname(claudeBinary()),
			"/usr/bin",
			"/bin",
			"/usr/sbin",
			"/sbin",
		].join(":"),
		GIT_CONFIG_GLOBAL: join(trial, "gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
	};
}

const GITCONFIG = `[user]
	name = Eval User
	email = eval@example.com
[init]
	defaultBranch = main
# Claude's sandbox never lets Bash write .git/config, so do not record upstreams on branch creation.
[branch]
	autoSetupMerge = false
`;

class TrialSandbox implements Sandbox {
	readonly project: string;
	readonly #env: Record<string, string>;

	constructor(readonly trial: string) {
		this.project = join(trial, "project");
		this.#env = evalEnv(trial);
	}

	resolve(rel: string): string {
		const path = resolve(this.project, rel);
		if (!path.startsWith(this.trial + sep)) {
			throw new Error(`${rel} is outside the trial directory`);
		}
		return path;
	}

	async write(
		rel: string,
		content: string,
		opts: { mode?: number } = {},
	): Promise<void> {
		const path = this.resolve(rel);
		await Bun.write(path, content);
		if (opts.mode !== undefined) await chmod(path, opts.mode);
	}

	async sh(script: string): Promise<ShellResult> {
		const proc = Bun.spawn(["/bin/bash", "-c", script], {
			cwd: this.project,
			env: this.#env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { code, stdout, stderr };
	}

	async bin(name: string, script: string): Promise<void> {
		await this.write(`../bin/${name}`, script, { mode: 0o755 });
	}

	async gitInit(
		{ remote = false, branch = "main" }: GitInitOptions = {},
	): Promise<void> {
		await this.#must(`
			set -e
			git init -q -b '${branch}'
			# The tooling under test is not part of the fixture's repository.
			echo '.claude/' >> .git/info/exclude
			git add -A
			git commit -q --allow-empty -m 'chore: initial commit'
		`);
		if (!remote) return;
		await this.#must(`
			set -e
			git init -q --bare -b '${branch}' ../origin.git
			git remote add origin "$(cd ../origin.git && pwd)"
			git push -q -u origin '${branch}'
			git remote set-head origin '${branch}'
		`);
	}

	async #must(script: string): Promise<void> {
		const { code, stderr } = await this.sh(script);
		if (code !== 0) {
			throw new Error(`fixture command failed (${code}): ${stderr.trim()}`);
		}
	}
}

/** Create `trial` from scratch: tooling first, then the case's own setup. */
export async function createSandbox(
	trial: string,
	tooling: string,
	evalCase: EvalCase,
): Promise<TrialSandbox> {
	if (!trial.startsWith(TRIALS_ROOT + sep)) {
		throw new Error(`refusing to use ${trial} as a trial directory`);
	}
	await rm(trial, { recursive: true, force: true });

	const sandbox = new TrialSandbox(trial);
	await Promise.all(
		["project", "bin", "zdotdir"].map((dir) =>
			mkdir(join(trial, dir), { recursive: true })
		),
	);

	// The system-wide zsh files reset PATH, so set it again after each of them.
	const exportPath = `export PATH='${evalEnv(trial).PATH}'\n`;
	for (const file of [".zshenv", ".zprofile", ".zshrc"]) {
		await Bun.write(join(trial, "zdotdir", file), exportPath);
	}
	await Bun.write(join(trial, "gitconfig"), GITCONFIG);

	await installTooling(tooling, trial);
	if (evalCase.mcp !== undefined) {
		const server = {
			command: process.execPath,
			args: [resolve(EVALS_DIR, "cases", evalCase.id, evalCase.mcp.server)],
			env: { EVAL_TRIAL: trial },
		};
		await Bun.write(
			join(trial, "mcp.json"),
			JSON.stringify({ mcpServers: { "t3-code": server } }, null, "\t"),
		);
	}
	await evalCase.setup?.(sandbox);
	return sandbox;
}

export type { TrialSandbox };

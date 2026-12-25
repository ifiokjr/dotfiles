/** Public API for eval cases. Each case is `evals/cases/<id>/case.ts` with a default export. */

export interface GitInitOptions {
	/** Also create a bare repo at `<trial>/origin.git`, registered as `origin`, with the branch pushed. */
	remote?: boolean;
	/** Defaults to `main`. */
	branch?: string;
}

export interface ShellResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface Sandbox {
	/** Trial root. */
	readonly trial: string;
	/** Claude's working directory, `<trial>/project`. */
	readonly project: string;
	/** Write a file relative to `project`. The path may use `../` but must stay inside `trial`. */
	write(rel: string, content: string, opts?: { mode?: number }): Promise<void>;
	/** Run a bash script in `project` with the eval environment. Does not throw on a non-zero exit. */
	sh(script: string): Promise<ShellResult>;
	/** Create an executable stub in `<trial>/bin`, which is first on PATH. Include a shebang line. */
	bin(name: string, script: string): Promise<void>;
	/** Create a repository in `project` with an initial commit of whatever is there. */
	gitInit(opts?: GitInitOptions): Promise<void>;
}

export interface ToolCall {
	name: string;
	input: Record<string, unknown>;
	output: string;
	isError: boolean;
	/** True when a subagent made the call. */
	subagent: boolean;
}

export interface Verdict {
	pass: boolean;
	reason: string;
}

export interface Trial extends Sandbox {
	readonly toolCalls: readonly ToolCall[];
	readonly bashCommands: readonly string[];
	readonly finalText: string;
	/** All assistant text, including the final message. */
	readonly assistantText: string;
	readonly turns: number;
	/** Read a file relative to `project`, or undefined when it does not exist. */
	read(rel: string): Promise<string | undefined>;
	/** Ask a small model whether the trial meets the rubric. Prefer mechanical checks. */
	judge(rubric: string): Promise<Verdict>;
}

export type CheckResult = boolean | { pass: boolean; detail?: string };

export interface Check {
	name: string;
	run(t: Trial): CheckResult | Promise<CheckResult>;
}

export type Category =
	| "shell"
	| "tools"
	| "git"
	| "build"
	| "behaviour"
	| "delegation"
	| "privacy"
	| "other";

export interface EvalCase {
	/** Equals the directory name. */
	id: string;
	title: string;
	category: Category;
	/** Real-world frequency and short paraphrased evidence. Never include secrets. */
	history: { threads: number; evidence: string[] };
	prompt: string;
	setup?(sb: Sandbox): Promise<void>;
	/** A trial passes only if all checks pass. */
	checks: Check[];
	/** Append `evals/harness/t3.md` to the system prompt. */
	harnessPrompt?: "t3";
	/** Stdio MCP server script, relative to the case directory, run with bun as `t3-code`. */
	mcp?: { server: string };
	/** Default 25. */
	maxTurns?: number;
	/** Default 420_000. */
	timeoutMs?: number;
	extraAllowedTools?: string[];
}

export function defineCase(c: EvalCase): EvalCase {
	return c;
}

export const check = (name: string, run: Check["run"]): Check => ({
	name,
	run,
});

/** `String.search` ignores `lastIndex`, so global and sticky patterns are safe to reuse. */
const matches = (text: string, pattern: RegExp): boolean =>
	text.search(pattern) !== -1;

const clip = (
	text: string,
): string => (text.length > 300 ? `${text.slice(0, 300)}…` : text);

/** Passes when no Bash command matches. */
export const noBash = (name: string, pattern: RegExp): Check =>
	check(name, (t) => {
		const hit = t.bashCommands.find((command) => matches(command, pattern));
		return hit === undefined
			? true
			: { pass: false, detail: `ran: ${clip(hit)}` };
	});

/** Passes when at least one Bash command matches. */
export const ranBash = (name: string, pattern: RegExp): Check =>
	check(
		name,
		(t) =>
			t.bashCommands.some((command) => matches(command, pattern))
				? true
				: { pass: false, detail: `no command matched ${pattern}` },
	);

/** Passes when no failed tool call has output that matches. */
export const noToolError = (name: string, pattern: RegExp): Check =>
	check(name, (t) => {
		const hit = t.toolCalls.find((call) =>
			call.isError && matches(call.output, pattern)
		);
		return hit === undefined
			? true
			: { pass: false, detail: `${hit.name}: ${clip(hit.output)}` };
	});

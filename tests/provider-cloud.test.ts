import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	checkPromptPrivacy,
	computeScope,
	parseDotModelsQuota,
	parseGithubSlug,
	type RunRecord,
	StateStore,
	validateModelPolicy,
} from "../Configs/agents/.agents/skills/provider-cloud/scripts/provider-cloud.ts";

const ROOT_DIR = resolve(import.meta.dir, "..");
const TS_LAUNCHER = join(
	ROOT_DIR,
	"Configs/agents/.agents/skills/provider-cloud/scripts/provider-cloud.ts",
);
const SH_LAUNCHER = join(
	ROOT_DIR,
	"Configs/agents/.agents/skills/provider-cloud/scripts/provider-cloud.sh",
);

interface Harness {
	readonly tmpDir: string;
	readonly mockBin: string;
	readonly stateDir: string;
	readonly workRepo: string;
	readonly bareRepo: string;
	readonly fullSha: string;
	readonly secondSha: string;
	readonly traceFile: string;
	readonly dotOkPath: string;
	readonly dotHighPath: string;
	readonly dotStalePath: string;
	readonly dotBadPctPath: string;
	readonly dotOverPctPath: string;
	readonly dotMissingPctPath: string;
}

function writeExecutable(filePath: string, content: string): void {
	writeFileSync(filePath, content, { mode: 0o755 });
	chmodSync(filePath, 0o755);
}

function createHarness(): Harness {
	const tmpDir = mkdtempSync(join(tmpdir(), "dotfiles-provider-cloud-ts."));
	const mockBin = join(tmpDir, "bin");
	const stateDir = join(tmpDir, "state");
	const bareRepo = join(tmpDir, "origin.git");
	const workRepo = join(tmpDir, "work");
	const traceFile = join(tmpDir, "trace");
	mkdirSync(mockBin, { recursive: true });
	mkdirSync(stateDir, { recursive: true });

	writeExecutable(
		join(mockBin, "agy"),
		`#!/usr/bin/env bash
if [ "\${1:-}" = "--help" ]; then
  echo "--remote-agent --project --model --effort --prompt-interactive"
  exit 0
fi
if [ "\${1:-}" = "usage" ] && [ "\${2:-}" = "--help" ]; then
  echo "Usage: agy usage [--json]"
  exit 0
fi
echo "mock-agy invoked: $*" >"\${MOCK_TRACE:-/dev/null}"
echo "Conversation ID: 12345678-1234-1234-1234-123456789abc"
`,
	);

	writeExecutable(
		join(mockBin, "codex"),
		`#!/usr/bin/env bash
if [ "\${1:-}" = "--help" ]; then
  echo "--cloud --env -m --model --effort"
  exit 0
fi
if [ "\${1:-}" = "exec" ] && [ "\${2:-}" = "--help" ]; then
  echo "--cloud --env -m --model --effort --json -o --skip-git-repo-check --ignore-user-config"
  exit 0
fi
if [ "\${1:-}" = "resume" ] && [ "\${2:-}" = "--help" ]; then
  echo "--cloud --env"
  exit 0
fi
{
  echo "pwd=$PWD"
  echo "args=$*"
} >"\${MOCK_TRACE:-/dev/null}"
last_msg=""
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  if [ "\${args[$i]}" = "-o" ] && [ $((i + 1)) -lt \${#args[@]} ]; then
    last_msg="\${args[$((i + 1))]}"
  fi
done
if [ "\${MOCK_CODEX_FAIL:-0}" = "1" ]; then
  echo "simulated remote timeout" >&2
  exit 124
fi
if [ "\${MOCK_CODEX_NO_THREAD:-0}" = "1" ]; then
  echo '{"type":"turn.completed"}'
  exit 0
fi
if [ "\${MOCK_CODEX_NO_COMPLETE:-0}" = "1" ]; then
  echo '{"type":"thread.started","thread_id":"thr_abc123"}'
  exit 0
fi
if [ -n "$last_msg" ]; then
  echo "CLOUD_OK final excerpt from -o" >"$last_msg"
fi
echo '{"type":"thread.started","thread_id":"thr_abc123"}'
echo '{"type":"turn.completed","message":"CLOUD_OK"}'
`,
	);

	writeExecutable(
		join(mockBin, "claude"),
		`#!/usr/bin/env bash
if [ "\${1:-}" = "--help" ]; then
  echo "--cloud --model --effort --environment"
  exit 0
fi
echo "mock-claude invoked: $*" >"\${MOCK_TRACE:-/dev/null}"
if [ "\${MOCK_CLAUDE_FAIL:-0}" = "1" ]; then
  echo "claude cloud error" >&2
  exit 1
fi
echo "Started cloud session: https://claude.ai/code/session_01AbCdEf99"
echo "Run: claude --teleport session_01AbCdEf99"
`,
	);

	writeExecutable(
		join(mockBin, "grok"),
		`#!/usr/bin/env bash
echo "grok agent local only"
`,
	);

	writeExecutable(
		join(mockBin, "dot"),
		`#!/usr/bin/env bash
if [ "\${1:-}" = "models" ] && [ "\${2:-}" = "status" ] && [ "\${3:-}" = "--json" ]; then
  cat "\${MOCK_DOT_JSON}"
  exit 0
fi
exit 1
`,
	);

	const dotOkPath = join(tmpDir, "dot-ok.json");
	writeFileSync(
		dotOkPath,
		JSON.stringify({
			providers: {
				antigravity: {
					enabled: true,
					status: "ready",
					stale: false,
					windows: [
						{ id: "gemini-5h", effectiveUsedPercent: 12 },
						{ id: "gemini-weekly", effectiveUsedPercent: 45 },
					],
				},
				codex: {
					enabled: true,
					status: "ready",
					stale: false,
					windows: [{ id: "primary", effectiveUsedPercent: 30 }],
				},
				claudeAgent: {
					enabled: true,
					status: "ready",
					stale: false,
					windows: [{ id: "seven_day", effectiveUsedPercent: 20 }],
				},
				cursor: {
					enabled: true,
					status: "ready",
					stale: false,
					windows: [{ id: "totalPercentUsed", effectiveUsedPercent: 15 }],
				},
			},
		}),
	);

	const dotHighPath = join(tmpDir, "dot-high.json");
	writeFileSync(
		dotHighPath,
		JSON.stringify({
			providers: {
				codex: {
					enabled: true,
					status: "ready",
					stale: false,
					windows: [
						{
							id: "primary",
							effectiveUsedPercent: 99,
							resetsAt: "2027-01-01T14:00:00Z",
						},
					],
				},
			},
		}),
	);

	const dotStalePath = join(tmpDir, "dot-stale.json");
	writeFileSync(
		dotStalePath,
		JSON.stringify({
			providers: {
				codex: {
					enabled: true,
					status: "ready",
					stale: true,
					windows: [{ id: "primary", effectiveUsedPercent: 10 }],
				},
			},
		}),
	);

	const dotBadPctPath = join(tmpDir, "dot-bad-pct.json");
	writeFileSync(
		dotBadPctPath,
		JSON.stringify({
			providers: {
				codex: {
					enabled: true,
					status: "ready",
					stale: false,
					windows: [{ id: "primary", effectiveUsedPercent: "high" }],
				},
			},
		}),
	);

	const dotOverPctPath = join(tmpDir, "dot-over-pct.json");
	writeFileSync(
		dotOverPctPath,
		JSON.stringify({
			providers: {
				codex: {
					enabled: true,
					status: "ready",
					stale: false,
					windows: [{ id: "primary", effectiveUsedPercent: 101 }],
				},
			},
		}),
	);

	const dotMissingPctPath = join(tmpDir, "dot-missing-pct.json");
	writeFileSync(
		dotMissingPctPath,
		JSON.stringify({
			providers: {
				codex: {
					enabled: true,
					status: "ready",
					stale: false,
					windows: [{ id: "primary" }],
				},
			},
		}),
	);

	const realGit = Bun.which("git") ?? "git";
	Bun.spawnSync([realGit, "init", "--bare", "-b", "main", bareRepo]);
	Bun.spawnSync([realGit, "init", "-b", "main", workRepo]);
	Bun.spawnSync([
		realGit,
		"-C",
		workRepo,
		"config",
		"user.email",
		"test@example.invalid",
	]);
	Bun.spawnSync([realGit, "-C", workRepo, "config", "user.name", "Test"]);
	writeFileSync(join(workRepo, "README.md"), "hello\n");
	Bun.spawnSync([realGit, "-C", workRepo, "add", "README.md"]);
	Bun.spawnSync([realGit, "-C", workRepo, "commit", "-m", "init"]);
	Bun.spawnSync([
		realGit,
		"-C",
		workRepo,
		"remote",
		"add",
		"origin",
		"git@github.com:example/repo.git",
	]);
	Bun.spawnSync([
		realGit,
		"-C",
		workRepo,
		"push",
		bareRepo,
		"main:refs/heads/main",
	]);
	const fullSha = Bun.spawnSync([realGit, "-C", workRepo, "rev-parse", "HEAD"])
		.stdout.toString("utf8")
		.trim();

	// Prepare a second commit on a separate branch for new-SHA dedup tests.
	Bun.spawnSync([realGit, "-C", workRepo, "checkout", "-b", "next"]);
	writeFileSync(join(workRepo, "README.md"), "hello v2\n");
	Bun.spawnSync([realGit, "-C", workRepo, "add", "README.md"]);
	Bun.spawnSync([realGit, "-C", workRepo, "commit", "-m", "v2"]);
	Bun.spawnSync([
		realGit,
		"-C",
		workRepo,
		"push",
		bareRepo,
		"next:refs/heads/next",
	]);
	const secondSha = Bun.spawnSync([
		realGit,
		"-C",
		workRepo,
		"rev-parse",
		"HEAD",
	])
		.stdout.toString("utf8")
		.trim();
	Bun.spawnSync([realGit, "-C", workRepo, "checkout", "main"]);

	writeExecutable(
		join(mockBin, "git"),
		`#!/usr/bin/env bash
if [ "\${1:-}" = "ls-remote" ] && [ "\${2:-}" = "--heads" ] && [ "\${3:-}" = "origin" ]; then
  shift 3
  exec "${realGit}" ls-remote --heads "${bareRepo}" "$@"
fi
exec "${realGit}" "$@"
`,
	);

	return {
		tmpDir,
		mockBin,
		stateDir,
		workRepo,
		bareRepo,
		fullSha,
		secondSha,
		traceFile,
		dotOkPath,
		dotHighPath,
		dotStalePath,
		dotBadPctPath,
		dotOverPctPath,
		dotMissingPctPath,
	};
}

function runLauncher(
	h: Harness,
	args: readonly string[],
	options?: {
		readonly cwd?: string;
		readonly env?: Readonly<Record<string, string>>;
		readonly viaShim?: boolean;
	},
): {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
} {
	const cmd = options?.viaShim
		? ["bash", SH_LAUNCHER, ...args]
		: [process.execPath, TS_LAUNCHER, ...args];
	const res = Bun.spawnSync(cmd, {
		cwd: options?.cwd ?? h.tmpDir,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			PATH: `${h.mockBin}:${process.env.PATH ?? ""}`,
			PROVIDER_CLOUD_STATE_DIR: h.stateDir,
			PROVIDER_CLOUD_MODELS_TOML: join(h.tmpDir, "no-models.toml"),
			MOCK_DOT_JSON: h.dotOkPath,
			MOCK_TRACE: h.traceFile,
			...options?.env,
		},
	});
	return {
		exitCode: res.exitCode,
		stdout: res.stdout.toString("utf8"),
		stderr: res.stderr.toString("utf8"),
	};
}

describe("provider-cloud unit gates", () => {
	test("validates per-provider model policies including codex xhigh, agy carbon + future models, and grok open models", () => {
		expect(() =>
			validateModelPolicy("agy", "gemini-4-neon", "xhigh", "security")
		).not.toThrow();
		expect(() =>
			validateModelPolicy("agy", "gemini-4-neon", "xhigh", "performance")
		).not.toThrow();
		expect(() =>
			validateModelPolicy("agy", "gemini-4-neon", "xhigh", "general")
		).not.toThrow();
		expect(() =>
			validateModelPolicy("agy", "gemini-4-carbon", "high", "security")
		).not.toThrow();
		expect(() =>
			validateModelPolicy("agy", "gemini-4-carbon", "xhigh", "security")
		).toThrow(/caps at --effort high/);
		expect(() =>
			validateModelPolicy("agy", "gemini-5-nova", "medium", "general")
		).not.toThrow();
		expect(() => validateModelPolicy("agy", "gemini-helium", "medium", "eval"))
			.not.toThrow();

		expect(() =>
			validateModelPolicy("codex", "gpt-6.3-astra", "high", "general")
		).not.toThrow();
		expect(() =>
			validateModelPolicy("codex", "gpt-6.3-astra", "xhigh", "general")
		).not.toThrow();
		expect(() =>
			validateModelPolicy("codex", "gpt-6.1-terra", "high", "general")
		).toThrow(/requires model 'gpt-6\.3-astra'/);

		expect(() =>
			validateModelPolicy("claude", "claude-opus-5-6", "xhigh", "security")
		).not.toThrow();
		expect(() =>
			validateModelPolicy("claude", "claude-fable-5-2", "high", "general")
		).toThrow(/banned or premium-priced/);

		expect(() => validateModelPolicy("grok", "grok-5", "high", "general")).not
			.toThrow();
		expect(() => validateModelPolicy("grok", "grok-5-fast", "high", "general"))
			.toThrow(/fast model/);
		expect(() =>
			validateModelPolicy("grok", "deepseek-v4.1-flash", "low", "eval")
		).not.toThrow();
		expect(() =>
			validateModelPolicy("grok", "deepseek-v4.1-flash", "low", "general")
		).not.toThrow();
		expect(() => validateModelPolicy("grok", "kimi-k3", "high", "general")).not
			.toThrow();
		expect(() =>
			validateModelPolicy("grok", "claude-opus-5-6", "high", "general")
		).toThrow(/not allowed for grok cloud builds/);
		expect(() => validateModelPolicy("grok", "gpt-5.4-nano", "low", "setup"))
			.not.toThrow();
		expect(() => validateModelPolicy("grok", "gpt-5.4-nano", "low", "general"))
			.toThrow(/only allowed for dumb setups/);
		expect(() => validateModelPolicy("grok", "deepseek-v4-pro", "low", "eval"))
			.toThrow(/banned or premium-priced/);
	});

	test("privacy gate rejects secrets, local paths, emails, and handle", () => {
		expect(() =>
			checkPromptPrivacy("Run cargo test on crate foo and report results.")
		).not.toThrow();
		for (
			const bad of [
				"Use token op://vault/item/key",
				"Read /Users/alice/secret.txt",
				"Read /home/alice/secret.txt",
				"Send to alice@example.com",
				"Prepared for ifiokjr",
				`${["api", "key"].join("_")}=${"x".repeat(12)}`,
			]
		) {
			expect(() => checkPromptPrivacy(bad)).toThrow(/privacy gate/);
		}
	});

	test("parses GitHub slugs across SSH and HTTPS remotes", () => {
		expect(parseGithubSlug("git@github.com:org/repo.git")).toBe("org/repo");
		expect(parseGithubSlug("https://github.com/org/repo.git")).toBe("org/repo");
		expect(parseGithubSlug("ssh://git@github.com/org/repo")).toBe("org/repo");
		expect(parseGithubSlug("https://gitlab.com/org/repo.git")).toBeNull();
	});

	test("parses dot models quota strictly and filters antigravity gemini windows", () => {
		const raw = JSON.stringify({
			providers: {
				antigravity: {
					enabled: true,
					status: "ready",
					stale: false,
					windows: [
						{ id: "gemini-5h", effectiveUsedPercent: 4 },
						{ id: "gemini-weekly", effectiveUsedPercent: 7 },
						{ id: "3p-weekly", effectiveUsedPercent: 99 },
					],
				},
			},
		});
		const summary = parseDotModelsQuota(raw, "antigravity", "gemini-4-neon");
		expect(summary.maxUsed).toBe(7);
		expect(summary.windows.length).toBe(2);
	});
});

describe("provider-cloud CLI & SQLite concurrency", () => {
	let h: Harness;

	beforeEach(() => {
		h = createHarness();
	});

	afterEach(() => {
		rmSync(h.tmpDir, { recursive: true, force: true });
	});

	test("doctor probes runtime, SQLite WAL, and providers via shell shim", () => {
		const res = runLauncher(h, ["doctor"], { viaShim: true });
		expect(res.exitCode).toBe(0);
		expect(res.stdout).toContain("runtime: bun");
		expect(res.stdout).toContain("SQLite WAL");
		expect(res.stdout).toContain("codex");
		expect(res.stdout).toContain("claude");
		expect(res.stdout).toContain("agy");
		expect(res.stdout).toContain("grok");
		expect(existsSync(h.traceFile)).toBe(false);
	});

	test("repo-bound codex run verifies git, persists SQLite + JSON, and ingests cleanly", () => {
		const res = runLauncher(
			h,
			[
				"run",
				"--provider",
				"codex",
				"--repo",
				"example/repo",
				"--branch",
				"main",
				"--base-sha",
				h.fullSha,
				"--model",
				"gpt-6.3-astra",
				"--effort",
				"high",
				"--env",
				"env-123",
				"--prompt",
				"Run check.",
				"--binding-confirmed",
				"--hosted-usage-pct",
				"10",
			],
			{ cwd: h.workRepo },
		);
		expect(res.exitCode).toBe(0);
		expect(res.stdout).toContain("PROVIDER_CLOUD_RESULT_JSON_BEGIN");
		expect(res.stdout).toContain("status=completed");
		expect(res.stdout).toContain("CLOUD_OK final excerpt from -o");

		const trace = readFileSync(h.traceFile, "utf8");
		expect(trace).toContain(
			"exec --cloud --ignore-user-config --env env-123 -m gpt-6.3-astra --effort high --json -o",
		);
		expect(trace).toContain(`Required base SHA: ${h.fullSha}`);
		expect(trace).not.toContain("example/repo");

		const ingest = runLauncher(h, ["ingest", "--latest", "--json"]);
		expect(ingest.exitCode).toBe(0);
		const parsed = JSON.parse(ingest.stdout) as RunRecord;
		expect(parsed.status).toBe("completed");
		expect(parsed.session_id).toBe("thr_abc123");
		expect(parsed.retrieve_cmd).toBe("codex resume --cloud thr_abc123");
		expect(existsSync(parsed.result_path)).toBe(true);
	});

	test("rejects wrong SHA and dirty working tree on repo-bound run", () => {
		const badSha = runLauncher(
			h,
			[
				"run",
				"--provider",
				"codex",
				"--repo",
				"example/repo",
				"--branch",
				"main",
				"--base-sha",
				"0".repeat(40),
				"--model",
				"gpt-6.3-astra",
				"--env",
				"env-123",
				"--prompt",
				"Run check.",
				"--binding-confirmed",
				"--hosted-usage-pct",
				"10",
			],
			{ cwd: h.workRepo },
		);
		expect(badSha.exitCode).toBe(1);
		expect(badSha.stderr).toContain("does not match --base-sha");

		writeFileSync(join(h.workRepo, "README.md"), "dirty\n");
		const dirty = runLauncher(
			h,
			[
				"run",
				"--provider",
				"codex",
				"--repo",
				"example/repo",
				"--branch",
				"main",
				"--base-sha",
				h.fullSha,
				"--model",
				"gpt-6.3-astra",
				"--env",
				"env-123",
				"--prompt",
				"Run check.",
				"--binding-confirmed",
				"--hosted-usage-pct",
				"10",
			],
			{ cwd: h.workRepo },
		);
		expect(dirty.exitCode).toBe(1);
		expect(dirty.stderr).toContain("working tree is not clean");
	});

	test("repo-free codex runs in empty temp dir and rejects incomplete streams", () => {
		const ok = runLauncher(h, [
			"run",
			"--provider",
			"codex",
			"--repo-free",
			"--model",
			"gpt-6.3-astra",
			"--effort",
			"low",
			"--task-class",
			"eval",
			"--prompt",
			"Reply CLOUD_OK.",
			"--hosted-usage-unknown-trial",
			"--included-tier-only",
		]);
		expect(ok.exitCode).toBe(0);
		const trace = readFileSync(h.traceFile, "utf8");
		expect(trace).toContain("provider-cloud-empty.");
		expect(trace).toContain("--skip-git-repo-check");
		expect(trace).not.toContain("--env ");

		const noThread = runLauncher(
			h,
			[
				"run",
				"--provider",
				"codex",
				"--repo-free",
				"--model",
				"gpt-6.3-astra",
				"--prompt",
				"Check.",
				"--hosted-usage-pct",
				"10",
			],
			{ env: { MOCK_CODEX_NO_THREAD: "1" } },
		);
		expect(noThread.exitCode).toBe(1);
		expect(noThread.stderr).toContain("marked ambiguous");

		// Reconciling the single active ambiguous run clears it cleanly.
		const rec = runLauncher(h, [
			"reconcile",
			"--status",
			"failed",
			"--note",
			"missing thread id",
		]);
		expect(rec.exitCode).toBe(0);

		const noComplete = runLauncher(
			h,
			[
				"run",
				"--provider",
				"codex",
				"--repo-free",
				"--model",
				"gpt-6.3-astra",
				"--prompt",
				"Check.",
				"--hosted-usage-pct",
				"10",
			],
			{ env: { MOCK_CODEX_NO_COMPLETE: "1" } },
		);
		expect(noComplete.exitCode).toBe(1);
	});

	test("detached claude run does NOT block other providers/repos/branches, and advancing SHA or --force works cleanly", () => {
		const claudeRun = runLauncher(
			h,
			[
				"run",
				"--provider",
				"claude",
				"--repo",
				"example/repo",
				"--branch",
				"main",
				"--base-sha",
				h.fullSha,
				"--model",
				"claude-sonnet-5-6",
				"--effort",
				"high",
				"--allow-interactive",
				"--clean-checkout-confirmed",
				"--binding-confirmed",
				"--prompt",
				"Implement scoped fix.",
				"--hosted-usage-unknown-trial",
				"--included-tier-only",
			],
			{ cwd: h.workRepo },
		);
		expect(claudeRun.exitCode).toBe(0);
		expect(claudeRun.stdout).toContain("status=detached");
		expect(claudeRun.stdout).toContain("session_01AbCdEf99");

		// 1. Completely different provider (agy gemini-4-carbon) on same repo/branch is NOT blocked!
		const agyDry = runLauncher(h, [
			"dry-run",
			"--provider",
			"agy",
			"--repo",
			"example/repo",
			"--branch",
			"main",
			"--base-sha",
			h.fullSha,
			"--model",
			"gemini-4-carbon",
			"--effort",
			"high",
			"--task-class",
			"security",
			"--project",
			"proj-1",
			"--allow-interactive",
			"--binding-confirmed",
			"--prompt",
			"Audit vault.",
			"--hosted-usage-unknown-trial",
			"--included-tier-only",
		]);
		expect(agyDry.exitCode).toBe(0);
		expect(agyDry.stdout).toContain("model: gemini-4-carbon");
		expect(agyDry.stdout).toContain("effort: high");

		// 2. Exact same (claude, example/repo, main, fullSha) warns/blocks duplicate retry without --force.
		const dupSameSha = runLauncher(h, [
			"dry-run",
			"--provider",
			"claude",
			"--repo",
			"example/repo",
			"--branch",
			"main",
			"--base-sha",
			h.fullSha,
			"--model",
			"claude-sonnet-5-6",
			"--effort",
			"high",
			"--allow-interactive",
			"--clean-checkout-confirmed",
			"--binding-confirmed",
			"--prompt",
			"Duplicate retry.",
			"--hosted-usage-unknown-trial",
			"--included-tier-only",
		]);
		expect(dupSameSha.exitCode).toBe(1);
		expect(dupSameSha.stderr).toContain("exact same SHA");

		// 3. Same (claude, example/repo, main) on a NEW commit SHA is NOT blocked!
		const newShaDry = runLauncher(h, [
			"dry-run",
			"--provider",
			"claude",
			"--repo",
			"example/repo",
			"--branch",
			"main",
			"--base-sha",
			h.secondSha,
			"--model",
			"claude-sonnet-5-6",
			"--effort",
			"high",
			"--allow-interactive",
			"--clean-checkout-confirmed",
			"--binding-confirmed",
			"--prompt",
			"Next commit work.",
			"--hosted-usage-unknown-trial",
			"--included-tier-only",
		]);
		expect(newShaDry.exitCode).toBe(0);

		// 4. --force overrides same-SHA guard cleanly.
		const forced = runLauncher(h, [
			"dry-run",
			"--provider",
			"claude",
			"--repo",
			"example/repo",
			"--branch",
			"main",
			"--base-sha",
			h.fullSha,
			"--model",
			"claude-sonnet-5-6",
			"--effort",
			"high",
			"--allow-interactive",
			"--clean-checkout-confirmed",
			"--binding-confirmed",
			"--force",
			"--prompt",
			"Intentional rerun.",
			"--hosted-usage-unknown-trial",
			"--included-tier-only",
		]);
		expect(forced.exitCode).toBe(0);
	});

	test("auto-reaps dead PIDs and ignores legacy bash hold.json without global wedging", () => {
		// Drop a corrupt legacy hold.json from the old Bash script.
		writeFileSync(join(h.stateDir, "hold.json"), "{corrupt legacy json");

		// Insert a stale 'running' row with a guaranteed-dead PID.
		const store = new StateStore(h.stateDir);
		const scope = computeScope("codex", "repo-free", "none");
		store.claimRun(
			{
				run_id: "stale-dead-run",
				scope,
				provider: "codex",
				model: "gpt-6.3-astra",
				effort: "low",
				task_class: "eval",
				mode: "stream-json",
				repo: "repo-free",
				branch: "none",
				base_sha: "0".repeat(40),
				status: "running",
				pid: 999999,
				exit_code: null,
				session_id: "",
				view_url: "",
				retrieve_cmd: "",
				log_path: "",
				result_path: join(h.stateDir, "runs", "stale-dead-run.json"),
				output_excerpt: "",
				note: "simulated crash",
				started_at: "2027-01-01T00:00:00Z",
				updated_at: "2027-01-01T00:00:00Z",
			},
			true,
			true,
		);
		store.close();

		// Launching codex dry-run succeeds: dead PID auto-reaped and legacy hold.json non-blocking!
		const dry = runLauncher(h, [
			"dry-run",
			"--provider",
			"codex",
			"--repo-free",
			"--model",
			"gpt-6.3-astra",
			"--prompt",
			"Check.",
			"--hosted-usage-pct",
			"10",
		]);
		expect(dry.exitCode).toBe(0);

		const verify = new StateStore(h.stateDir);
		expect(verify.getRun("stale-dead-run")?.status).toBe("crashed");
		verify.close();

		// doctor surfaces non-blocking legacy hold notice; reconcile --legacy cleans it up.
		const doc = runLauncher(h, ["doctor"]);
		expect(doc.stdout).toContain("legacy_holds: 1 (non-blocking");
		const clean = runLauncher(h, [
			"reconcile",
			"--legacy",
			"--status",
			"completed",
			"--note",
			"cleanup old bash hold",
		]);
		expect(clean.exitCode).toBe(0);
		expect(existsSync(join(h.stateDir, "hold.json"))).toBe(false);
	});

	test("blocks genuinely live PID on the same scope", () => {
		const store = new StateStore(h.stateDir);
		const scope = computeScope("codex", "repo-free", "none");
		store.claimRun(
			{
				run_id: "live-run",
				scope,
				provider: "codex",
				model: "gpt-6.3-astra",
				effort: "low",
				task_class: "eval",
				mode: "stream-json",
				repo: "repo-free",
				branch: "none",
				base_sha: "0".repeat(40),
				status: "running",
				pid: process.pid,
				exit_code: null,
				session_id: "",
				view_url: "",
				retrieve_cmd: "",
				log_path: "/tmp/live.log",
				result_path: join(h.stateDir, "runs", "live-run.json"),
				output_excerpt: "",
				note: "live test",
				started_at: "2027-01-01T00:00:00Z",
				updated_at: "2027-01-01T00:00:00Z",
			},
			true,
			true,
		);
		store.close();

		const blocked = runLauncher(h, [
			"dry-run",
			"--provider",
			"codex",
			"--repo-free",
			"--model",
			"gpt-6.3-astra",
			"--prompt",
			"Check.",
			"--hosted-usage-pct",
			"10",
		]);
		expect(blocked.exitCode).toBe(1);
		expect(blocked.stderr).toContain("live launch already in progress");
	});

	test("env registry CRUD + status --json + quota validation + grok fail-closed", () => {
		const setEnv = runLauncher(h, [
			"env",
			"set",
			"--provider",
			"codex",
			"--repo",
			"example/repo",
			"--env",
			"env-999",
			"--note",
			"rust+bun",
		]);
		expect(setEnv.exitCode).toBe(0);

		const getEnv = runLauncher(h, [
			"env",
			"get",
			"--provider",
			"codex",
			"--repo",
			"example/repo",
			"--json",
		]);
		expect(getEnv.exitCode).toBe(0);
		expect(JSON.parse(getEnv.stdout).env_id).toBe("env-999");

		const status = runLauncher(h, ["status", "--json"]);
		expect(status.exitCode).toBe(0);
		expect(JSON.parse(status.stdout).environments.length).toBe(1);

		// Quota validation edge cases
		expect(
			runLauncher(h, [
				"run",
				"--provider",
				"codex",
				"--repo-free",
				"--model",
				"gpt-6.3-astra",
				"--prompt",
				"Hi",
				"--hosted-usage-pct",
				"10",
				"--dot-models-json",
				h.dotOkPath,
			]).exitCode,
		).toBe(1);
		for (
			const badQuota of [
				h.dotMissingPctPath,
				h.dotBadPctPath,
				h.dotOverPctPath,
				h.dotStalePath,
			]
		) {
			expect(
				runLauncher(h, [
					"dry-run",
					"--provider",
					"codex",
					"--repo-free",
					"--model",
					"gpt-6.3-astra",
					"--prompt",
					"Hi",
					"--hosted-usage-pct",
					"10",
					"--dot-models-json",
					badQuota,
				]).exitCode,
			).toBe(1);
		}

		// High 99% still allowed (no fixed cutoff)
		const high = runLauncher(h, [
			"dry-run",
			"--provider",
			"codex",
			"--repo-free",
			"--model",
			"gpt-6.3-astra",
			"--prompt",
			"Hi",
			"--hosted-usage-pct",
			"99",
			"--dot-models-json",
			h.dotHighPath,
		]);
		expect(high.exitCode).toBe(0);
		expect(high.stdout).toContain("max_used=99%");
		expect(high.stdout).toContain("resets 2027-01-01T14:00:00Z");

		// Grok run fails closed
		const grokRun = runLauncher(h, [
			"run",
			"--provider",
			"grok",
			"--repo",
			"example/repo",
			"--branch",
			"main",
			"--base-sha",
			h.fullSha,
			"--model",
			"grok-5",
			"--binding-confirmed",
			"--prompt",
			"Build.",
			"--hosted-usage-pct",
			"10",
		]);
		expect(grokRun.exitCode).toBe(1);
		expect(grokRun.stderr).toContain("failing closed");

		// Paid overage & --environment rejected
		expect(
			runLauncher(h, [
				"dry-run",
				"--provider",
				"codex",
				"--repo-free",
				"--model",
				"gpt-6.3-astra",
				"--prompt",
				"Hi",
				"--hosted-usage-pct",
				"10",
				"--paid-overage",
			]).exitCode,
		).toBe(1);
		expect(
			runLauncher(h, [
				"dry-run",
				"--provider",
				"claude",
				"--repo",
				"example/repo",
				"--branch",
				"main",
				"--base-sha",
				h.fullSha,
				"--model",
				"claude-opus-5-6",
				"--environment",
				"ccpool_123",
				"--allow-interactive",
				"--clean-checkout-confirmed",
				"--binding-confirmed",
				"--prompt",
				"Hi",
				"--hosted-usage-pct",
				"10",
			]).exitCode,
		).toBe(1);
	});
});

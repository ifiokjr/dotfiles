#!/usr/bin/env bun
/**
 * provider-cloud — Strict TypeScript launcher for provider-hosted cloud VMs.
 *
 * Manages policy validation, git verification, quota checks, SQLite WAL state
 * (liveness-checked per-scope concurrency with zero sticky global holds),
 * environment bindings, and structured T3 output ingestion.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export type Provider = "agy" | "codex" | "claude" | "grok";
export type Effort = "low" | "medium" | "high" | "xhigh";
export type TaskClass = "general" | "performance" | "security" | "eval" | "setup";
export type SessionMode = "stream-json" | "pty-detached" | "interactive";
export type RunStatus =
	| "running"
	| "completed"
	| "detached"
	| "ambiguous"
	| "crashed"
	| "cancelled"
	| "failed";
export type ReconcileStatus = "completed" | "cancelled" | "failed";

export interface RunRecord {
	readonly run_id: string;
	readonly scope: string;
	readonly provider: Provider;
	readonly model: string;
	readonly effort: Effort;
	readonly task_class: TaskClass;
	readonly mode: SessionMode;
	readonly repo: string;
	readonly branch: string;
	readonly base_sha: string;
	readonly status: RunStatus;
	readonly pid: number | null;
	readonly exit_code: number | null;
	readonly session_id: string;
	readonly view_url: string;
	readonly retrieve_cmd: string;
	readonly log_path: string;
	readonly result_path: string;
	readonly output_excerpt: string;
	readonly note: string;
	readonly started_at: string;
	readonly updated_at: string;
}

export interface EnvironmentRecord {
	readonly provider: Provider;
	readonly repo: string;
	readonly env_id: string;
	readonly project_id: string;
	readonly note: string;
	readonly updated_at: string;
}

interface QuotaWindow {
	readonly id: string;
	readonly effectiveUsedPercent: number;
	readonly resetsAt: string | null;
}

export interface QuotaSummary {
	readonly providerKey: string;
	readonly maxUsed: number;
	readonly windows: readonly QuotaWindow[];
}

export interface LegacyHoldNotice {
	readonly path: string;
	readonly detail: string;
}

const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000;
const LS_REMOTE_TIMEOUT_MS = 30 * 1000;

const VALID_PROVIDERS: readonly Provider[] = ["agy", "codex", "claude", "grok"];
const VALID_EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh"];
const VALID_TASK_CLASSES: readonly TaskClass[] = [
	"general",
	"performance",
	"security",
	"eval",
	"setup",
];
const VALID_RECONCILE_STATUSES: readonly ReconcileStatus[] = [
	"completed",
	"cancelled",
	"failed",
];

const BUILTIN_BANNED_MODELS: readonly string[] = [
	"deepseek-v4-pro",
	"gpt-6-astra",
	"gpt-6.2-astra",
	"gpt-5.6-cyber",
	"gpt-5.5-pro",
	"claude-fable-5-1",
	"claude-fable-5-2",
];

const GROK_SETUP_CHEAP_MODELS = new Set<string>([
	"gpt-5.4-nano",
	"gemini-2.5-flash",
	"gemini-3-flash",
	"claude-haiku-5-5",
]);

export class CliError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CliError";
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProvider(value: string): value is Provider {
	return (VALID_PROVIDERS as readonly string[]).includes(value);
}

function isEffort(value: string): value is Effort {
	return (VALID_EFFORTS as readonly string[]).includes(value);
}

function isTaskClass(value: string): value is TaskClass {
	return (VALID_TASK_CLASSES as readonly string[]).includes(value);
}

function isReconcileStatus(value: string): value is ReconcileStatus {
	return (VALID_RECONCILE_STATUSES as readonly string[]).includes(value);
}

function nowUtc(): string {
	return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function compactTimestamp(): string {
	return nowUtc().replace(/[-:]/g, "");
}

export function sha256Prefix(input: string, len = 12): string {
	return createHash("sha256").update(input).digest("hex").slice(0, len);
}

export function computeScope(
	provider: string,
	repo: string,
	branch: string,
): string {
	const clean = (s: string): string =>
		s.toLowerCase().replace(/[^a-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") ||
		"x";
	const raw = `${provider.toLowerCase()}|${repo.toLowerCase()}|${branch}`;
	const slug = `${clean(provider)}-${clean(repo)}-${clean(branch)}`.slice(
		0,
		72,
	);
	return `${slug}-${sha256Prefix(raw, 8)}`;
}

export function stripAnsi(text: string): string {
	return Bun.stripANSI(text).replace(/\r/g, "");
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = isRecord(error) && typeof error.code === "string"
			? error.code
			: "";
		return code === "EPERM";
	}
}

export function getStateDir(): string {
	const override = process.env.PROVIDER_CLOUD_STATE_DIR;
	if (override && override.length > 0) return override;
	const xdg = process.env.XDG_STATE_HOME;
	if (xdg && xdg.length > 0) return join(xdg, "provider-cloud");
	return join(homedir(), ".local", "state", "provider-cloud");
}

function getRunTimeoutMs(): number {
	const raw = process.env.PROVIDER_CLOUD_TIMEOUT_MS;
	if (raw && /^\d+$/.test(raw)) {
		const parsed = Number(raw);
		if (parsed > 0) return parsed;
	}
	return DEFAULT_RUN_TIMEOUT_MS;
}

function ensurePrivateDir(dirPath: string): void {
	mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

function atomicWriteJson(filePath: string, data: unknown, mode = 0o600): void {
	ensurePrivateDir(dirname(filePath));
	const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode });
	renameSync(tmpPath, filePath);
}

function loadDynamicBansFromModelsToml(): readonly string[] {
	const tomlPath = process.env.PROVIDER_CLOUD_MODELS_TOML ??
		join(homedir(), ".config", "agents", "models.toml");
	if (!existsSync(tomlPath)) return [];
	try {
		const raw = readFileSync(tomlPath, "utf8");
		const parsed: unknown = Bun.TOML.parse(raw);
		if (!isRecord(parsed) || !isRecord(parsed.bans)) return [];
		const out: string[] = [];
		for (const key of ["models", "explicit_only"] as const) {
			const list = parsed.bans[key];
			if (Array.isArray(list)) {
				for (const entry of list) {
					if (typeof entry === "string" && entry.trim().length > 0) {
						out.push(entry.trim().toLowerCase());
					}
				}
			}
		}
		return out;
	} catch {
		return [];
	}
}

export function defaultEffortFor(
	provider: Provider,
	model: string,
	taskClass: TaskClass,
): Effort {
	switch (provider) {
		case "agy": {
			if (model === "gemini-4-neon") {
				if (taskClass === "performance" || taskClass === "security") {
					return "xhigh";
				}
				if (taskClass === "eval" || taskClass === "setup") return "low";
				return "medium";
			}
			if (model === "gemini-4-carbon") {
				if (taskClass === "performance" || taskClass === "security") {
					return "high";
				}
				return "medium";
			}
			return "medium";
		}
		case "codex": {
			if (taskClass === "eval" || taskClass === "setup") return "low";
			if (taskClass === "performance" || taskClass === "security") {
				return "high";
			}
			return "medium";
		}
		case "claude": {
			if (taskClass === "eval" || taskClass === "setup") return "low";
			if (taskClass === "performance" || taskClass === "security") {
				return "high";
			}
			return model === "claude-opus-5-6" ? "high" : "medium";
		}
		case "grok":
			return "high";
	}
}

export function validateModelPolicy(
	provider: Provider,
	model: string,
	effort: Effort,
	taskClass: TaskClass,
): void {
	const lower = model.toLowerCase();
	const dynamicBans = loadDynamicBansFromModelsToml();

	if (
		lower.includes("deepseek-v4-pro") ||
		lower.startsWith("glm-") ||
		BUILTIN_BANNED_MODELS.includes(lower) ||
		dynamicBans.some((ban) => ban === lower || ban.endsWith(`/${lower}`))
	) {
		throw new CliError(
			`model '${model}' is banned or premium-priced under global rules`,
		);
	}

	if (
		lower.endsWith("-fast") ||
		lower.includes("-fast-") ||
		lower.includes("fast-mode") ||
		lower.includes("fastmode")
	) {
		throw new CliError(`fast model '${model}' is forbidden under cloud policy`);
	}

	switch (provider) {
		case "agy": {
			if (model === "gemini-4-neon") {
				if (
					effort === "xhigh" &&
					taskClass !== "performance" &&
					taskClass !== "security"
				) {
					throw new CliError(
						`agy model 'gemini-4-neon' at --effort xhigh is reserved for performance and security audit work (--task-class performance|security); use low|medium|high for '${taskClass}' tasks`,
					);
				}
				return;
			}
			if (model === "gemini-4-carbon") {
				if (effort === "xhigh") {
					throw new CliError(
						`agy model 'gemini-4-carbon' caps at --effort high (got 'xhigh'); use low|medium|high`,
					);
				}
				return;
			}
			if (model === "gemini-helium") {
				if (effort === "xhigh") {
					throw new CliError(
						`agy model 'gemini-helium' allows --effort low|medium|high (got 'xhigh'); use gemini-4-neon for xhigh performance/security work`,
					);
				}
				return;
			}
			throw new CliError(
				`model '${model}' is not allowed for provider 'agy' (allowed: gemini-4-neon, gemini-4-carbon, gemini-helium)`,
			);
		}
		case "codex": {
			if (model !== "gpt-6.3-astra") {
				throw new CliError(
					`chatgpt/codex cloud requires model 'gpt-6.3-astra' (got '${model}')`,
				);
			}
			if (effort === "xhigh") {
				throw new CliError(
					`codex effort 'xhigh' exceeds ceiling (allowed: low|medium|high)`,
				);
			}
			return;
		}
		case "claude": {
			if (model !== "claude-opus-5-6" && model !== "claude-sonnet-5-6") {
				throw new CliError(
					`claude cloud prefers 'claude-opus-5-6' or 'claude-sonnet-5-6' depending on the task (got '${model}')`,
				);
			}
			return;
		}
		case "grok": {
			const isGrok5 = /^grok-?5(?:[-.]|$)/.test(lower);
			const isDeepSeekFlash = /^deepseek-v4\.?1-flash(?:[-.]|$)/.test(lower);
			if (isGrok5) return;
			if (isDeepSeekFlash) {
				if (taskClass !== "eval") {
					throw new CliError(
						`3rd-party DeepSeek model '${model}' on grok cloud is only allowed for mundane eval work (--task-class eval; got '${taskClass}')`,
					);
				}
				return;
			}
			if (GROK_SETUP_CHEAP_MODELS.has(lower)) {
				if (taskClass !== "setup") {
					throw new CliError(
						`super cheap 3rd-party model '${model}' on grok cloud is only allowed for dumb setups (--task-class setup; got '${taskClass}')`,
					);
				}
				return;
			}
			throw new CliError(
				`model '${model}' is not allowed for grok cloud builds (only grok-5 for real builds; no fast models; no 3rd-party models except DeepSeek V4.1 Flash for --task-class eval and super cheap models for --task-class setup)`,
			);
		}
	}
}

export function checkPromptPrivacy(prompt: string): void {
	const rules: readonly [RegExp, string][] = [
		[
			/(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|op:\/\/\S+|BEGIN [A-Z ]*PRIVATE KEY|Bearer\s+[A-Za-z0-9._-]{16,})/,
			"credential/token pattern",
		],
		[
			/(api[_-]?key|password|secret|access[_-]?token)\s*[:=]\s*\S{6,}/i,
			"inline secret assignment",
		],
		[
			/(\/Users\/\S+|\/home\/\S+|~\/\S+|C:\\Users\\\S+)/,
			"private local filesystem path",
		],
		[/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, "email address"],
		[/\bifiokjr\b/, "personal handle"],
	];

	for (const [pattern, label] of rules) {
		if (pattern.test(prompt)) {
			throw new CliError(`prompt rejected by privacy gate: detected ${label}`);
		}
	}
}

export function parseGithubSlug(url: string): string | null {
	let slug: string | null = null;
	if (url.startsWith("git@github.com:")) {
		slug = url.slice("git@github.com:".length);
	} else if (url.startsWith("https://github.com/")) {
		slug = url.slice("https://github.com/".length);
	} else if (url.startsWith("ssh://git@github.com/")) {
		slug = url.slice("ssh://git@github.com/".length);
	}
	if (!slug) return null;
	return slug.replace(/\.git$/, "");
}

export function validateRepoBindingArgs(
	repo: string,
	branch: string,
	baseSha: string,
	bindingConfirmed: boolean,
): void {
	if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
		throw new CliError(
			`invalid --repo '${repo}': expected owner/name (no URLs or local paths)`,
		);
	}
	if (!bindingConfirmed) {
		throw new CliError(
			"explicit repo/provider binding required: pass --binding-confirmed after confirming an authorized existing provider integration",
		);
	}
	if (!branch || !/^[A-Za-z0-9._/-]+$/.test(branch)) {
		throw new CliError(`invalid --branch '${branch}'`);
	}
	if (!/^[0-9a-fA-F]{40}$/.test(baseSha)) {
		throw new CliError(
			`invalid --base-sha '${baseSha}': expected full 40-hex commit SHA`,
		);
	}
}

function runCommandSync(
	cmd: readonly string[],
	options?: { readonly cwd?: string; readonly timeoutMs?: number },
): {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
} {
	const result = Bun.spawnSync([...cmd], {
		cwd: options?.cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: options?.timeoutMs,
	});
	return {
		exitCode: result.exitCode,
		stdout: result.stdout.toString("utf8"),
		stderr: result.stderr.toString("utf8"),
	};
}

function commandExists(name: string): boolean {
	return Bun.which(name) !== null;
}

export function verifyGitCheckout(
	repo: string,
	branch: string,
	baseSha: string,
): void {
	if (!commandExists("git")) {
		throw new CliError("required command not found: git");
	}
	const inside = runCommandSync(["git", "rev-parse", "--is-inside-work-tree"]);
	if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
		throw new CliError("repo-bound run must be executed inside a git checkout");
	}
	const status = runCommandSync(["git", "status", "--porcelain"]);
	if (status.stdout.trim().length > 0) {
		throw new CliError(
			"working tree is not clean; refusing to launch cloud run with unpublished changes",
		);
	}
	const origin = runCommandSync(["git", "remote", "get-url", "origin"]);
	if (origin.exitCode !== 0 || origin.stdout.trim().length === 0) {
		throw new CliError("git remote 'origin' is missing");
	}
	const originSlug = parseGithubSlug(origin.stdout.trim());
	if (!originSlug) {
		throw new CliError(
			`origin URL '${origin.stdout.trim()}' is not a recognized GitHub remote`,
		);
	}
	if (originSlug.toLowerCase() !== repo.toLowerCase()) {
		throw new CliError(
			`origin slug '${originSlug}' does not match --repo '${repo}'`,
		);
	}
	const headRes = runCommandSync(["git", "rev-parse", "HEAD"]);
	const headSha = headRes.stdout.trim().toLowerCase();
	const wantSha = baseSha.toLowerCase();
	if (headSha !== wantSha) {
		throw new CliError(
			`local HEAD '${headSha}' does not match --base-sha '${wantSha}'`,
		);
	}
	const lsRemote = runCommandSync(
		["git", "ls-remote", "--heads", "origin", `refs/heads/${branch}`],
		{ timeoutMs: LS_REMOTE_TIMEOUT_MS },
	);
	if (lsRemote.exitCode !== 0) {
		throw new CliError(
			`git ls-remote failed or timed out for refs/heads/${branch}`,
		);
	}
	const firstLine = lsRemote.stdout.split("\n")[0]?.trim() ?? "";
	const remoteSha = (firstLine.split(/\s+/)[0] ?? "").toLowerCase();
	if (!remoteSha) {
		throw new CliError(`branch 'refs/heads/${branch}' is not published on origin`);
	}
	if (remoteSha !== wantSha) {
		throw new CliError(
			`published refs/heads/${branch} (${remoteSha}) does not match --base-sha (${wantSha})`,
		);
	}
	info(`git checkout verified: branch=${branch} head=${headSha} matches origin`);
}

export function parseDotModelsQuota(
	rawJson: string,
	providerKey: string,
	model: string,
): QuotaSummary {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		throw new CliError("dot models output is not valid JSON");
	}
	if (!isRecord(parsed) || !isRecord(parsed.providers)) {
		throw new CliError("dot models output missing providers map");
	}
	const entry = parsed.providers[providerKey];
	if (!isRecord(entry)) {
		throw new CliError(`provider '${providerKey}' is missing from dot models`);
	}
	if (entry.enabled !== true) {
		throw new CliError(`provider '${providerKey}' is not enabled in dot models`);
	}
	const status = typeof entry.status === "string" ? entry.status : "missing";
	if (status !== "ready") {
		throw new CliError(
			`provider '${providerKey}' status is '${status}' (expected 'ready')`,
		);
	}
	if (entry.stale !== false) {
		throw new CliError(
			`provider '${providerKey}' quota data is stale; refresh before launching`,
		);
	}
	const rawWindows = Array.isArray(entry.windows) ? entry.windows : [];
	const filtered = rawWindows.filter((w) => {
		if (providerKey === "antigravity" && model.startsWith("gemini-")) {
			return (
				isRecord(w) && typeof w.id === "string" && w.id.startsWith("gemini-")
			);
		}
		return true;
	});
	if (filtered.length === 0) {
		throw new CliError(
			`no quota windows reported for provider '${providerKey}'; refusing to launch without quota data`,
		);
	}
	const windows: QuotaWindow[] = [];
	let maxUsed = 0;
	for (const item of filtered) {
		if (!isRecord(item)) {
			throw new CliError(
				`non-numeric, missing, or out-of-range (0-100) effectiveUsedPercent for provider '${providerKey}'; refusing to assume 0%`,
			);
		}
		const pct = item.effectiveUsedPercent;
		if (
			typeof pct !== "number" ||
			!Number.isFinite(pct) ||
			pct < 0 ||
			pct > 100
		) {
			throw new CliError(
				`non-numeric, missing, or out-of-range (0-100) effectiveUsedPercent for provider '${providerKey}'; refusing to assume 0%`,
			);
		}
		const id = typeof item.id === "string" && item.id.length > 0
			? item.id
			: "window";
		const resetsAt = typeof item.resetsAt === "string" && item.resetsAt.length > 0
			? item.resetsAt
			: null;
		const floored = Math.floor(pct);
		if (floored > maxUsed) maxUsed = floored;
		windows.push({ id, effectiveUsedPercent: floored, resetsAt });
	}
	return { providerKey, maxUsed, windows };
}

function checkDotModelsQuota(
	providerKey: string,
	model: string,
	dotModelsJsonPath: string | null,
	isDryRun: boolean,
): QuotaSummary {
	let rawJson: string;
	if (dotModelsJsonPath) {
		if (!isDryRun) {
			throw new CliError(
				"--dot-models-json is only allowed for dry-run; run must query live dot models",
			);
		}
		if (!existsSync(dotModelsJsonPath)) {
			throw new CliError(`--dot-models-json file not found: ${dotModelsJsonPath}`);
		}
		rawJson = readFileSync(dotModelsJsonPath, "utf8");
	} else {
		if (!commandExists("dot")) {
			throw new CliError("required command not found: dot");
		}
		const res = runCommandSync(["dot", "models", "status", "--json"]);
		if (res.exitCode !== 0) {
			throw new CliError(
				"dot models status --json failed; refusing to launch without fresh quota data",
			);
		}
		rawJson = res.stdout;
	}
	const summary = parseDotModelsQuota(rawJson, providerKey, model);
	const formatted = summary.windows
		.map((w) =>
			`${w.id}=${w.effectiveUsedPercent}%${w.resetsAt ? `(resets ${w.resetsAt})` : ""}`
		)
		.join(", ");
	info(
		`dot models quota: provider=${summary.providerKey} max_used=${summary.maxUsed}% windows=[${formatted}] (no fixed cloud cutoff; agent judges per task)`,
	);
	return summary;
}

function checkHostedCapGate(
	provider: Provider,
	hostedUsagePct: string | null,
	unknownTrial: boolean,
	includedTierOnly: boolean,
	paidOverage: boolean,
): void {
	if (paidOverage) {
		throw new CliError(
			"paid overage is forbidden; only included hosted compute is allowed",
		);
	}
	if (hostedUsagePct !== null) {
		if (!/^\d+$/.test(hostedUsagePct)) {
			throw new CliError(
				`invalid --hosted-usage-pct '${hostedUsagePct}': expected integer 0-100`,
			);
		}
		const pct = Number(hostedUsagePct);
		if (pct > 100) {
			throw new CliError(
				`invalid --hosted-usage-pct '${hostedUsagePct}': must be 0-100`,
			);
		}
		info(
			`hosted compute usage: ${pct}% (no fixed cloud cutoff; agent judges per task)`,
		);
		return;
	}
	if (!unknownTrial || !includedTierOnly) {
		throw new CliError(
			"hosted compute cap is unknown; pass --hosted-usage-pct <0-100> OR both --hosted-usage-unknown-trial and --included-tier-only",
		);
	}
	info(
		`hosted compute usage unknown: explicit included-tier opt-in accepted for ${provider} (no paid overage)`,
	);
}

// ---------------------------------------------------------------------------
// SQLite state store (WAL + busy_timeout, zero lockfiles, zero sticky holds)
// ---------------------------------------------------------------------------

export class StateStore {
	readonly db: Database;
	readonly stateDir: string;
	readonly runsDir: string;
	readonly logDir: string;

	constructor(stateDir: string) {
		this.stateDir = stateDir;
		this.runsDir = join(stateDir, "runs");
		this.logDir = join(stateDir, "logs");
		ensurePrivateDir(stateDir);
		ensurePrivateDir(this.runsDir);
		ensurePrivateDir(this.logDir);

		const dbPath = join(stateDir, "state.sqlite");
		this.db = new Database(dbPath, { create: true });
		this.db.run("PRAGMA journal_mode = WAL;");
		this.db.run("PRAGMA busy_timeout = 5000;");
		this.db.run("PRAGMA foreign_keys = ON;");

		this.db.run(`
			CREATE TABLE IF NOT EXISTS environments (
				provider TEXT NOT NULL,
				repo TEXT NOT NULL,
				env_id TEXT NOT NULL DEFAULT '',
				project_id TEXT NOT NULL DEFAULT '',
				note TEXT NOT NULL DEFAULT '',
				updated_at TEXT NOT NULL,
				PRIMARY KEY (provider, repo)
			);
		`);

		this.db.run(`
			CREATE TABLE IF NOT EXISTS runs (
				run_id TEXT PRIMARY KEY,
				scope TEXT NOT NULL,
				provider TEXT NOT NULL,
				repo TEXT NOT NULL,
				branch TEXT NOT NULL,
				base_sha TEXT NOT NULL,
				model TEXT NOT NULL,
				effort TEXT NOT NULL,
				task_class TEXT NOT NULL,
				mode TEXT NOT NULL,
				status TEXT NOT NULL,
				pid INTEGER,
				exit_code INTEGER,
				session_id TEXT NOT NULL DEFAULT '',
				view_url TEXT NOT NULL DEFAULT '',
				retrieve_cmd TEXT NOT NULL DEFAULT '',
				log_path TEXT NOT NULL DEFAULT '',
				result_path TEXT NOT NULL DEFAULT '',
				output_excerpt TEXT NOT NULL DEFAULT '',
				note TEXT NOT NULL DEFAULT '',
				started_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
		`);
		this.db.run(
			"CREATE INDEX IF NOT EXISTS idx_runs_scope_status ON runs(scope, status);",
		);
		this.db.run(
			"CREATE INDEX IF NOT EXISTS idx_runs_updated ON runs(updated_at DESC);",
		);

		this.migrateLegacyEnvironments();
	}

	close(): void {
		this.db.close();
	}

	private migrateLegacyEnvironments(): void {
		const legacyPath = join(this.stateDir, "environments.json");
		if (!existsSync(legacyPath)) return;
		try {
			const parsed: unknown = JSON.parse(readFileSync(legacyPath, "utf8"));
			if (!isRecord(parsed)) return;
			const stmt = this.db.prepare(`
				INSERT OR IGNORE INTO environments (provider, repo, env_id, project_id, note, updated_at)
				VALUES (?1, ?2, ?3, ?4, ?5, ?6)
			`);
			for (const val of Object.values(parsed)) {
				if (!isRecord(val)) continue;
				const provider = typeof val.provider === "string" ? val.provider : "";
				const repo = typeof val.repo === "string" ? val.repo : "";
				if (!isProvider(provider) || repo.length === 0) continue;
				stmt.run(
					provider,
					repo,
					typeof val.env === "string" ? val.env : "",
					typeof val.project === "string" ? val.project : "",
					typeof val.note === "string" ? val.note : "",
					typeof val.updatedAt === "string" ? val.updatedAt : nowUtc(),
				);
			}
		} catch {
			// Ignore malformed legacy environments.json; SQLite remains authoritative.
		}
	}

	detectLegacyHolds(): readonly LegacyHoldNotice[] {
		const notices: LegacyHoldNotice[] = [];
		const legacyRoot = join(this.stateDir, "hold.json");
		if (existsSync(legacyRoot)) {
			notices.push({
				path: legacyRoot,
				detail: this.describeLegacyHoldFile(legacyRoot),
			});
		}
		const legacyDir = join(this.stateDir, "holds");
		if (existsSync(legacyDir)) {
			for (const entry of readdirSync(legacyDir)) {
				if (!entry.endsWith(".json")) continue;
				const full = join(legacyDir, entry);
				notices.push({
					path: full,
					detail: this.describeLegacyHoldFile(full),
				});
			}
		}
		return notices;
	}

	private describeLegacyHoldFile(filePath: string): string {
		try {
			const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
			if (!isRecord(parsed)) return "corrupt legacy hold";
			const st = typeof parsed.status === "string" ? parsed.status : "unknown";
			const p = typeof parsed.provider === "string" ? parsed.provider : "?";
			const r = typeof parsed.repo === "string" ? parsed.repo : "?";
			const b = typeof parsed.branch === "string" ? parsed.branch : "?";
			return `${st} (${p} ${r}@${b})`;
		} catch {
			return "corrupt legacy hold";
		}
	}

	cleanupLegacyHolds(): number {
		let removed = 0;
		for (const notice of this.detectLegacyHolds()) {
			try {
				unlinkSync(notice.path);
				removed += 1;
			} catch {
				// Ignore race if already removed.
			}
		}
		const legacyLocks = join(this.stateDir, "locks");
		if (existsSync(legacyLocks)) {
			rmSync(legacyLocks, { recursive: true, force: true });
		}
		const legacyLock = join(this.stateDir, "launch.lock");
		if (existsSync(legacyLock)) {
			rmSync(legacyLock, { recursive: true, force: true });
		}
		return removed;
	}

	/**
	 * Auto-reap any 'running' rows whose OS PID has exited unexpectedly so
	 * crashes or SIGKILL never wedge a scope.
	 */
	reapDeadRuns(scope?: string): number {
		const query = scope
			? this.db.prepare(
				"SELECT run_id, pid FROM runs WHERE status = 'running' AND scope = ?1",
			)
			: this.db.prepare(
				"SELECT run_id, pid FROM runs WHERE status = 'running'",
			);
		const rows = (scope ? query.all(scope) : query.all()) as Array<{
			run_id: string;
			pid: number | null;
		}>;
		let reaped = 0;
		const now = nowUtc();
		const update = this.db.prepare(`
			UPDATE runs
			SET status = 'crashed',
				note = ?1,
				updated_at = ?2
			WHERE run_id = ?3 AND status = 'running'
		`);
		for (const row of rows) {
			if (row.pid === null || !isProcessAlive(row.pid)) {
				update.run(
					`launcher pid ${row.pid ?? "unknown"} is no longer alive (auto-reaped)`,
					now,
					row.run_id,
				);
				reaped += 1;
			}
		}
		return reaped;
	}

	/**
	 * Check whether launching (scope, baseSha) would duplicate a genuinely active
	 * run or an un-retrieved same-SHA session. Returns null when safe to launch,
	 * or a human-readable conflict explanation.
	 */
	checkScopeConflict(
		scope: string,
		baseSha: string,
		repoFree: boolean,
	): string | null {
		this.reapDeadRuns(scope);

		const live = this.db
			.prepare(
				"SELECT run_id, pid, log_path FROM runs WHERE scope = ?1 AND status = 'running' LIMIT 1",
			)
			.get(scope) as
			| { run_id: string; pid: number | null; log_path: string }
			| null;
		if (live) {
			return `live launch already in progress for scope ${scope} (run=${live.run_id} pid=${live.pid ?? "?"} log=${live.log_path}); pass --force to override`;
		}

		// For repo-bound runs, only block exact same (scope, base_sha) duplicate retries.
		// Advancing base_sha (a new commit) is always allowed without manual reconcile.
		if (!repoFree) {
			const sameSha = this.db
				.prepare(`
					SELECT run_id, status, session_id, retrieve_cmd, log_path
					FROM runs
					WHERE scope = ?1 AND base_sha = ?2 AND status IN ('detached', 'ambiguous')
					ORDER BY updated_at DESC
					LIMIT 1
				`)
				.get(scope, baseSha) as
				| {
					run_id: string;
					status: string;
					session_id: string;
					retrieve_cmd: string;
					log_path: string;
				}
				| null;
			if (sameSha) {
				const hint = sameSha.retrieve_cmd
					? `retrieve with '${sameSha.retrieve_cmd}', `
					: "";
				return `existing ${sameSha.status} run on exact same SHA ${baseSha.slice(0, 12)} for scope ${scope} (run=${sameSha.run_id}${sameSha.session_id ? ` session=${sameSha.session_id}` : ""}); ${hint}pass --force to launch anyway, push a new commit, or run 'reconcile --run ${sameSha.run_id} --status completed|cancelled|failed --note ...'`;
			}
			return null;
		}

		// For repo-free runs, only an incomplete/ambiguous run warns/blocks until reconciled or forced.
		const ambiguous = this.db
			.prepare(`
				SELECT run_id, session_id, retrieve_cmd
				FROM runs
				WHERE scope = ?1 AND status = 'ambiguous'
				ORDER BY updated_at DESC
				LIMIT 1
			`)
			.get(scope) as
			| { run_id: string; session_id: string; retrieve_cmd: string }
			| null;
		if (ambiguous) {
			return `unreconciled ambiguous run for scope ${scope} (run=${ambiguous.run_id}${ambiguous.session_id ? ` session=${ambiguous.session_id}` : ""}); pass --force to override or run 'reconcile --run ${ambiguous.run_id} --status completed|cancelled|failed --note ...'`;
		}
		return null;
	}

	/**
	 * Atomically claim a launch slot inside an IMMEDIATE SQLite transaction.
	 */
	claimRun(record: RunRecord, force: boolean, repoFree: boolean): void {
		const tx = this.db.transaction(() => {
			if (!force) {
				const conflict = this.checkScopeConflict(
					record.scope,
					record.base_sha,
					repoFree,
				);
				if (conflict) {
					throw new CliError(conflict);
				}
			} else {
				this.reapDeadRuns(record.scope);
			}
			this.db
				.prepare(`
					INSERT INTO runs (
						run_id, scope, provider, repo, branch, base_sha,
						model, effort, task_class, mode, status, pid, exit_code,
						session_id, view_url, retrieve_cmd, log_path, result_path,
						output_excerpt, note, started_at, updated_at
					) VALUES (
						?1, ?2, ?3, ?4, ?5, ?6,
						?7, ?8, ?9, ?10, ?11, ?12, ?13,
						?14, ?15, ?16, ?17, ?18,
						?19, ?20, ?21, ?22
					)
				`)
				.run(
					record.run_id,
					record.scope,
					record.provider,
					record.repo,
					record.branch,
					record.base_sha,
					record.model,
					record.effort,
					record.task_class,
					record.mode,
					record.status,
					record.pid,
					record.exit_code,
					record.session_id,
					record.view_url,
					record.retrieve_cmd,
					record.log_path,
					record.result_path,
					record.output_excerpt,
					record.note,
					record.started_at,
					record.updated_at,
				);
		});
		tx.immediate();
	}

	finishRun(record: RunRecord): void {
		this.db
			.prepare(`
				UPDATE runs
				SET status = ?1,
					pid = NULL,
					exit_code = ?2,
					session_id = ?3,
					view_url = ?4,
					retrieve_cmd = ?5,
					result_path = ?6,
					output_excerpt = ?7,
					note = ?8,
					updated_at = ?9
				WHERE run_id = ?10
			`)
			.run(
				record.status,
				record.exit_code,
				record.session_id,
				record.view_url,
				record.retrieve_cmd,
				record.result_path,
				record.output_excerpt,
				record.note,
				record.updated_at,
				record.run_id,
			);
		atomicWriteJson(record.result_path, record, 0o600);
	}

	getRun(runId: string): RunRecord | null {
		return this.db
			.prepare("SELECT * FROM runs WHERE run_id = ?1")
			.get(runId) as RunRecord | null;
	}

	getLatestRun(): RunRecord | null {
		return this.db
			.prepare("SELECT * FROM runs ORDER BY updated_at DESC, rowid DESC LIMIT 1")
			.get() as RunRecord | null;
	}

	listRecentRuns(limit = 20): readonly RunRecord[] {
		this.reapDeadRuns();
		return this.db
			.prepare(
				"SELECT * FROM runs ORDER BY updated_at DESC, rowid DESC LIMIT ?1",
			)
			.all(limit) as RunRecord[];
	}

	listActiveRuns(): readonly RunRecord[] {
		this.reapDeadRuns();
		return this.db
			.prepare(
				"SELECT * FROM runs WHERE status IN ('running', 'detached', 'ambiguous') ORDER BY updated_at DESC",
			)
			.all() as RunRecord[];
	}

	reconcileRuns(opts: {
		readonly status: ReconcileStatus;
		readonly note: string;
		readonly runId?: string;
		readonly scope?: string;
		readonly all?: boolean;
	}): number {
		this.reapDeadRuns();
		const now = nowUtc();
		if (opts.runId) {
			const res = this.db
				.prepare(
					"UPDATE runs SET status = ?1, pid = NULL, note = ?2, updated_at = ?3 WHERE run_id = ?4",
				)
				.run(opts.status, opts.note, now, opts.runId);
			const updated = this.getRun(opts.runId);
			if (updated && updated.result_path) {
				atomicWriteJson(updated.result_path, updated, 0o600);
			}
			return res.changes;
		}
		if (opts.scope) {
			const rows = this.db
				.prepare(
					"SELECT run_id FROM runs WHERE scope = ?1 AND status IN ('running', 'detached', 'ambiguous')",
				)
				.all(opts.scope) as Array<{ run_id: string }>;
			for (const row of rows) {
				this.reconcileRuns({
					status: opts.status,
					note: opts.note,
					runId: row.run_id,
				});
			}
			return rows.length;
		}
		if (opts.all) {
			const rows = this.db
				.prepare(
					"SELECT run_id FROM runs WHERE status IN ('running', 'detached', 'ambiguous')",
				)
				.all() as Array<{ run_id: string }>;
			for (const row of rows) {
				this.reconcileRuns({
					status: opts.status,
					note: opts.note,
					runId: row.run_id,
				});
			}
			return rows.length;
		}
		const active = this.listActiveRuns();
		if (active.length === 1 && active[0]) {
			return this.reconcileRuns({
				status: opts.status,
				note: opts.note,
				runId: active[0].run_id,
			});
		}
		if (active.length > 1) {
			throw new CliError(
				"multiple active runs exist; specify --run <id>, --scope <key>, --provider/--repo/--branch, or --all",
			);
		}
		return 0;
	}

	setEnvironment(
		provider: Provider,
		repo: string,
		envId: string,
		projectId: string,
		note: string,
	): EnvironmentRecord {
		const record: EnvironmentRecord = {
			provider,
			repo,
			env_id: envId,
			project_id: projectId,
			note,
			updated_at: nowUtc(),
		};
		this.db
			.prepare(`
				INSERT INTO environments (provider, repo, env_id, project_id, note, updated_at)
				VALUES (?1, ?2, ?3, ?4, ?5, ?6)
				ON CONFLICT(provider, repo) DO UPDATE SET
					env_id = excluded.env_id,
					project_id = excluded.project_id,
					note = excluded.note,
					updated_at = excluded.updated_at
			`)
			.run(
				record.provider,
				record.repo,
				record.env_id,
				record.project_id,
				record.note,
				record.updated_at,
			);
		return record;
	}

	getEnvironment(provider: Provider, repo: string): EnvironmentRecord | null {
		return this.db
			.prepare(
				"SELECT * FROM environments WHERE provider = ?1 AND repo = ?2",
			)
			.get(provider, repo) as EnvironmentRecord | null;
	}

	listEnvironments(): readonly EnvironmentRecord[] {
		return this.db
			.prepare("SELECT * FROM environments ORDER BY provider, repo")
			.all() as EnvironmentRecord[];
	}
}

// ---------------------------------------------------------------------------
// Provider execution & PTY capture
// ---------------------------------------------------------------------------

async function runWithTimeoutAndLog(
	argv: readonly string[],
	logPath: string,
	options: {
		readonly cwd?: string;
		readonly timeoutMs: number;
		readonly streamToStdout: boolean;
		readonly extraEnv?: Readonly<Record<string, string>>;
	},
): Promise<{ readonly exitCode: number; readonly timedOut: boolean }> {
	const proc = Bun.spawn([...argv], {
		cwd: options.cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: options.extraEnv ? { ...process.env, ...options.extraEnv } : process.env,
	});

	let timedOut = false;
	let killTimer: ReturnType<typeof setTimeout> | null = null;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill("SIGTERM");
		} catch {
			// Process already exited.
		}
		killTimer = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {
				// Process already exited.
			}
		}, 5000);
	}, options.timeoutMs);

	const chunks: Uint8Array[] = [];
	const pump = async (
		stream: ReadableStream<Uint8Array> | null,
		echo: boolean,
	): Promise<void> => {
		if (!stream) return;
		const reader = stream.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) {
					chunks.push(value);
					if (echo) {
						process.stdout.write(value);
					}
				}
			}
		} finally {
			reader.releaseLock();
		}
	};

	try {
		await Promise.all([
			pump(proc.stdout, options.streamToStdout),
			pump(proc.stderr, options.streamToStdout),
		]);
		const exitCode = await proc.exited;
		const combined = Buffer.concat(chunks);
		writeFileSync(logPath, combined, { mode: 0o600 });
		return { exitCode: timedOut ? 124 : exitCode, timedOut };
	} finally {
		clearTimeout(timer);
		if (killTimer) clearTimeout(killTimer);
	}
}

async function runInPty(
	argv: readonly string[],
	logPath: string,
	timeoutMs: number,
): Promise<{ readonly exitCode: number; readonly timedOut: boolean }> {
	writeFileSync(logPath, "", { mode: 0o600 });
	if (!commandExists("script")) {
		return runWithTimeoutAndLog(argv, logPath, {
			timeoutMs,
			streamToStdout: true,
		});
	}

	let scriptArgv: readonly string[];
	let extraEnv: Record<string, string> | undefined;

	if (process.platform === "linux") {
		// Pass argv via env JSON to a tiny Bun exec trampoline so arbitrary
		// prompts never touch shell interpolation inside `script -c`.
		const bunBin = process.execPath;
		const trampoline =
			`${bunBin} -e 'const a=JSON.parse(process.env._PC_ARGV||"[]");const r=Bun.spawnSync(a,{stdio:["inherit","inherit","inherit"]});process.exit(r.exitCode);'`;
		scriptArgv = ["script", "-q", "-e", "-c", trampoline, logPath];
		extraEnv = { _PC_ARGV: JSON.stringify(argv) };
	} else {
		// macOS `script -q <file> <cmd> [args...]` executes argv directly.
		scriptArgv = ["script", "-q", logPath, ...argv];
	}

	const proc = Bun.spawn([...scriptArgv], {
		stdin: "ignore",
		stdout: "inherit",
		stderr: "inherit",
		env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
	});

	let timedOut = false;
	let killTimer: ReturnType<typeof setTimeout> | null = null;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill("SIGTERM");
		} catch {
			// Process already exited.
		}
		killTimer = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {
				// Process already exited.
			}
		}, 5000);
	}, timeoutMs);

	try {
		const exitCode = await proc.exited;
		try {
			chmodSync(logPath, 0o600);
		} catch {
			// Ignore if log not created.
		}
		return { exitCode: timedOut ? 124 : exitCode, timedOut };
	} finally {
		clearTimeout(timer);
		if (killTimer) clearTimeout(killTimer);
	}
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

function info(message: string): void {
	console.log(`provider-cloud: ${message}`);
}

function emitResultEnvelope(record: RunRecord): void {
	console.log("PROVIDER_CLOUD_RESULT_JSON_BEGIN");
	console.log(JSON.stringify(record, null, 2));
	console.log("PROVIDER_CLOUD_RESULT_JSON_END");
}

function probeProviderSummary(provider: Provider): string {
	if (!commandExists(provider)) {
		return `  ${provider.padEnd(7)} installed=no  hosted=unavailable  mode=none`;
	}
	const help = runCommandSync([provider, "--help"]);
	const helpText = `${help.stdout}\n${help.stderr}`;

	switch (provider) {
		case "agy": {
			const hasFlags = helpText.includes("--remote-agent") &&
				helpText.includes("--project") &&
				helpText.includes("--prompt-interactive");
			if (!hasFlags) {
				return `  ${provider.padEnd(7)} installed=yes hosted=missing-flags mode=none`;
			}
			const usageHelp = runCommandSync(["agy", "usage", "--help"]);
			const usageNote = usageHelp.exitCode === 0 ? "usage=yes" : "usage=absent";
			return `  ${provider.padEnd(7)} installed=yes hosted=yes          mode=interactive   flags=--remote-agent,--project,--model,--effort,--prompt-interactive ${usageNote} (--print unsupported remotely)`;
		}
		case "codex": {
			const execHelp = runCommandSync(["codex", "exec", "--help"]);
			const execText = `${execHelp.stdout}\n${execHelp.stderr}`;
			const resumeHelp = runCommandSync(["codex", "resume", "--help"]);
			const resumeText = `${resumeHelp.stdout}\n${resumeHelp.stderr}`;
			const ok = execText.includes("--cloud") &&
				execText.includes("--json") &&
				execText.includes("--skip-git-repo-check") &&
				execText.includes("--ignore-user-config");
			if (!ok) {
				return `  ${provider.padEnd(7)} installed=yes hosted=missing-flags mode=none`;
			}
			const effortNote = execText.includes("--effort")
				? "effort=yes"
				: "effort=no";
			const resumeNote = resumeText.includes("--cloud")
				? "resume-cloud=yes"
				: "resume-cloud=no";
			return `  ${provider.padEnd(7)} installed=yes hosted=yes          mode=stream-json   flags=exec --cloud,--ignore-user-config,--skip-git-repo-check,--json ${effortNote} ${resumeNote}`;
		}
		case "claude": {
			const ok = helpText.includes("--cloud") &&
				helpText.includes("--model") &&
				helpText.includes("--effort");
			if (!ok) {
				return `  ${provider.padEnd(7)} installed=yes hosted=missing-flags mode=none`;
			}
			const ptyNote = commandExists("script") ? "pty-wrapper=script" : "pty-wrapper=none";
			return `  ${provider.padEnd(7)} installed=yes hosted=yes          mode=pty-detached  flags=--cloud,--model,--effort ${ptyNote} (clean checkout; omit --environment: self-hosted ccpool_...)`;
		}
		case "grok":
			return `  ${provider.padEnd(7)} installed=yes hosted=no           mode=none          reason=no non-interactive cloud launch flag yet (policy enforced in dry-run; run fails closed)`;
	}
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

function cmdDoctor(store: StateStore): void {
	console.log("provider-cloud doctor");
	console.log(`runtime: bun ${Bun.version}`);
	console.log(`state_dir: ${store.stateDir}`);
	console.log(`state_db: ${join(store.stateDir, "state.sqlite")} (SQLite WAL)`);
	console.log(
		`pty_wrapper: ${commandExists("script") ? "ok (script)" : "missing (optional; needed for non-TTY claude/agy)"}`,
	);
	if (commandExists("dot")) {
		const res = runCommandSync(["dot", "models", "status", "--json"]);
		console.log(
			`dot models: ${res.exitCode === 0 ? "ok" : "present but status --json failed"}`,
		);
	} else {
		console.log("dot models: missing");
	}
	console.log("providers:");
	for (const p of VALID_PROVIDERS) {
		console.log(probeProviderSummary(p));
	}
	const active = store.listActiveRuns();
	console.log(`active_runs: ${active.length}`);
	for (const r of active) {
		console.log(
			`  ${r.run_id} [${r.status}] ${r.provider} ${r.repo}@${r.branch} sha=${r.base_sha.slice(0, 12)}${r.pid ? ` pid=${r.pid}` : ""}${r.session_id ? ` session=${r.session_id}` : ""}`,
		);
	}
	const envs = store.listEnvironments();
	console.log(`environments: ${envs.length}`);
	const legacy = store.detectLegacyHolds();
	if (legacy.length > 0) {
		console.log(
			`legacy_holds: ${legacy.length} (non-blocking; clean up with 'reconcile --legacy --status completed --note ...')`,
		);
		for (const item of legacy) {
			console.log(`  ${basename(item.path)}: ${item.detail}`);
		}
	}
}

function cmdStatus(store: StateStore, args: readonly string[]): void {
	let asJson = false;
	for (const arg of args) {
		if (arg === "--json") asJson = true;
		else throw new CliError(`unknown status flag: ${arg}`);
	}
	const active = store.listActiveRuns();
	const recent = store.listRecentRuns(20);
	const environments = store.listEnvironments();
	const legacyHolds = store.detectLegacyHolds();

	if (asJson) {
		console.log(
			JSON.stringify(
				{
					state_dir: store.stateDir,
					active_runs: active,
					recent_runs: recent,
					environments,
					legacy_holds: legacyHolds,
				},
				null,
				2,
			),
		);
		return;
	}

	console.log(`provider-cloud status (state_dir: ${store.stateDir})`);
	console.log(`active runs (${active.length}):`);
	if (active.length === 0) {
		console.log("  none");
	} else {
		for (const r of active) {
			console.log(
				`  ${r.run_id} [${r.status}] ${r.provider} ${r.repo}@${r.branch} sha=${r.base_sha.slice(0, 12)} model=${r.model} effort=${r.effort}${r.session_id ? ` session=${r.session_id}` : ""}`,
			);
		}
	}
	console.log(`recent runs (${recent.length}):`);
	if (recent.length === 0) {
		console.log("  none");
	} else {
		for (const r of recent.slice(0, 10)) {
			console.log(
				`  ${r.run_id} [${r.status}] ${r.provider}/${r.model}(${r.effort}) ${r.repo}@${r.branch}${r.session_id ? ` session=${r.session_id}` : ""}`,
			);
		}
	}
	if (legacyHolds.length > 0) {
		console.log(
			`legacy bash holds (${legacyHolds.length}, non-blocking): run 'reconcile --legacy --status completed --note ...' to clean up`,
		);
	}
}

function cmdIngest(store: StateStore, args: readonly string[]): void {
	let runId: string | null = null;
	let latest = false;
	let asJson = false;

	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--run") {
			runId = args[++i] ?? null;
		} else if (arg === "--latest") {
			latest = true;
		} else if (arg === "--json") {
			asJson = true;
		} else {
			throw new CliError(`unknown ingest flag: ${arg}`);
		}
	}

	let record: RunRecord | null = null;
	if (runId) {
		record = store.getRun(runId);
		if (!record) {
			const jsonPath = join(store.runsDir, `${runId}.json`);
			if (existsSync(jsonPath)) {
				record = JSON.parse(readFileSync(jsonPath, "utf8")) as RunRecord;
			}
		}
	} else if (latest) {
		record = store.getLatestRun();
	} else {
		throw new CliError("ingest requires --run <id> or --latest");
	}

	if (!record) {
		throw new CliError(
			runId ? `run record not found: ${runId}` : "no run records found",
		);
	}

	if (asJson) {
		console.log(JSON.stringify(record, null, 2));
		return;
	}
	emitResultEnvelope(record);
}

function cmdEnv(store: StateStore, args: readonly string[]): void {
	const action = args[0];
	if (!action) {
		throw new CliError("env requires a subcommand: list | get | set");
	}
	const rest = args.slice(1);
	if (action === "list") {
		let asJson = false;
		for (const arg of rest) {
			if (arg === "--json") asJson = true;
			else throw new CliError(`unknown env list flag: ${arg}`);
		}
		const envs = store.listEnvironments();
		if (asJson) {
			console.log(JSON.stringify(envs, null, 2));
			return;
		}
		if (envs.length === 0) {
			console.log("no cloud environments registered");
			return;
		}
		for (const e of envs) {
			const target = [
				e.env_id ? `env=${e.env_id}` : "",
				e.project_id ? `project=${e.project_id}` : "",
			]
				.filter(Boolean)
				.join(" ");
			console.log(
				`${e.provider} ${e.repo} ${target}${e.note ? ` (${e.note})` : ""}`,
			);
		}
		return;
	}

	let providerStr = "";
	let repo = "";
	let envId = "";
	let projectId = "";
	let note = "";
	let asJson = false;

	for (let i = 0; i < rest.length; i += 1) {
		const arg = rest[i];
		if (arg === "--provider") providerStr = rest[++i] ?? "";
		else if (arg === "--repo") repo = rest[++i] ?? "";
		else if (arg === "--env") envId = rest[++i] ?? "";
		else if (arg === "--project") projectId = rest[++i] ?? "";
		else if (arg === "--note") note = rest[++i] ?? "";
		else if (arg === "--json") asJson = true;
		else throw new CliError(`unknown env ${action} flag: ${arg}`);
	}

	if (!isProvider(providerStr)) {
		throw new CliError(
			`env ${action} requires valid --provider (agy|codex|claude|grok)`,
		);
	}
	if (!repo) {
		throw new CliError(`env ${action} requires --repo <owner/name>`);
	}

	if (action === "get") {
		const found = store.getEnvironment(providerStr, repo);
		if (!found) {
			throw new CliError(
				`no environment registered for ${providerStr} ${repo}`,
			);
		}
		if (asJson) {
			console.log(JSON.stringify(found, null, 2));
		} else {
			console.log(
				`${found.provider} ${found.repo} env=${found.env_id} project=${found.project_id}${found.note ? ` note=${found.note}` : ""}`,
			);
		}
		return;
	}

	if (action === "set") {
		if (!envId && !projectId) {
			throw new CliError("env set requires --env <id> or --project <id>");
		}
		const saved = store.setEnvironment(providerStr, repo, envId, projectId, note);
		info(
			`saved environment binding: ${saved.provider} ${saved.repo} env=${saved.env_id || "-"} project=${saved.project_id || "-"}`,
		);
		return;
	}

	throw new CliError(`unknown env subcommand '${action}' (expected list|get|set)`);
}

function cmdReconcile(store: StateStore, args: readonly string[]): void {
	let statusStr = "";
	let note = "";
	let runId: string | undefined;
	let scope: string | undefined;
	let providerStr = "";
	let repo = "";
	let branch = "";
	let all = false;
	let legacy = false;

	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--status") statusStr = args[++i] ?? "";
		else if (arg === "--note") note = args[++i] ?? "";
		else if (arg === "--run") runId = args[++i];
		else if (arg === "--scope") scope = args[++i];
		else if (arg === "--provider") providerStr = args[++i] ?? "";
		else if (arg === "--repo") repo = args[++i] ?? "";
		else if (arg === "--branch") branch = args[++i] ?? "";
		else if (arg === "--all") all = true;
		else if (arg === "--legacy") legacy = true;
		else throw new CliError(`unknown reconcile flag: ${arg}`);
	}

	if (!isReconcileStatus(statusStr)) {
		throw new CliError(
			"reconcile --status must be one of: completed, cancelled, failed",
		);
	}
	if (!note) {
		throw new CliError("reconcile --note is required");
	}

	if (!scope && providerStr) {
		scope = computeScope(providerStr, repo || "repo-free", branch || "none");
	}

	let removedLegacy = 0;
	if (legacy || all) {
		removedLegacy = store.cleanupLegacyHolds();
	}
	if (legacy && !all && !runId && !scope) {
		info(`cleaned up ${removedLegacy} legacy hold file(s)`);
		return;
	}

	const count = store.reconcileRuns({
		status: statusStr,
		note,
		runId,
		scope,
		all,
	});
	info(
		`reconciled ${count} run(s) as '${statusStr}'${removedLegacy > 0 ? ` and removed ${removedLegacy} legacy hold file(s)` : ""}`,
	);
}

interface LaunchOptions {
	readonly subcmd: "dry-run" | "run";
	readonly provider: Provider;
	readonly repo: string;
	readonly repoFree: boolean;
	readonly branch: string;
	readonly baseSha: string;
	readonly model: string;
	readonly effort: Effort;
	readonly taskClass: TaskClass;
	readonly projectId: string;
	readonly envId: string;
	readonly prompt: string;
	readonly bindingConfirmed: boolean;
	readonly cleanCheckoutConfirmed: boolean;
	readonly hostedUsagePct: string | null;
	readonly hostedUsageUnknownTrial: boolean;
	readonly includedTierOnly: boolean;
	readonly paidOverage: boolean;
	readonly allowInteractive: boolean;
	readonly force: boolean;
	readonly dotModelsJson: string | null;
}

function parseLaunchOptions(
	subcmd: "dry-run" | "run",
	args: readonly string[],
): LaunchOptions {
	let providerStr = "";
	let repo = "";
	let repoFree = false;
	let branch = "";
	let baseSha = "";
	let model = "";
	let effortStr = "";
	let taskClassStr = "general";
	let projectId = "";
	let envId = "";
	let prompt = "";
	let promptFile = "";
	let bindingConfirmed = false;
	let cleanCheckoutConfirmed = false;
	let hostedUsagePct: string | null = null;
	let hostedUsageUnknownTrial = false;
	let includedTierOnly = false;
	let paidOverage = false;
	let allowInteractive = false;
	let force = false;
	let dotModelsJson: string | null = null;

	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		switch (arg) {
			case "--provider":
				providerStr = args[++i] ?? "";
				break;
			case "--repo":
				repo = args[++i] ?? "";
				break;
			case "--repo-free":
				repoFree = true;
				break;
			case "--branch":
				branch = args[++i] ?? "";
				break;
			case "--base-sha":
				baseSha = args[++i] ?? "";
				break;
			case "--model":
				model = args[++i] ?? "";
				break;
			case "--effort":
				effortStr = args[++i] ?? "";
				break;
			case "--task-class":
				taskClassStr = args[++i] ?? "";
				break;
			case "--project":
				projectId = args[++i] ?? "";
				break;
			case "--env":
				envId = args[++i] ?? "";
				break;
			case "--environment":
				throw new CliError(
					"--environment targets Claude self-hosted environments (ccpool_...) and is forbidden for hosted cloud launches",
				);
			case "--prompt":
				prompt = args[++i] ?? "";
				break;
			case "--prompt-file":
				promptFile = args[++i] ?? "";
				break;
			case "--binding-confirmed":
				bindingConfirmed = true;
				break;
			case "--clean-checkout-confirmed":
				cleanCheckoutConfirmed = true;
				break;
			case "--hosted-usage-pct":
				hostedUsagePct = args[++i] ?? "";
				break;
			case "--hosted-usage-unknown-trial":
				hostedUsageUnknownTrial = true;
				break;
			case "--included-tier-only":
				includedTierOnly = true;
				break;
			case "--paid-overage":
				paidOverage = true;
				break;
			case "--allow-interactive":
				allowInteractive = true;
				break;
			case "--force":
				force = true;
				break;
			case "--dot-models-json":
				dotModelsJson = args[++i] ?? "";
				break;
			default:
				throw new CliError(`unknown option: ${arg}`);
		}
	}

	if (!providerStr) throw new CliError("--provider is required");
	if (!isProvider(providerStr)) {
		throw new CliError(
			`unsupported provider '${providerStr}' (expected agy, codex, claude, or grok)`,
		);
	}
	if (!model) throw new CliError("--model is required");
	if (!isTaskClass(taskClassStr)) {
		throw new CliError(
			`invalid --task-class '${taskClassStr}' (allowed: general, performance, security, eval, setup)`,
		);
	}

	const effort: Effort = effortStr
		? (() => {
			if (!isEffort(effortStr)) {
				throw new CliError(
					`invalid --effort '${effortStr}' (allowed: low, medium, high, xhigh)`,
				);
			}
			return effortStr;
		})()
		: defaultEffortFor(providerStr, model, taskClassStr);

	if (promptFile && prompt) {
		throw new CliError("pass either --prompt or --prompt-file, not both");
	}
	if (promptFile) {
		if (!existsSync(promptFile)) {
			throw new CliError(`--prompt-file not found: ${promptFile}`);
		}
		prompt = readFileSync(promptFile, "utf8");
	}
	if (!prompt) {
		throw new CliError("non-empty --prompt or --prompt-file is required");
	}
	if (prompt.startsWith("-")) {
		throw new CliError(
			"prompt must not begin with '-' (prevents flag injection)",
		);
	}

	if (subcmd === "run" && dotModelsJson !== null) {
		throw new CliError(
			"--dot-models-json is only allowed for dry-run; run must query live dot models",
		);
	}

	return {
		subcmd,
		provider: providerStr,
		repo: repoFree ? "repo-free" : repo,
		repoFree,
		branch: repoFree ? "none" : branch,
		baseSha: repoFree ? "0".repeat(40) : baseSha,
		model,
		effort,
		taskClass: taskClassStr,
		projectId,
		envId,
		prompt,
		bindingConfirmed,
		cleanCheckoutConfirmed,
		hostedUsagePct,
		hostedUsageUnknownTrial,
		includedTierOnly,
		paidOverage,
		allowInteractive,
		force,
		dotModelsJson,
	};
}

function resolveProviderPlan(opts: LaunchOptions): {
	readonly dotProviderKey: string;
	readonly sessionMode: SessionMode;
	readonly displayCommand: readonly string[];
} {
	switch (opts.provider) {
		case "agy": {
			if (opts.repoFree) {
				throw new CliError("--repo-free is only supported for codex exec --cloud");
			}
			if (!opts.projectId) throw new CliError("agy requires --project <id>");
			if (!opts.allowInteractive) {
				throw new CliError(
					"agy --remote-agent does not support --print yet; pass --allow-interactive for --prompt-interactive",
				);
			}
			return {
				dotProviderKey: "antigravity",
				sessionMode: "interactive",
				displayCommand: [
					"agy",
					"--remote-agent",
					"--project",
					opts.projectId,
					"--model",
					opts.model,
					"--effort",
					opts.effort,
					"--prompt-interactive",
					"<redacted>",
				],
			};
		}
		case "codex": {
			if (!opts.repoFree && !opts.envId) {
				throw new CliError(
					"codex requires --env <id> (or pass --repo-free for repo-free tasks from an empty temp dir)",
				);
			}
			if (opts.allowInteractive) {
				return {
					dotProviderKey: "codex",
					sessionMode: "interactive",
					displayCommand: [
						"codex",
						"--cloud",
						...(opts.envId ? ["--env", opts.envId] : []),
						"-m",
						opts.model,
						"--effort",
						opts.effort,
						"<redacted>",
					],
				};
			}
			return {
				dotProviderKey: "codex",
				sessionMode: "stream-json",
				displayCommand: [
					"codex",
					"exec",
					"--cloud",
					"--ignore-user-config",
					...(opts.repoFree ? ["--skip-git-repo-check"] : ["--env", opts.envId]),
					"-m",
					opts.model,
					"--effort",
					opts.effort,
					"--json",
					"-o",
					"<last_msg>",
					"<redacted>",
				],
			};
		}
		case "claude": {
			if (opts.repoFree) {
				throw new CliError("--repo-free is only supported for codex exec --cloud");
			}
			if (!opts.allowInteractive) {
				throw new CliError(
					"claude --cloud requires PTY/detached mode; pass --allow-interactive (omit --environment: self-hosted ccpool_...)",
				);
			}
			if (!opts.cleanCheckoutConfirmed) {
				throw new CliError(
					"claude --cloud may silently upload the entire repo; pass --clean-checkout-confirmed for an approved clean published checkout",
				);
			}
			return {
				dotProviderKey: "claudeAgent",
				sessionMode: "pty-detached",
				displayCommand: [
					"claude",
					"--cloud",
					"--model",
					opts.model,
					"--effort",
					opts.effort,
					"<redacted>",
				],
			};
		}
		case "grok": {
			if (opts.subcmd === "run") {
				throw new CliError(
					"grok CLI has no non-interactive cloud launch flag yet; failing closed on run",
				);
			}
			return {
				dotProviderKey: "cursor",
				sessionMode: "interactive",
				displayCommand: [
					"grok",
					"--model",
					opts.model,
					"<unavailable-on-run>",
				],
			};
		}
	}
}

async function cmdLaunch(store: StateStore, opts: LaunchOptions): Promise<void> {
	// 1. Policy first so model/effort rejections are always crystal clear.
	validateModelPolicy(opts.provider, opts.model, opts.effort, opts.taskClass);

	// 2. Provider-specific requirements.
	const plan = resolveProviderPlan(opts);

	// 3. Repo binding + privacy checks.
	if (!opts.repoFree) {
		validateRepoBindingArgs(
			opts.repo,
			opts.branch,
			opts.baseSha,
			opts.bindingConfirmed,
		);
	}
	const outboundPrompt = opts.repoFree
		? opts.prompt
		: `Repository branch: ${opts.branch}. Required base SHA: ${opts.baseSha}. Before making changes, verify HEAD equals ${opts.baseSha} on branch ${opts.branch} and stop if it does not match.\n\n${opts.prompt}`;

	checkPromptPrivacy(opts.prompt);
	checkPromptPrivacy(outboundPrompt);

	const scope = computeScope(opts.provider, opts.repo, opts.branch);
	const promptBytes = Buffer.byteLength(outboundPrompt, "utf8");
	const promptHash = sha256Prefix(outboundPrompt, 12);

	if (opts.subcmd === "dry-run") {
		if (!opts.force) {
			const conflict = store.checkScopeConflict(
				scope,
				opts.baseSha,
				opts.repoFree,
			);
			if (conflict) throw new CliError(conflict);
		}
		checkHostedCapGate(
			opts.provider,
			opts.hostedUsagePct,
			opts.hostedUsageUnknownTrial,
			opts.includedTierOnly,
			opts.paidOverage,
		);
		checkDotModelsQuota(
			plan.dotProviderKey,
			opts.model,
			opts.dotModelsJson,
			true,
		);
		console.log("DRY-RUN provider-cloud");
		console.log(`provider: ${opts.provider}`);
		console.log(`dot_provider: ${plan.dotProviderKey}`);
		console.log(`scope: ${scope}`);
		console.log(`mode: ${plan.sessionMode}`);
		console.log(`repo: ${opts.repo}`);
		console.log(`repo_free: ${opts.repoFree ? 1 : 0}`);
		console.log(`branch: ${opts.branch}`);
		console.log(`base_sha: ${opts.baseSha}`);
		console.log(`model: ${opts.model}`);
		console.log(`effort: ${opts.effort}`);
		console.log(`task_class: ${opts.taskClass}`);
		console.log(`prompt_bytes: ${promptBytes}`);
		console.log(`prompt_sha256_12: ${promptHash}`);
		const suffix = opts.provider === "codex" && plan.sessionMode === "stream-json"
			? " </dev/null"
			: "";
		console.log(`command: ${plan.displayCommand.join(" ")}${suffix}`);
		return;
	}

	// Real `run`: verify provider binary, git checkout, hosted cap, live quota.
	if (!commandExists(opts.provider)) {
		throw new CliError(`required command not found: ${opts.provider}`);
	}
	if (!opts.repoFree) {
		verifyGitCheckout(opts.repo, opts.branch, opts.baseSha);
	}
	checkHostedCapGate(
		opts.provider,
		opts.hostedUsagePct,
		opts.hostedUsageUnknownTrial,
		opts.includedTierOnly,
		opts.paidOverage,
	);
	checkDotModelsQuota(plan.dotProviderKey, opts.model, null, false);

	const runId = `${compactTimestamp()}-${opts.provider}-${process.pid}`;
	const logPath = join(store.logDir, `${runId}.log`);
	const resultPath = join(store.runsDir, `${runId}.json`);
	const startedAt = nowUtc();

	const initialRecord: RunRecord = {
		run_id: runId,
		scope,
		provider: opts.provider,
		model: opts.model,
		effort: opts.effort,
		task_class: opts.taskClass,
		mode: plan.sessionMode,
		repo: opts.repo,
		branch: opts.branch,
		base_sha: opts.baseSha,
		status: "running",
		pid: process.pid,
		exit_code: null,
		session_id: "",
		view_url: "",
		retrieve_cmd: "",
		log_path: logPath,
		result_path: resultPath,
		output_excerpt: "",
		note: `starting ${plan.sessionMode} session`,
		started_at: startedAt,
		updated_at: startedAt,
	};

	store.claimRun(initialRecord, opts.force, opts.repoFree);
	writeFileSync(logPath, "", { mode: 0o600 });

	const timeoutMs = getRunTimeoutMs();
	info(
		`launch run_id=${runId} scope=${scope} provider=${opts.provider} mode=${plan.sessionMode} model=${opts.model} effort=${opts.effort} log=${logPath}`,
	);

	let exitCode = 1;
	let lastMsgFile: string | null = null;
	let tempEmptyDir: string | null = null;

	try {
		if (opts.provider === "codex" && plan.sessionMode === "stream-json") {
			lastMsgFile = join(store.logDir, `${runId}.last-message.txt`);
			const codexArgv = [
				"codex",
				"exec",
				"--cloud",
				"--ignore-user-config",
				...(opts.repoFree
					? ["--skip-git-repo-check"]
					: ["--env", opts.envId]),
				"-m",
				opts.model,
				"--effort",
				opts.effort,
				"--json",
				"-o",
				lastMsgFile,
				outboundPrompt,
			];
			if (opts.repoFree) {
				tempEmptyDir = mkdtempSync(join(tmpdir(), "provider-cloud-empty."));
			}
			const res = await runWithTimeoutAndLog(codexArgv, logPath, {
				cwd: tempEmptyDir ?? undefined,
				timeoutMs,
				streamToStdout: true,
			});
			exitCode = res.exitCode;
		} else if (opts.provider === "codex") {
			const codexArgv = [
				"codex",
				"--cloud",
				...(opts.envId ? ["--env", opts.envId] : []),
				"-m",
				opts.model,
				"--effort",
				opts.effort,
				outboundPrompt,
			];
			const res = await runInPty(codexArgv, logPath, timeoutMs);
			exitCode = res.exitCode;
		} else if (opts.provider === "claude") {
			const claudeArgv = [
				"claude",
				"--cloud",
				"--model",
				opts.model,
				"--effort",
				opts.effort,
				outboundPrompt,
			];
			const res = await runInPty(claudeArgv, logPath, timeoutMs);
			exitCode = res.exitCode;
		} else if (opts.provider === "agy") {
			const agyArgv = [
				"agy",
				"--remote-agent",
				"--project",
				opts.projectId,
				"--model",
				opts.model,
				"--effort",
				opts.effort,
				"--prompt-interactive",
				outboundPrompt,
			];
			const res = await runInPty(agyArgv, logPath, timeoutMs);
			exitCode = res.exitCode;
		}
	} finally {
		if (tempEmptyDir) {
			rmSync(tempEmptyDir, { recursive: true, force: true });
		}
	}

	const rawLog = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
	const cleanLog = stripAnsi(rawLog);

	if (opts.provider === "codex" && plan.sessionMode === "stream-json") {
		let threadId = "";
		let hasCompleted = false;
		const jsonExcerptParts: string[] = [];

		for (const line of rawLog.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed.startsWith("{")) continue;
			try {
				const obj: unknown = JSON.parse(trimmed);
				if (!isRecord(obj)) continue;
				if (obj.type === "thread.started" && !threadId) {
					if (typeof obj.thread_id === "string") threadId = obj.thread_id;
					else if (typeof obj.id === "string") threadId = obj.id;
				}
				if (obj.type === "turn.completed") {
					hasCompleted = true;
					if (typeof obj.message === "string") {
						jsonExcerptParts.push(obj.message);
					}
				}
				if (
					obj.type === "item.completed" &&
					isRecord(obj.item) &&
					typeof obj.item.text === "string"
				) {
					jsonExcerptParts.push(obj.item.text);
				}
			} catch {
				// Ignore non-JSON log lines.
			}
		}

		let excerpt = "";
		if (lastMsgFile && existsSync(lastMsgFile)) {
			excerpt = readFileSync(lastMsgFile, "utf8").slice(0, 4000).trim();
		}
		if (!excerpt && jsonExcerptParts.length > 0) {
			excerpt = jsonExcerptParts.join("\n").slice(-4000).trim();
		}
		const retrieveCmd = threadId ? `codex resume --cloud ${threadId}` : "";

		if (exitCode === 0 && threadId && hasCompleted) {
			const finalRecord: RunRecord = {
				...initialRecord,
				status: "completed",
				pid: null,
				exit_code: 0,
				session_id: threadId,
				retrieve_cmd: retrieveCmd,
				output_excerpt: excerpt,
				note: `codex exec --cloud completed (log: ${logPath})`,
				updated_at: nowUtc(),
			};
			store.finishRun(finalRecord);
			info(
				`status=completed run_id=${runId} provider=codex session_id=${threadId} repo=${opts.repo} log=${logPath} result=${resultPath}`,
			);
			emitResultEnvelope(finalRecord);
			return;
		}

		const finalRecord: RunRecord = {
			...initialRecord,
			status: "ambiguous",
			pid: null,
			exit_code: exitCode,
			session_id: threadId,
			retrieve_cmd: retrieveCmd,
			output_excerpt: excerpt,
			note: `codex exec --cloud incomplete (rc=${exitCode} session_id=${threadId || "none"} completed=${hasCompleted})`,
			updated_at: nowUtc(),
		};
		store.finishRun(finalRecord);
		emitResultEnvelope(finalRecord);
		throw new CliError(
			`codex exec --cloud did not produce thread.started ID + turn.completed (rc=${exitCode}); run marked ambiguous`,
		);
	}

	if (opts.provider === "claude") {
		const sessionMatch = cleanLog.match(/session_[A-Za-z0-9_-]+/);
		const urlMatch = cleanLog.match(
			/https:\/\/claude\.ai\/code\/session_[A-Za-z0-9_/?=&-]+/,
		);
		const sessionId = sessionMatch?.[0] ?? "";
		const viewUrl = urlMatch?.[0] ?? "";
		const retrieveCmd = sessionId ? `claude --teleport ${sessionId}` : "";
		const excerpt = cleanLog.slice(-4000).trim();

		if (exitCode === 0 && sessionId) {
			const finalRecord: RunRecord = {
				...initialRecord,
				status: "detached",
				pid: null,
				exit_code: 0,
				session_id: sessionId,
				view_url: viewUrl,
				retrieve_cmd: retrieveCmd,
				output_excerpt: excerpt,
				note: `claude --cloud detached (session=${sessionId})`,
				updated_at: nowUtc(),
			};
			store.finishRun(finalRecord);
			info(
				`status=detached run_id=${runId} provider=claude session_id=${sessionId} view_url=${viewUrl || "none"} retrieve_cmd='${retrieveCmd}' log=${logPath} result=${resultPath}`,
			);
			emitResultEnvelope(finalRecord);
			return;
		}

		const finalRecord: RunRecord = {
			...initialRecord,
			status: "ambiguous",
			pid: null,
			exit_code: exitCode,
			session_id: sessionId,
			view_url: viewUrl,
			retrieve_cmd: retrieveCmd,
			output_excerpt: excerpt,
			note: `claude --cloud failed or emitted no session ID (rc=${exitCode})`,
			updated_at: nowUtc(),
		};
		store.finishRun(finalRecord);
		emitResultEnvelope(finalRecord);
		throw new CliError(
			`claude --cloud failed or emitted no session ID (rc=${exitCode})`,
		);
	}

	// Interactive PTY modes (agy or codex --cloud interactive).
	const convMatch = cleanLog.match(
		/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
	);
	const sessionId = convMatch?.[0] ?? "";
	const retrieveCmd = opts.provider === "agy" && sessionId
		? `agy --remote-agent --conversation=${sessionId}`
		: "";
	const finalRecord: RunRecord = {
		...initialRecord,
		status: exitCode === 0 ? "detached" : "ambiguous",
		pid: null,
		exit_code: exitCode,
		session_id: sessionId,
		retrieve_cmd: retrieveCmd,
		output_excerpt: cleanLog.slice(-4000).trim(),
		note: `interactive session exited ${exitCode}`,
		updated_at: nowUtc(),
	};
	store.finishRun(finalRecord);
	info(
		`status=${finalRecord.status} run_id=${runId} provider=${opts.provider} repo=${opts.repo} log=${logPath} result=${resultPath}`,
	);
	emitResultEnvelope(finalRecord);
	if (exitCode !== 0) {
		throw new CliError(`${opts.provider} interactive session exited ${exitCode}`);
	}
}

function usage(): string {
	return `Usage:
  provider-cloud.ts doctor
  provider-cloud.ts status [--json]
  provider-cloud.ts ingest <--run <id> | --latest> [--json]
  provider-cloud.ts env <list | get --provider <p> --repo <r> | set --provider <p> --repo <r> [--env <id>] [--project <id>] [--note <text>]>
  provider-cloud.ts reconcile --status <completed|cancelled|failed> --note <text> [--run <id> | --scope <key> | --provider <p> --repo <r> --branch <b> | --all | --legacy]
  provider-cloud.ts <dry-run|run> [options]

Options:
  --provider <agy|codex|claude|grok>            Target provider (required)
  --repo <owner/name>                           Bound GitHub repository slug (required unless --repo-free codex)
  --repo-free                                   Codex-only: run from empty temp dir with --skip-git-repo-check
  --branch <name>                               Published git branch name (required unless --repo-free)
  --base-sha <40-hex>                           Full base commit SHA matching HEAD and origin (required unless --repo-free)
  --model <model>                               Allowed model ID per cloud policy (required)
  --effort <level>                              Reasoning effort within provider ceiling (matched to task)
  --task-class <general|performance|security|eval|setup>
                                                Task category for model/effort policy validation (default: general)
  --project <id>                                Remote project ID (required for agy)
  --env <id>                                    Saved cloud environment ID (required for repo-bound codex)
  --environment <id>                            FORBIDDEN (Claude self-hosted ccpool_...)
  --prompt <text>                               Prompt text, must not start with '-' (or use --prompt-file)
  --prompt-file <path>                          File containing prompt text
  --binding-confirmed                           Confirm authorized existing repo/provider binding
  --clean-checkout-confirmed                    Confirm clean published checkout (required for claude)
  --hosted-usage-pct <0-100>                    Known separate hosted compute usage percent
  --hosted-usage-unknown-trial                  Opt in to included-tier run when hosted cap is unknown
  --included-tier-only                          Confirm session uses included tier only (no overage)
  --paid-overage                                FORBIDDEN (always rejected)
  --allow-interactive                           Allow interactive/PTY cloud launch (agy/claude/codex)
  --force                                       Override same-SHA duplicate guard
  --dot-models-json <path>                      dry-run only: JSON snapshot instead of live dot models
  -h, --help                                    Show this help`;
}

export async function runCli(argv: readonly string[]): Promise<void> {
	const subcmd = argv[0];
	if (!subcmd || subcmd === "-h" || subcmd === "--help") {
		console.log(usage());
		if (!subcmd) throw new CliError("subcommand is required");
		return;
	}
	const rest = argv.slice(1);
	const store = new StateStore(getStateDir());
	try {
		switch (subcmd) {
			case "doctor":
				cmdDoctor(store);
				return;
			case "status":
				cmdStatus(store, rest);
				return;
			case "ingest":
				cmdIngest(store, rest);
				return;
			case "env":
				cmdEnv(store, rest);
				return;
			case "reconcile":
				cmdReconcile(store, rest);
				return;
			case "dry-run":
			case "run": {
				const opts = parseLaunchOptions(subcmd, rest);
				await cmdLaunch(store, opts);
				return;
			}
			default:
				throw new CliError(
					`unknown subcommand '${subcmd}' (expected doctor, status, ingest, env, dry-run, run, reconcile)`,
				);
		}
	} finally {
		store.close();
	}
}

if (import.meta.main) {
	try {
		await runCli(process.argv.slice(2));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`provider-cloud: error: ${message}`);
		process.exit(1);
	}
}

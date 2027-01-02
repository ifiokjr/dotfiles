/**
 * Cloud VM execution runtime, ephemeral git ref management, Claude workspace-trust
 * propagation, official Claude CLI control RPC polling, post-acceptance auto-archiving,
 * telemetry logging, and T3 Code ACP provider registration.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	appendFile,
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	type CloudEffort,
	type CloudProvider,
	type CloudTaskClass,
	dotProviderKeyFor,
	validateCloudModelAndEffort,
	validateCloudPromptPrivacy,
} from "./cloud_policy.ts";

export interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface StreamHandlers {
	onStdoutLine?: (line: string) => void;
	onStderrLine?: (line: string) => void;
}

export interface CommandRunner {
	exec(
		cmd: string[],
		opts?: {
			cwd?: string;
			env?: Record<string, string | undefined>;
			stdin?: string;
			timeoutMs?: number;
		},
	): Promise<ExecResult>;
	spawnStream(
		cmd: string[],
		opts?: {
			cwd?: string;
			env?: Record<string, string | undefined>;
			signal?: AbortSignal;
			timeoutMs?: number;
		},
		handlers?: StreamHandlers,
	): Promise<{ code: number; stdout: string; stderr: string }>;
}

export interface CloudRunRecord {
	run_id: string;
	scope: string;
	provider: CloudProvider;
	model: string;
	effort: CloudEffort;
	task_class: CloudTaskClass;
	mode: string;
	repo: string;
	branch: string;
	base_sha: string;
	ephemeral_branch?: string;
	cwd?: string;
	status: "completed" | "detached" | "ambiguous" | "failed";
	exit_code: number;
	session_id: string;
	view_url: string;
	retrieve_cmd: string;
	log_path: string;
	result_path: string;
	output_excerpt: string;
	updated_at: string;
	accepted?: boolean;
	archived?: boolean;
	archived_at?: string;
	provider_archive_status?:
		| "archived"
		| "unsupported_by_cli"
		| "not_applicable"
		| "failed";
	provider_archive_detail?: string;
	ephemeral_branch_deleted?: boolean;
}

export interface CloudEnvBinding {
	provider: CloudProvider;
	repo: string;
	envId: string;
	projectId: string;
	note: string;
	updatedAt: string;
}

export interface CloudTelemetryEvent {
	ts: string;
	event:
		| "launched"
		| "completed"
		| "detached"
		| "failed"
		| "accepted"
		| "archived"
		| "branch_deleted";
	run_id: string;
	provider: CloudProvider;
	model: string;
	effort: string;
	task_class: string;
	repo: string;
	status?: string;
	provider_archive_status?: string;
	duration_ms?: number;
}

export interface CloudProgressCallbacks {
	onStatus?: (message: string) => void;
	onThought?: (text: string) => void;
	onText?: (text: string) => void;
	onToolCall?: (call: {
		id: string;
		title: string;
		kind: "read" | "edit" | "execute" | "search" | "other";
		status: "in_progress" | "completed" | "failed";
		output?: string;
	}) => void;
}

export interface GitRefPreparation {
	repoFree: boolean;
	repo: string;
	branch: string;
	baseSha: string;
	ephemeralBranch?: string;
}

export interface ArchiveRunResult {
	runId: string;
	provider: CloudProvider;
	sessionId: string;
	archivedLocally: boolean;
	providerArchiveStatus: NonNullable<CloudRunRecord["provider_archive_status"]>;
	providerArchiveDetail: string;
	ephemeralBranchDeleted: boolean;
	viewUrl: string;
}

export interface T3CloudProviderSpec {
	id: string;
	provider: CloudProvider;
	displayName: string;
	accentColor: string;
}

export const T3_CLOUD_PROVIDER_SPECS: readonly T3CloudProviderSpec[] = [
	{
		id: "cloud-codex",
		provider: "codex",
		displayName: "Codex Cloud",
		accentColor: "#10a37f",
	},
	{
		id: "cloud-claude",
		provider: "claude",
		displayName: "Claude Cloud",
		accentColor: "#d97757",
	},
	{
		id: "cloud-agy",
		provider: "agy",
		displayName: "Antigravity Cloud",
		accentColor: "#4285f4",
	},
	{
		id: "cloud-grok",
		provider: "grok",
		displayName: "Grok Build Cloud",
		accentColor: "#9ca3af",
	},
];

export function resolveCloudStateDir(
	env: Record<string, string | undefined> = process.env,
): string {
	if (env.PROVIDER_CLOUD_STATE_DIR?.trim()) {
		return env.PROVIDER_CLOUD_STATE_DIR.trim();
	}
	const xdgState = env.XDG_STATE_HOME?.trim() ||
		join(env.HOME || homedir(), ".local", "state");
	return join(xdgState, "provider-cloud");
}

export function nowUtcIso(now = new Date()): string {
	return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function scopeKey(
	provider: string,
	repo: string,
	branch: string,
): string {
	const raw = `${provider}__${repo}__${branch}`;
	const clean = raw
		.replaceAll(/[/: ]/g, "_")
		.replaceAll(/[^A-Za-z0-9_.-]/g, "")
		.slice(0, 64);
	const hash = createHash("sha256").update(raw).digest("hex").slice(0, 8);
	return `${clean}-${hash}`;
}

export function makeRunId(
	provider: CloudProvider,
	scope: string,
	now = new Date(),
): string {
	const stamp = now
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d{3}Z$/, "Z");
	const suffix = scope.split("-").pop() ?? "00000000";
	const rand = createHash("sha256")
		.update(`${stamp}-${Math.random()}`)
		.digest("hex")
		.slice(0, 4);
	return `${stamp}-${provider}-${suffix}-${rand}`;
}

export function stripAnsi(text: string): string {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code === 27) {
			const next = text[i + 1];
			if (next === "[") {
				i += 2;
				while (
					i < text.length &&
					!(text.charCodeAt(i) >= 64 && text.charCodeAt(i) <= 126)
				) {
					i++;
				}
				i++;
				continue;
			}
			if (next === "]") {
				i += 2;
				while (i < text.length && text.charCodeAt(i) !== 7) i++;
				i++;
				continue;
			}
		}
		if (code !== 13) out += text[i];
		i++;
	}
	return out;
}

export function parseGithubSlug(url: string): string | null {
	const trimmed = url.trim();
	let slug = "";
	if (trimmed.startsWith("git@github.com:")) {
		slug = trimmed.slice("git@github.com:".length);
	} else if (trimmed.startsWith("https://github.com/")) {
		slug = trimmed.slice("https://github.com/".length);
	} else if (trimmed.startsWith("ssh://git@github.com/")) {
		slug = trimmed.slice("ssh://git@github.com/".length);
	} else {
		return null;
	}
	slug = slug.replace(/\.git$/, "");
	return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug) ? slug : null;
}

function cleanEnv(
	overrides?: Record<string, string | undefined>,
): Record<string, string> {
	const merged: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined) merged[k] = v;
	}
	if (overrides) {
		for (const [k, v] of Object.entries(overrides)) {
			if (v === undefined) delete merged[k];
			else merged[k] = v;
		}
	}
	return merged;
}

async function readStreamLines(
	stream: ReadableStream<Uint8Array>,
	cb?: (line: string) => void,
): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let full = "";
	let buf = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		const chunk = decoder.decode(value, { stream: true });
		full += chunk;
		buf += chunk;
		const lines = buf.split("\n");
		buf = lines.pop() ?? "";
		for (const line of lines) cb?.(line);
	}
	const tail = decoder.decode();
	if (tail) {
		full += tail;
		buf += tail;
	}
	if (buf.length > 0) cb?.(buf);
	return full;
}

/** Default production runner backed by Bun.spawn. */
export function createBunCommandRunner(): CommandRunner {
	return {
		async exec(cmd, opts = {}) {
			const proc = Bun.spawn(cmd, {
				cwd: opts.cwd,
				env: cleanEnv(opts.env),
				stdin: opts.stdin !== undefined ? new Response(opts.stdin) : "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			let timer: ReturnType<typeof setTimeout> | undefined;
			if (opts.timeoutMs && opts.timeoutMs > 0) {
				timer = setTimeout(() => {
					try {
						proc.kill();
					} catch {
						// Process already exited.
					}
				}, opts.timeoutMs);
			}
			try {
				const [stdout, stderr, code] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				return { code, stdout, stderr };
			} finally {
				if (timer) clearTimeout(timer);
			}
		},

		async spawnStream(cmd, opts = {}, handlers = {}) {
			const proc = Bun.spawn(cmd, {
				cwd: opts.cwd,
				env: cleanEnv(opts.env),
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});

			const onAbort = () => {
				try {
					proc.kill();
				} catch {
					// Already exited.
				}
			};
			opts.signal?.addEventListener("abort", onAbort, { once: true });

			let timer: ReturnType<typeof setTimeout> | undefined;
			if (opts.timeoutMs && opts.timeoutMs > 0) {
				timer = setTimeout(onAbort, opts.timeoutMs);
			}

			try {
				const [stdout, stderr, code] = await Promise.all([
					readStreamLines(proc.stdout, handlers.onStdoutLine),
					readStreamLines(proc.stderr, handlers.onStderrLine),
					proc.exited,
				]);
				return { code, stdout, stderr };
			} finally {
				if (timer) clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
			}
		},
	};
}

export async function appendTelemetryEvent(
	stateDir: string,
	event: CloudTelemetryEvent,
): Promise<void> {
	await mkdir(stateDir, { recursive: true, mode: 0o700 });
	const file = join(stateDir, "telemetry.jsonl");
	await appendFile(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
}

function openStateDb(
	stateDir: string,
	createIfMissing: boolean,
): Database | null {
	const dbPath = join(stateDir, "state.sqlite");
	if (!createIfMissing && !existsSync(dbPath)) return null;
	const db = new Database(dbPath, { create: true });
	db.run("PRAGMA journal_mode = WAL;");
	db.run("PRAGMA busy_timeout = 5000;");
	db.run(`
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
	db.run(`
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
	return db;
}

export async function readEnvRegistry(
	stateDir: string,
): Promise<Record<string, CloudEnvBinding>> {
	const merged: Record<string, CloudEnvBinding> = {};
	const file = join(stateDir, "environments.json");
	try {
		const raw = await readFile(file, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			Object.assign(merged, parsed as Record<string, CloudEnvBinding>);
		}
	} catch {
		// Missing or unreadable JSON registry starts empty.
	}

	// Merge bindings from provider-cloud.ts SQLite WAL store when present.
	const db = openStateDb(stateDir, false);
	if (db) {
		try {
			const rows = db
				.prepare(
					"SELECT provider, repo, env_id, project_id, note, updated_at FROM environments",
				)
				.all() as Array<{
					provider: CloudProvider;
					repo: string;
					env_id: string;
					project_id: string;
					note: string;
					updated_at: string;
				}>;
			for (const row of rows) {
				const key = `${row.provider}:${row.repo}`;
				const existing = merged[key];
				if (!existing || row.updated_at >= existing.updatedAt) {
					merged[key] = {
						provider: row.provider,
						repo: row.repo,
						envId: row.env_id,
						projectId: row.project_id,
						note: row.note,
						updatedAt: row.updated_at,
					};
				}
			}
		} catch {
			// Ignore schema drift if another tool owns a non-matching DB.
		} finally {
			db.close();
		}
	}
	return merged;
}

export async function setEnvBinding(
	stateDir: string,
	binding: Omit<CloudEnvBinding, "updatedAt">,
): Promise<CloudEnvBinding> {
	await mkdir(stateDir, { recursive: true, mode: 0o700 });
	const registry = await readEnvRegistry(stateDir);
	const full: CloudEnvBinding = { ...binding, updatedAt: nowUtcIso() };
	registry[`${binding.provider}:${binding.repo}`] = full;
	const file = join(stateDir, "environments.json");
	const tmp = `${file}.tmp.${process.pid}`;
	await writeFile(tmp, `${JSON.stringify(registry, null, 2)}\n`, {
		mode: 0o600,
	});
	await rename(tmp, file);

	const db = openStateDb(stateDir, true);
	if (db) {
		try {
			db.prepare(`
				INSERT INTO environments (provider, repo, env_id, project_id, note, updated_at)
				VALUES (?1, ?2, ?3, ?4, ?5, ?6)
				ON CONFLICT(provider, repo) DO UPDATE SET
					env_id = excluded.env_id,
					project_id = excluded.project_id,
					note = excluded.note,
					updated_at = excluded.updated_at
			`).run(
				full.provider,
				full.repo,
				full.envId,
				full.projectId,
				full.note,
				full.updatedAt,
			);
		} finally {
			db.close();
		}
	}
	return full;
}

export async function saveRunRecord(
	stateDir: string,
	record: CloudRunRecord,
): Promise<string> {
	const runsDir = join(stateDir, "runs");
	await mkdir(runsDir, { recursive: true, mode: 0o700 });
	const file = join(runsDir, `${record.run_id}.json`);
	const tmp = `${file}.tmp.${process.pid}`;
	await writeFile(
		tmp,
		`${JSON.stringify({ ...record, result_path: file }, null, 2)}\n`,
		{ mode: 0o600 },
	);
	await rename(tmp, file);
	return file;
}

export async function loadRunRecord(
	stateDir: string,
	runId: string,
): Promise<CloudRunRecord | null> {
	try {
		const raw = await readFile(join(stateDir, "runs", `${runId}.json`), "utf8");
		return JSON.parse(raw) as CloudRunRecord;
	} catch {
		// Fall back to provider-cloud.ts SQLite store if present.
		const db = openStateDb(stateDir, false);
		if (!db) return null;
		try {
			const row = db
				.prepare("SELECT * FROM runs WHERE run_id = ?1")
				.get(runId) as CloudRunRecord | null;
			return row ?? null;
		} catch {
			return null;
		} finally {
			db.close();
		}
	}
}

export async function listRunRecords(
	stateDir: string,
	opts: { includeArchived?: boolean; limit?: number } = {},
): Promise<CloudRunRecord[]> {
	const runsDir = join(stateDir, "runs");
	let entries: string[];
	try {
		entries = (await readdir(runsDir)).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	const records: CloudRunRecord[] = [];
	for (const name of entries) {
		try {
			const raw = await readFile(join(runsDir, name), "utf8");
			const parsed = JSON.parse(raw) as CloudRunRecord;
			if (!opts.includeArchived && parsed.archived) continue;
			records.push(parsed);
		} catch {
			// Skip corrupt entries cleanly.
		}
	}
	records.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
	return opts.limit ? records.slice(0, opts.limit) : records;
}

/**
 * Sync a run record into the shared SQLite WAL database used by `provider-cloud.ts`
 * (zero legacy `holds/*.json` files).
 */
export async function syncSqliteRunRecord(
	stateDir: string,
	record: CloudRunRecord,
	note: string,
): Promise<void> {
	await mkdir(stateDir, { recursive: true, mode: 0o700 });
	const db = openStateDb(stateDir, true);
	if (!db) return;
	try {
		db.prepare(`
			INSERT INTO runs (
				run_id, scope, provider, repo, branch, base_sha,
				model, effort, task_class, mode, status, pid, exit_code,
				session_id, view_url, retrieve_cmd, log_path, result_path,
				output_excerpt, note, started_at, updated_at
			) VALUES (
				?1, ?2, ?3, ?4, ?5, ?6,
				?7, ?8, ?9, ?10, ?11, NULL, ?12,
				?13, ?14, ?15, ?16, ?17,
				?18, ?19, ?20, ?21
			)
			ON CONFLICT(run_id) DO UPDATE SET
				status = excluded.status,
				pid = NULL,
				exit_code = excluded.exit_code,
				session_id = excluded.session_id,
				view_url = excluded.view_url,
				retrieve_cmd = excluded.retrieve_cmd,
				result_path = excluded.result_path,
				output_excerpt = excluded.output_excerpt,
				note = excluded.note,
				updated_at = excluded.updated_at
		`).run(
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
			record.exit_code,
			record.session_id,
			record.view_url,
			record.retrieve_cmd,
			record.log_path,
			record.result_path,
			record.output_excerpt,
			note,
			record.updated_at,
			record.updated_at,
		);
	} finally {
		db.close();
	}
}

/**
 * Inspect `cwd` and prepare a published GitHub ref for cloud execution.
 *
 * - If `cwd` is not a git repo (e.g. a T3 Scratch folder) and `allowRepoFree` is true,
 *   returns `{ repoFree: true }` so Codex Cloud runs from an empty temp directory.
 * - Refuses dirty working trees so unpublished edits never silently diverge.
 * - If HEAD is detached (standard T3 worktree) or local commits are unpushed,
 *   pushes an ephemeral `t3-cloud/<short-id>` ref to `origin` and marks it for cleanup.
 */
export async function prepareCloudGitRef(
	cwd: string,
	runId: string,
	runner: CommandRunner,
	opts: { allowRepoFree?: boolean; autoPushEphemeral?: boolean } = {},
): Promise<GitRefPreparation> {
	const inside = await runner.exec(
		["git", "-C", cwd, "rev-parse", "--is-inside-work-tree"],
		{ timeoutMs: 10_000 },
	);
	if (inside.code !== 0 || inside.stdout.trim() !== "true") {
		if (opts.allowRepoFree) {
			return {
				repoFree: true,
				repo: "repo-free",
				branch: "none",
				baseSha: "0".repeat(40),
			};
		}
		throw new Error(
			`Workspace '${cwd}' is not a git repository (repo-free execution is only supported by Codex Cloud)`,
		);
	}

	const dirty = await runner.exec(["git", "-C", cwd, "status", "--porcelain"], {
		timeoutMs: 10_000,
	});
	if (dirty.code !== 0) {
		throw new Error(`git status failed: ${dirty.stderr.trim()}`);
	}
	if (dirty.stdout.trim().length > 0) {
		throw new Error(
			"Working tree has uncommitted changes; commit or stash before launching a cloud VM.",
		);
	}

	const remote = await runner.exec(
		["git", "-C", cwd, "remote", "get-url", "origin"],
		{ timeoutMs: 10_000 },
	);
	const slug = parseGithubSlug(remote.stdout);
	if (!slug) {
		if (opts.allowRepoFree) {
			return {
				repoFree: true,
				repo: "repo-free",
				branch: "none",
				baseSha: "0".repeat(40),
			};
		}
		throw new Error(
			`Origin remote '${remote.stdout.trim()}' is not a recognized GitHub repository slug.`,
		);
	}

	const headRes = await runner.exec(["git", "-C", cwd, "rev-parse", "HEAD"], {
		timeoutMs: 10_000,
	});
	const baseSha = headRes.stdout.trim().toLowerCase();
	if (!/^[0-9a-f]{40}$/.test(baseSha)) {
		throw new Error(`Invalid git HEAD SHA: '${baseSha}'`);
	}

	const symRes = await runner.exec(
		["git", "-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"],
		{ timeoutMs: 10_000 },
	);
	const currentBranch = symRes.code === 0 ? symRes.stdout.trim() : "";

	if (currentBranch) {
		const lsRes = await runner.exec(
			[
				"git",
				"-C",
				cwd,
				"ls-remote",
				"--heads",
				"origin",
				`refs/heads/${currentBranch}`,
			],
			{ timeoutMs: 30_000 },
		);
		const remoteSha = (lsRes.stdout.split(/\s+/)[0] ?? "").toLowerCase();
		if (lsRes.code === 0 && remoteSha === baseSha) {
			return { repoFree: false, repo: slug, branch: currentBranch, baseSha };
		}
	}

	if (opts.autoPushEphemeral === false) {
		throw new Error(
			`HEAD (${
				baseSha.slice(0, 12)
			}) is detached or not published on origin; push the branch or enable ephemeral handoff branches.`,
		);
	}

	const shortId = runId.replaceAll(/[^A-Za-z0-9_-]/g, "").slice(0, 28);
	const ephemeralBranch = `t3-cloud/${shortId}`;
	const pushRes = await runner.exec(
		[
			"git",
			"-C",
			cwd,
			"push",
			"-q",
			"--no-verify",
			"origin",
			`HEAD:refs/heads/${ephemeralBranch}`,
		],
		{ timeoutMs: 30_000 },
	);
	if (pushRes.code !== 0) {
		throw new Error(
			`Failed to publish ephemeral cloud branch '${ephemeralBranch}': ${pushRes.stderr.trim()}`,
		);
	}

	return {
		repoFree: false,
		repo: slug,
		branch: ephemeralBranch,
		baseSha,
		ephemeralBranch,
	};
}

export async function cleanupEphemeralBranch(
	cwd: string,
	branch: string,
	runner: CommandRunner,
): Promise<boolean> {
	if (!branch.startsWith("t3-cloud/")) return false;
	const res = await runner.exec(
		[
			"git",
			"-C",
			cwd,
			"push",
			"-q",
			"--no-verify",
			"origin",
			"--delete",
			branch,
		],
		{ timeoutMs: 20_000 },
	);
	return res.code === 0;
}

/**
 * Propagate existing Claude Code workspace trust from a repository's main checkout
 * to its T3 worktree so `claude --cloud` never hangs on "Yes, I trust this repository".
 *
 * Security guardrail: NEVER auto-trusts an untrusted repository; only copies trust
 * when the parent repository's main checkout already has `hasTrustDialogAccepted: true`.
 */
export async function ensureClaudeWorkspaceTrust(
	cwd: string,
	runner: CommandRunner,
	env: Record<string, string | undefined> = process.env,
): Promise<{ trusted: boolean; propagated: boolean; reason: string }> {
	const topRes = await runner.exec(
		["git", "-C", cwd, "rev-parse", "--show-toplevel"],
		{ timeoutMs: 10_000 },
	);
	const commonRes = await runner.exec(
		[
			"git",
			"-C",
			cwd,
			"rev-parse",
			"--path-format=absolute",
			"--git-common-dir",
		],
		{ timeoutMs: 10_000 },
	);

	const rawTop = resolve(topRes.stdout.trim() || cwd);
	const toplevel = await realpath(rawTop).catch(() => rawTop);
	const commonDir = commonRes.stdout.trim();
	const rawMain = commonDir.endsWith("/.git")
		? resolve(dirname(commonDir))
		: rawTop;
	const mainCheckout = await realpath(rawMain).catch(() => rawMain);

	const claudeConfigPath = join(
		env.CLAUDE_CONFIG_DIR || env.HOME || homedir(),
		".claude.json",
	);
	const realConfigPath = await realpath(claudeConfigPath).catch(
		() => claudeConfigPath,
	);

	let parsed: Record<string, unknown>;
	try {
		const raw = await readFile(realConfigPath, "utf8");
		const json = JSON.parse(raw) as unknown;
		if (!json || typeof json !== "object" || Array.isArray(json)) {
			return {
				trusted: false,
				propagated: false,
				reason: "invalid ~/.claude.json structure",
			};
		}
		parsed = json as Record<string, unknown>;
	} catch {
		return {
			trusted: false,
			propagated: false,
			reason: "~/.claude.json not present",
		};
	}

	const projects = (parsed.projects &&
			typeof parsed.projects === "object" &&
			!Array.isArray(parsed.projects)
		? parsed.projects
		: {}) as Record<string, Record<string, unknown>>;

	const topEntry = projects[toplevel] ?? projects[rawTop];
	if (topEntry?.hasTrustDialogAccepted === true) {
		return {
			trusted: true,
			propagated: false,
			reason: "worktree already trusted",
		};
	}

	const mainEntry = projects[mainCheckout] ?? projects[rawMain];
	if (mainEntry?.hasTrustDialogAccepted !== true) {
		return {
			trusted: false,
			propagated: false,
			reason:
				`main checkout ${mainCheckout} is not trusted in ~/.claude.json; run 'claude' once there to trust`,
		};
	}

	projects[toplevel] = {
		...topEntry,
		hasTrustDialogAccepted: true,
	};
	if (rawTop !== toplevel) {
		projects[rawTop] = {
			...projects[rawTop],
			hasTrustDialogAccepted: true,
		};
	}
	parsed.projects = projects;

	const tmp = `${realConfigPath}.tmp.${process.pid}`;
	await writeFile(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
	await rename(tmp, realConfigPath);
	return {
		trusted: true,
		propagated: true,
		reason: `propagated trust from ${mainCheckout} to ${toplevel}`,
	};
}

/** Format an outbound repo-bound prompt with branch & exact base SHA guardrails. */
export function buildOutboundPrompt(
	prompt: string,
	gitRef: GitRefPreparation,
): string {
	if (gitRef.repoFree) return prompt;
	return `Repository branch: ${gitRef.branch}. Required base SHA: ${gitRef.baseSha}. Before making changes, verify HEAD equals ${gitRef.baseSha} on branch ${gitRef.branch} and stop if it does not match.\n\n${prompt}`;
}

export interface CodexRunOptions {
	cwd: string;
	stateDir: string;
	model: string;
	effort: CloudEffort;
	taskClass: CloudTaskClass;
	prompt: string;
	envId?: string;
	resumeSessionId?: string;
	autoPushEphemeral?: boolean;
	runner: CommandRunner;
	callbacks?: CloudProgressCallbacks;
	signal?: AbortSignal;
	codexBin?: string;
}

/** Run or resume a Codex Cloud session with live JSONL event streaming. */
export async function executeCodexCloud(
	opts: CodexRunOptions,
): Promise<CloudRunRecord> {
	const startedAt = Date.now();
	const policy = validateCloudModelAndEffort(
		"codex",
		opts.model,
		opts.effort,
		opts.taskClass,
	);
	if (!policy.ok) throw new Error(policy.reason);

	const privacy = validateCloudPromptPrivacy(opts.prompt);
	if (!privacy.ok) throw new Error(privacy.reason);

	const gitRef = await prepareCloudGitRef(
		opts.cwd,
		`pre-${Date.now()}`,
		opts.runner,
		{
			allowRepoFree: !opts.envId,
			autoPushEphemeral: opts.autoPushEphemeral ?? true,
		},
	);

	// Resolve saved env binding automatically when repo-bound and --env wasn't passed.
	let envId = opts.envId?.trim() || "";
	if (!gitRef.repoFree && !envId) {
		const registry = await readEnvRegistry(opts.stateDir);
		envId = registry[`codex:${gitRef.repo}`]?.envId ?? "";
	}
	// If repo-bound has no registered Codex env ID, fall back cleanly only if repo-free requested.
	const effectiveRepoFree = gitRef.repoFree;
	if (!effectiveRepoFree && !envId) {
		throw new Error(
			`No Codex Cloud environment ID configured for ${gitRef.repo}. Save one via 'dot cloud env set --provider codex --repo ${gitRef.repo} --env <id>' or pass /env <id>.`,
		);
	}

	const outbound = buildOutboundPrompt(opts.prompt, gitRef);
	const outPrivacy = validateCloudPromptPrivacy(outbound);
	if (!outPrivacy.ok) throw new Error(outPrivacy.reason);

	const scope = scopeKey("codex", gitRef.repo, gitRef.branch);
	const runId = makeRunId("codex", scope);
	const logDir = join(opts.stateDir, "logs");
	await mkdir(logDir, { recursive: true, mode: 0o700 });
	const logPath = join(logDir, `${runId}.log`);
	const lastMsgPath = join(logDir, `${runId}.last.txt`);

	await appendTelemetryEvent(opts.stateDir, {
		ts: nowUtcIso(),
		event: "launched",
		run_id: runId,
		provider: "codex",
		model: opts.model,
		effort: opts.effort,
		task_class: opts.taskClass,
		repo: gitRef.repo,
	});

	const codexBin = opts.codexBin || "codex";
	const cmd: string[] = opts.resumeSessionId
		? [
			codexBin,
			"exec",
			"resume",
			"--cloud",
			"--ignore-user-config",
			...(effectiveRepoFree ? ["--skip-git-repo-check"] : []),
			"-m",
			opts.model,
			"--effort",
			opts.effort,
			"--json",
			"-o",
			lastMsgPath,
			opts.resumeSessionId,
			outbound,
		]
		: [
			codexBin,
			"exec",
			"--cloud",
			"--ignore-user-config",
			...(effectiveRepoFree ? ["--skip-git-repo-check"] : ["--env", envId]),
			"-m",
			opts.model,
			"--effort",
			opts.effort,
			"--json",
			"-o",
			lastMsgPath,
			outbound,
		];

	let execCwd = opts.cwd;
	let tempEmptyDir: string | null = null;
	if (effectiveRepoFree) {
		tempEmptyDir = await mkdtemp(join(tmpdir(), "dot-cloud-empty-"));
		execCwd = tempEmptyDir;
	}

	let threadId = opts.resumeSessionId ?? "";
	let turnCompleted = false;
	const collectedMessages: string[] = [];

	try {
		const res = await opts.runner.spawnStream(
			cmd,
			{ cwd: execCwd, signal: opts.signal, timeoutMs: 30 * 60_000 },
			{
				onStdoutLine: (line) => {
					const trimmed = line.trim();
					if (!trimmed) return;
					let ev: Record<string, unknown>;
					try {
						ev = JSON.parse(trimmed) as Record<string, unknown>;
					} catch {
						return;
					}
					const type = typeof ev.type === "string" ? ev.type : "";
					if (type === "thread.started") {
						const tid = typeof ev.thread_id === "string"
							? ev.thread_id
							: typeof ev.id === "string"
							? ev.id
							: "";
						if (tid) {
							threadId = tid;
							opts.callbacks?.onStatus?.(`Codex Cloud session started: ${tid}`);
						}
					} else if (type === "item.started" || type === "item.completed") {
						const item =
							(ev.item && typeof ev.item === "object" ? ev.item : {}) as Record<
								string,
								unknown
							>;
						const itemType = typeof item.type === "string" ? item.type : "";
						const itemId = typeof item.id === "string"
							? item.id
							: `item-${collectedMessages.length}`;
						const text = typeof item.text === "string" ? item.text : "";

						if (itemType === "reasoning" && text) {
							opts.callbacks?.onThought?.(text);
						} else if (itemType === "command_execution") {
							const command = typeof item.command === "string"
								? item.command
								: "shell command";
							opts.callbacks?.onToolCall?.({
								id: itemId,
								title: command,
								kind: "execute",
								status: type === "item.started"
									? "in_progress"
									: item.exit_code === 0 || item.exit_code === undefined
									? "completed"
									: "failed",
								output: typeof item.aggregated_output === "string"
									? item.aggregated_output.slice(0, 2000)
									: undefined,
							});
						} else if (itemType === "file_change") {
							opts.callbacks?.onToolCall?.({
								id: itemId,
								title: "File change",
								kind: "edit",
								status: type === "item.started" ? "in_progress" : "completed",
							});
						} else if (type === "item.completed" && text) {
							collectedMessages.push(text);
							opts.callbacks?.onText?.(`${text}\n`);
						}
					} else if (type === "turn.completed") {
						turnCompleted = true;
						if (typeof ev.message === "string" && ev.message.trim()) {
							collectedMessages.push(ev.message.trim());
						}
					}
				},
			},
		);

		await writeFile(
			logPath,
			res.stdout + (res.stderr ? `\n${res.stderr}` : ""),
			{
				mode: 0o600,
			},
		);

		let outputExcerpt = "";
		try {
			outputExcerpt = (await readFile(lastMsgPath, "utf8")).trim().slice(
				0,
				4000,
			);
		} catch {
			outputExcerpt = collectedMessages.join("\n").trim().slice(0, 4000);
		}

		const completed = res.code === 0 && Boolean(threadId) && turnCompleted;
		const status: CloudRunRecord["status"] = completed
			? "completed"
			: "ambiguous";
		const retrieveCmd = threadId ? `codex resume --cloud ${threadId}` : "";

		const record: CloudRunRecord = {
			run_id: runId,
			scope,
			provider: "codex",
			model: opts.model,
			effort: opts.effort,
			task_class: opts.taskClass,
			mode: "stream-json",
			repo: gitRef.repo,
			branch: gitRef.branch,
			base_sha: gitRef.baseSha,
			...(gitRef.ephemeralBranch
				? { ephemeral_branch: gitRef.ephemeralBranch }
				: {}),
			cwd: opts.cwd,
			status,
			exit_code: res.code,
			session_id: threadId,
			view_url: "",
			retrieve_cmd: retrieveCmd,
			log_path: logPath,
			result_path: "",
			output_excerpt: outputExcerpt,
			updated_at: nowUtcIso(),
		};

		record.result_path = await saveRunRecord(opts.stateDir, record);
		await syncSqliteRunRecord(
			opts.stateDir,
			record,
			completed
				? `codex cloud completed (${runId})`
				: `codex cloud incomplete (rc=${res.code})`,
		);
		await appendTelemetryEvent(opts.stateDir, {
			ts: nowUtcIso(),
			event: completed ? "completed" : "failed",
			run_id: runId,
			provider: "codex",
			model: opts.model,
			effort: opts.effort,
			task_class: opts.taskClass,
			repo: gitRef.repo,
			status,
			duration_ms: Date.now() - startedAt,
		});

		if (!completed) {
			throw new Error(
				`Codex Cloud did not complete cleanly (exit ${res.code}, session=${
					threadId || "none"
				}, turnCompleted=${turnCompleted})`,
			);
		}
		return record;
	} finally {
		if (tempEmptyDir) {
			await rm(tempEmptyDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

export interface ClaudeRpcResponse {
	ok: boolean;
	subtype: string;
	body?: Record<string, unknown>;
	error?: string;
}

/** Send a single official control_request to `claude -p --input-format stream-json --output-format stream-json --verbose`. */
export async function callClaudeControlRpc(
	request: Record<string, unknown>,
	runner: CommandRunner,
	opts: { claudeBin?: string; cwd?: string; timeoutMs?: number } = {},
): Promise<ClaudeRpcResponse> {
	const initMsg = JSON.stringify({
		type: "control_request",
		request_id: "init-1",
		request: { subtype: "initialize" },
	});
	const reqMsg = JSON.stringify({
		type: "control_request",
		request_id: "req-2",
		request,
	});
	const res = await runner.exec(
		[
			opts.claudeBin || "claude",
			"-p",
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--verbose",
		],
		{
			cwd: opts.cwd,
			stdin: `${initMsg}\n${reqMsg}\n`,
			timeoutMs: opts.timeoutMs ?? 20_000,
		},
	);
	for (const line of res.stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (parsed.type !== "control_response") continue;
		const resp = parsed.response as Record<string, unknown> | undefined;
		if (resp?.request_id !== "req-2") continue;
		if (resp.subtype === "success") {
			return {
				ok: true,
				subtype: "success",
				body: (resp.response as Record<string, unknown>) ?? {},
			};
		}
		return {
			ok: false,
			subtype: String(resp.subtype ?? "error"),
			error: String(resp.error ?? "unknown control error"),
		};
	}
	return {
		ok: false,
		subtype: "no_response",
		error: res.stderr.trim() || `claude RPC exited ${res.code}`,
	};
}

export interface ClaudeRunOptions {
	cwd: string;
	stateDir: string;
	model: string;
	effort: CloudEffort;
	taskClass: CloudTaskClass;
	prompt: string;
	autoPushEphemeral?: boolean;
	pollCompletion?: boolean;
	pollIntervalMs?: number;
	maxPollMs?: number;
	runner: CommandRunner;
	callbacks?: CloudProgressCallbacks;
	signal?: AbortSignal;
	claudeBin?: string;
	platform?: NodeJS.Platform;
	env?: Record<string, string | undefined>;
}

const CLAUDE_SESSION_RE = /\b((?:session|cse)_[A-Za-z0-9_-]+)\b/;
const CLAUDE_URL_RE =
	/https:\/\/claude\.ai\/code\/(?:session|cse)_[A-Za-z0-9_/?=&-]+/;

/** Launch a Claude Cloud session with workspace-trust propagation, PTY capture, and optional RPC polling. */
export async function executeClaudeCloud(
	opts: ClaudeRunOptions,
): Promise<CloudRunRecord> {
	const startedAt = Date.now();
	const policy = validateCloudModelAndEffort(
		"claude",
		opts.model,
		opts.effort,
		opts.taskClass,
	);
	if (!policy.ok) throw new Error(policy.reason);

	const privacy = validateCloudPromptPrivacy(opts.prompt);
	if (!privacy.ok) throw new Error(privacy.reason);

	const gitRef = await prepareCloudGitRef(
		opts.cwd,
		`cl-${Date.now()}`,
		opts.runner,
		{
			allowRepoFree: false,
			autoPushEphemeral: opts.autoPushEphemeral ?? true,
		},
	);

	const trust = await ensureClaudeWorkspaceTrust(
		opts.cwd,
		opts.runner,
		opts.env,
	);
	if (trust.propagated) {
		opts.callbacks?.onStatus?.(trust.reason);
	}

	const outbound = buildOutboundPrompt(opts.prompt, gitRef);
	const outPrivacy = validateCloudPromptPrivacy(outbound);
	if (!outPrivacy.ok) throw new Error(outPrivacy.reason);

	const scope = scopeKey("claude", gitRef.repo, gitRef.branch);
	const runId = makeRunId("claude", scope);
	const logDir = join(opts.stateDir, "logs");
	await mkdir(logDir, { recursive: true, mode: 0o700 });
	const logPath = join(logDir, `${runId}.log`);

	await appendTelemetryEvent(opts.stateDir, {
		ts: nowUtcIso(),
		event: "launched",
		run_id: runId,
		provider: "claude",
		model: opts.model,
		effort: opts.effort,
		task_class: opts.taskClass,
		repo: gitRef.repo,
	});

	const claudeBin = opts.claudeBin || "claude";
	const runnerDir = await mkdtemp(join(tmpdir(), "dot-cloud-pty-"));
	const runnerScript = join(runnerDir, "launch.sh");
	const quotedArgs = [
		claudeBin,
		"--cloud",
		"--model",
		opts.model,
		"--effort",
		opts.effort,
		outbound,
	].map((a) => `'${a.replaceAll("'", "'\\''")}'`);
	await writeFile(
		runnerScript,
		`#!/usr/bin/env bash\nset -euo pipefail\nexec ${quotedArgs.join(" ")}\n`,
		{ mode: 0o700 },
	);
	await chmod(runnerScript, 0o700);

	const platform = opts.platform ?? process.platform;
	const ptyCmd = platform === "linux"
		? ["script", "-q", "-e", "-c", runnerScript, logPath]
		: ["script", "-q", logPath, runnerScript];

	let launchRc = 0;
	let rawPty = "";
	try {
		const res = await opts.runner.exec(ptyCmd, {
			cwd: opts.cwd,
			timeoutMs: 120_000,
		});
		launchRc = res.code;
		rawPty = await readFile(logPath, "utf8").catch(() => res.stdout);
	} finally {
		await rm(runnerDir, { recursive: true, force: true }).catch(() => {});
	}

	const cleanLog = stripAnsi(rawPty);
	const sessionMatch = CLAUDE_SESSION_RE.exec(cleanLog);
	const urlMatch = CLAUDE_URL_RE.exec(cleanLog);
	const sessionId = sessionMatch?.[1] ?? "";
	const viewUrl = urlMatch?.[0] ?? "";
	const retrieveCmd = sessionId ? `claude --teleport ${sessionId}` : "";

	let status: CloudRunRecord["status"] = launchRc === 0 && sessionId
		? "detached"
		: "ambiguous";
	let outputExcerpt = cleanLog.trim().slice(-4000);

	if (status === "detached") {
		opts.callbacks?.onStatus?.(
			`Claude Cloud session launched: ${sessionId}${
				viewUrl ? ` (${viewUrl})` : ""
			}`,
		);
	}

	// Optional live completion polling through official Claude CLI control RPC.
	if (status === "detached" && opts.pollCompletion) {
		const pollIntervalMs = opts.pollIntervalMs ?? 5_000;
		const maxPollMs = opts.maxPollMs ?? 20 * 60_000;
		const deadline = Date.now() + maxPollMs;
		let lastState = "";

		while (Date.now() < deadline && !opts.signal?.aborted) {
			const detail = await callClaudeControlRpc(
				{ subtype: "get_cloud_session", session_id: sessionId },
				opts.runner,
				{ claudeBin, cwd: opts.cwd },
			);
			if (!detail.ok) break;
			const sessionObj = (detail.body?.session ?? detail.body ?? {}) as Record<
				string,
				unknown
			>;
			const remoteStatus = String(
				sessionObj.status ?? sessionObj.lifecycleStatus ?? "",
			).toLowerCase();
			if (remoteStatus && remoteStatus !== lastState) {
				lastState = remoteStatus;
				opts.callbacks?.onStatus?.(`Claude Cloud status: ${remoteStatus}`);
			}
			if (
				remoteStatus === "idle" ||
				remoteStatus === "completed" ||
				remoteStatus === "archived"
			) {
				status = "completed";
				const transcript = await callClaudeControlRpc(
					{
						subtype: "get_cloud_session_transcript",
						session_id: sessionId,
					},
					opts.runner,
					{ claudeBin, cwd: opts.cwd },
				);
				if (transcript.ok && transcript.body) {
					const summary = extractClaudeTranscriptText(transcript.body);
					if (summary) {
						outputExcerpt = summary.slice(-4000);
						opts.callbacks?.onText?.(`${outputExcerpt}\n`);
					}
				}
				break;
			}
			if (remoteStatus === "failed" || remoteStatus === "cancelled") {
				status = "failed";
				break;
			}
			await new Promise((r) => setTimeout(r, pollIntervalMs));
		}
	}

	const record: CloudRunRecord = {
		run_id: runId,
		scope,
		provider: "claude",
		model: opts.model,
		effort: opts.effort,
		task_class: opts.taskClass,
		mode: "pty-detached",
		repo: gitRef.repo,
		branch: gitRef.branch,
		base_sha: gitRef.baseSha,
		...(gitRef.ephemeralBranch
			? { ephemeral_branch: gitRef.ephemeralBranch }
			: {}),
		cwd: opts.cwd,
		status,
		exit_code: launchRc,
		session_id: sessionId,
		view_url: viewUrl,
		retrieve_cmd: retrieveCmd,
		log_path: logPath,
		result_path: "",
		output_excerpt: outputExcerpt,
		updated_at: nowUtcIso(),
	};

	record.result_path = await saveRunRecord(opts.stateDir, record);
	await syncSqliteRunRecord(
		opts.stateDir,
		record,
		status === "completed"
			? `claude cloud completed (${sessionId})`
			: status === "detached"
			? `claude cloud detached (${sessionId}); retrieve via '${retrieveCmd}'`
			: `claude cloud ambiguous (rc=${launchRc})`,
	);
	await appendTelemetryEvent(opts.stateDir, {
		ts: nowUtcIso(),
		event: status === "completed"
			? "completed"
			: status === "detached"
			? "detached"
			: "failed",
		run_id: runId,
		provider: "claude",
		model: opts.model,
		effort: opts.effort,
		task_class: opts.taskClass,
		repo: gitRef.repo,
		status,
		duration_ms: Date.now() - startedAt,
	});

	if (status === "ambiguous" || status === "failed") {
		throw new Error(
			`Claude Cloud launch did not succeed (status=${status}, exit=${launchRc}, session=${
				sessionId || "none"
			})`,
		);
	}
	return record;
}

/** Extract readable assistant text from a `get_cloud_session_transcript` payload. */
export function extractClaudeTranscriptText(
	body: Record<string, unknown>,
): string {
	const items = Array.isArray(body.events)
		? body.events
		: Array.isArray(body.messages)
		? body.messages
		: Array.isArray(body.transcript)
		? body.transcript
		: [];
	const chunks: string[] = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const role = String(rec.role ?? rec.type ?? "").toLowerCase();
		if (role !== "assistant" && role !== "result") continue;
		if (typeof rec.text === "string" && rec.text.trim()) {
			chunks.push(rec.text.trim());
			continue;
		}
		const msg = (rec.message && typeof rec.message === "object"
			? rec.message
			: rec) as Record<string, unknown>;
		if (typeof msg.content === "string" && msg.content.trim()) {
			chunks.push(msg.content.trim());
		} else if (Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (
					block &&
					typeof block === "object" &&
					(block as Record<string, unknown>).type === "text" &&
					typeof (block as Record<string, unknown>).text === "string"
				) {
					chunks.push(String((block as Record<string, unknown>).text).trim());
				}
			}
		}
	}
	return chunks.join("\n\n").trim();
}

/**
 * Accept a completed cloud run, clean up any temporary `t3-cloud/*` handoff branch,
 * attempt official provider-side archiving, reconcile the scope hold, and hide the
 * thread from active lists.
 */
export async function archiveCloudRun(
	stateDir: string,
	runId: string,
	runner: CommandRunner,
	opts: { note?: string; cwd?: string } = {},
): Promise<ArchiveRunResult> {
	const record = await loadRunRecord(stateDir, runId);
	if (!record) {
		throw new Error(`Cloud run record not found: ${runId}`);
	}

	let providerArchiveStatus: NonNullable<
		CloudRunRecord["provider_archive_status"]
	> = "not_applicable";
	let providerArchiveDetail = "no remote session ID recorded";

	if (record.session_id) {
		switch (record.provider) {
			case "codex": {
				const res = await runner.exec(["codex", "archive", record.session_id], {
					timeoutMs: 15_000,
				});
				if (res.code === 0) {
					providerArchiveStatus = "archived";
					providerArchiveDetail =
						`archived via codex archive ${record.session_id}`;
				} else {
					const msg = (res.stderr || res.stdout).trim();
					providerArchiveStatus =
						/failed to archive|no rollout|not found/i.test(
								msg,
							)
							? "unsupported_by_cli"
							: "failed";
					providerArchiveDetail = msg || `codex archive exited ${res.code}`;
				}
				break;
			}
			case "agy": {
				const res = await runner.exec(
					["agy", "conversations", "clean", "--yes", record.session_id],
					{ timeoutMs: 15_000 },
				);
				if (res.code === 0) {
					providerArchiveStatus = "archived";
					providerArchiveDetail =
						`cleaned via agy conversations clean ${record.session_id}`;
				} else {
					const msg = (res.stderr || res.stdout).trim();
					providerArchiveStatus = /not found|no matching/i.test(msg)
						? "unsupported_by_cli"
						: "failed";
					providerArchiveDetail = msg || `agy clean exited ${res.code}`;
				}
				break;
			}
			case "claude": {
				const rpc = await callClaudeControlRpc(
					{
						subtype: "archive_cloud_session",
						session_id: record.session_id,
					},
					runner,
					{ cwd: opts.cwd || record.cwd },
				);
				if (rpc.ok) {
					providerArchiveStatus = "archived";
					providerArchiveDetail =
						`archived via claude control RPC (${record.session_id})`;
				} else {
					providerArchiveStatus =
						/unsupported|unknown|not supported/i.test(rpc.error ?? "")
							? "unsupported_by_cli"
							: "failed";
					providerArchiveDetail = rpc.error ||
						"claude CLI does not expose cloud session archiving yet";
				}
				break;
			}
			case "grok": {
				const res = await runner.exec(
					["grok", "sessions", "delete", record.session_id],
					{ timeoutMs: 15_000 },
				);
				if (res.code === 0) {
					providerArchiveStatus = "archived";
					providerArchiveDetail =
						`deleted via grok sessions delete ${record.session_id}`;
				} else {
					providerArchiveStatus = "unsupported_by_cli";
					providerArchiveDetail = (res.stderr || res.stdout).trim() ||
						`grok delete exited ${res.code}`;
				}
				break;
			}
		}
	}

	let ephemeralBranchDeleted = false;
	const gitCwd = opts.cwd || record.cwd;
	if (record.ephemeral_branch && gitCwd) {
		ephemeralBranchDeleted = await cleanupEphemeralBranch(
			gitCwd,
			record.ephemeral_branch,
			runner,
		);
		if (ephemeralBranchDeleted) {
			await appendTelemetryEvent(stateDir, {
				ts: nowUtcIso(),
				event: "branch_deleted",
				run_id: record.run_id,
				provider: record.provider,
				model: record.model,
				effort: record.effort,
				task_class: record.task_class,
				repo: record.repo,
			});
		}
	}

	const updated: CloudRunRecord = {
		...record,
		status: "completed",
		accepted: true,
		archived: true,
		archived_at: nowUtcIso(),
		provider_archive_status: providerArchiveStatus,
		provider_archive_detail: providerArchiveDetail,
		ephemeral_branch_deleted: ephemeralBranchDeleted,
		updated_at: nowUtcIso(),
	};
	await saveRunRecord(stateDir, updated);
	await syncSqliteRunRecord(
		stateDir,
		updated,
		opts.note || `accepted & archived (${providerArchiveStatus})`,
	);
	await appendTelemetryEvent(stateDir, {
		ts: nowUtcIso(),
		event: "archived",
		run_id: updated.run_id,
		provider: updated.provider,
		model: updated.model,
		effort: updated.effort,
		task_class: updated.task_class,
		repo: updated.repo,
		status: "archived",
		provider_archive_status: providerArchiveStatus,
	});

	return {
		runId: updated.run_id,
		provider: updated.provider,
		sessionId: updated.session_id,
		archivedLocally: true,
		providerArchiveStatus,
		providerArchiveDetail,
		ephemeralBranchDeleted,
		viewUrl: updated.view_url,
	};
}

export interface ConfigureT3Options {
	t3Home?: string;
	dotBinaryPath: string;
	providers?: CloudProvider[];
	dryRun?: boolean;
}

export interface ConfigureT3Result {
	settingsPath: string;
	registered: string[];
	written: boolean;
}

/**
 * Register self-owned `dot cloud acp <provider>` custom ACP providers inside
 * `~/.t3/userdata/settings.json` (`providerInstances`) without clobbering user settings.
 */
export async function configureT3CloudProviders(
	opts: ConfigureT3Options,
): Promise<ConfigureT3Result> {
	const t3Home = opts.t3Home || join(homedir(), ".t3");
	const settingsPath = join(t3Home, "userdata", "settings.json");

	let settings: Record<string, unknown> = {};
	try {
		const raw = await readFile(settingsPath, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			settings = parsed as Record<string, unknown>;
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}

	const instances = (settings.providerInstances &&
			typeof settings.providerInstances === "object" &&
			!Array.isArray(settings.providerInstances)
		? settings.providerInstances
		: {}) as Record<string, Record<string, unknown>>;

	const targetProviders = new Set<CloudProvider>(
		opts.providers && opts.providers.length > 0
			? opts.providers
			: ["codex", "claude", "agy"],
	);
	const registered: string[] = [];

	for (const spec of T3_CLOUD_PROVIDER_SPECS) {
		if (!targetProviders.has(spec.provider)) continue;
		const prev = instances[spec.id] ?? {};
		instances[spec.id] = {
			...prev,
			driver: "acpRegistry",
			enabled: true,
			displayName: typeof prev.displayName === "string" && prev.displayName
				? prev.displayName
				: spec.displayName,
			accentColor: typeof prev.accentColor === "string" && prev.accentColor
				? prev.accentColor
				: spec.accentColor,
			config: {
				source: "local",
				commandPath: opts.dotBinaryPath,
				commandArgs: ["cloud", "acp", spec.provider],
			},
		};
		registered.push(spec.id);
	}

	settings.providerInstances = instances;

	if (!opts.dryRun) {
		await mkdir(dirname(settingsPath), { recursive: true, mode: 0o700 });
		const tmp = `${settingsPath}.tmp.${process.pid}`;
		await writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, {
			mode: 0o600,
		});
		await rename(tmp, settingsPath);
	}

	return { settingsPath, registered, written: !opts.dryRun };
}

export interface TelemetrySummary {
	totalLaunched: number;
	totalCompleted: number;
	totalDetached: number;
	totalFailed: number;
	totalArchived: number;
	branchesDeleted: number;
	byProvider: Record<string, number>;
}

export async function summarizeTelemetry(
	stateDir: string,
): Promise<TelemetrySummary> {
	const summary: TelemetrySummary = {
		totalLaunched: 0,
		totalCompleted: 0,
		totalDetached: 0,
		totalFailed: 0,
		totalArchived: 0,
		branchesDeleted: 0,
		byProvider: {},
	};
	let raw: string;
	try {
		raw = await readFile(join(stateDir, "telemetry.jsonl"), "utf8");
	} catch {
		return summary;
	}
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let ev: CloudTelemetryEvent;
		try {
			ev = JSON.parse(trimmed) as CloudTelemetryEvent;
		} catch {
			continue;
		}
		if (ev.event === "launched") {
			summary.totalLaunched++;
			summary.byProvider[ev.provider] = (summary.byProvider[ev.provider] ?? 0) +
				1;
		} else if (ev.event === "completed") {
			summary.totalCompleted++;
		} else if (ev.event === "detached") {
			summary.totalDetached++;
		} else if (ev.event === "failed") {
			summary.totalFailed++;
		} else if (ev.event === "archived") {
			summary.totalArchived++;
		} else if (ev.event === "branch_deleted") {
			summary.branchesDeleted++;
		}
	}
	return summary;
}

export function formatCloudResultBlock(record: CloudRunRecord): string {
	return [
		"--- PROVIDER_CLOUD_RESULT_JSON ---",
		JSON.stringify(record, null, 2),
		"--- END_PROVIDER_CLOUD_RESULT_JSON ---",
	].join("\n");
}

export function resolveDotProviderCacheDir(
	env: Record<string, string | undefined> = process.env,
): string {
	return join(env.HOME || homedir(), ".t3", "caches");
}

export function sessionTitleFor(cwd: string, runId: string): string {
	return `${basename(cwd)} / ${runId.slice(-8)}`;
}

export function dotProviderKeyLabel(provider: CloudProvider): string {
	return dotProviderKeyFor(provider);
}

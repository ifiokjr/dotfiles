import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendTelemetryEvent,
	archiveCloudRun,
	buildOutboundPrompt,
	callClaudeControlRpc,
	cleanupEphemeralBranch,
	type CommandRunner,
	configureT3CloudProviders,
	createBunCommandRunner,
	dotProviderKeyLabel,
	ensureClaudeWorkspaceTrust,
	executeClaudeCloud,
	executeCodexCloud,
	extractClaudeTranscriptText,
	formatCloudResultBlock,
	listRunRecords,
	loadRunRecord,
	makeRunId,
	nowUtcIso,
	parseGithubSlug,
	prepareCloudGitRef,
	readEnvRegistry,
	resolveCloudStateDir,
	resolveDotProviderCacheDir,
	scopeKey,
	sessionTitleFor,
	setEnvBinding,
	stripAnsi,
	summarizeTelemetry,
} from "../lib/cloud_runtime.ts";

const FULL_SHA = "0123456789abcdef0123456789abcdef01234567";

function makeFakeRunner(
	execImpl: CommandRunner["exec"],
	streamImpl?: CommandRunner["spawnStream"],
): CommandRunner {
	return {
		exec: execImpl,
		spawnStream: streamImpl ??
			(async () => ({ code: 0, stdout: "", stderr: "" })),
	};
}

describe("cloud_runtime", () => {
	test("utility helpers (stateDir, scopeKey, stripAnsi, parseGithubSlug, format)", () => {
		expect(resolveCloudStateDir({ PROVIDER_CLOUD_STATE_DIR: "/tmp/custom" }))
			.toBe("/tmp/custom");
		expect(resolveCloudStateDir({ XDG_STATE_HOME: "/tmp/xdg" })).toBe(
			"/tmp/xdg/provider-cloud",
		);
		expect(resolveDotProviderCacheDir({ HOME: "/tmp/h" })).toBe(
			"/tmp/h/.t3/caches",
		);
		expect(scopeKey("codex", "acme/app", "feat/x")).toMatch(
			/^codex__acme_app__feat_x-[0-9a-f]{8}$/,
		);
		expect(makeRunId("codex", "codex__a__b-12345678")).toContain(
			"-codex-12345678-",
		);
		expect(stripAnsi("\x1b[32mOK\x1b[0m\x1b]0;title\x07\r\n")).toBe("OK\n");
		expect(parseGithubSlug("git@github.com:acme/repo.git")).toBe("acme/repo");
		expect(parseGithubSlug("https://github.com/acme/repo")).toBe("acme/repo");
		expect(parseGithubSlug("ssh://git@github.com/acme/repo.git")).toBe(
			"acme/repo",
		);
		expect(parseGithubSlug("https://gitlab.com/acme/repo")).toBeNull();
		expect(sessionTitleFor("/tmp/myrepo", "20270102-codex-12345678")).toBe(
			"myrepo / 12345678",
		);
		expect(dotProviderKeyLabel("claude")).toBe("claudeAgent");
		expect(nowUtcIso(new Date("2027-01-02T10:00:00.123Z"))).toBe(
			"2027-01-02T10:00:00Z",
		);

		const repoPrompt = buildOutboundPrompt("Fix bug", {
			repoFree: false,
			repo: "acme/repo",
			branch: "main",
			baseSha: FULL_SHA,
		});
		expect(repoPrompt).toContain(`Required base SHA: ${FULL_SHA}`);
		expect(
			buildOutboundPrompt("Fix bug", {
				repoFree: true,
				repo: "repo-free",
				branch: "none",
				baseSha: "0".repeat(40),
			}),
		).toBe("Fix bug");
	});

	test("env registry, telemetry summary, and run record listing", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dot-cloud-rt-"));
		try {
			expect(await readEnvRegistry(dir)).toEqual({});
			const saved = await setEnvBinding(dir, {
				provider: "codex",
				repo: "acme/app",
				envId: "env-123",
				projectId: "",
				note: "rust",
			});
			expect(saved.envId).toBe("env-123");
			const reg = await readEnvRegistry(dir);
			expect(reg["codex:acme/app"]?.note).toBe("rust");

			// Direct SQLite writes (from provider-cloud.ts) are visible through readEnvRegistry and loadRunRecord
			const db = new Database(join(dir, "state.sqlite"));
			db.prepare(
				"INSERT INTO environments (provider, repo, env_id, project_id, note, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
			).run(
				"agy",
				"acme/app",
				"",
				"proj-9",
				"from-sqlite",
				"2099-01-01T00:00:00Z",
			);
			db.prepare(
				"INSERT INTO runs (run_id, scope, provider, repo, branch, base_sha, model, effort, task_class, mode, status, pid, exit_code, session_id, view_url, retrieve_cmd, log_path, result_path, output_excerpt, note, started_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, 0, ?12, '', '', '', '', 'ok', '', ?13, ?13)",
			).run(
				"sqlite-only-run",
				"codex-repo-main-12345678",
				"codex",
				"acme/app",
				"main",
				FULL_SHA,
				"gpt-6.3-astra",
				"high",
				"general",
				"stream-json",
				"completed",
				"thr_sql_1",
				"2027-01-02T10:00:00Z",
			);
			db.close();

			const mergedReg = await readEnvRegistry(dir);
			expect(mergedReg["agy:acme/app"]?.projectId).toBe("proj-9");
			const sqlRun = await loadRunRecord(dir, "sqlite-only-run");
			expect(sqlRun?.session_id).toBe("thr_sql_1");
			expect(existsSync(join(dir, "holds"))).toBe(false);

			await appendTelemetryEvent(dir, {
				ts: nowUtcIso(),
				event: "launched",
				run_id: "r1",
				provider: "codex",
				model: "gpt-6.3-astra",
				effort: "low",
				task_class: "eval",
				repo: "repo-free",
			});
			await appendTelemetryEvent(dir, {
				ts: nowUtcIso(),
				event: "completed",
				run_id: "r1",
				provider: "codex",
				model: "gpt-6.3-astra",
				effort: "low",
				task_class: "eval",
				repo: "repo-free",
			});
			await appendTelemetryEvent(dir, {
				ts: nowUtcIso(),
				event: "detached",
				run_id: "r2",
				provider: "claude",
				model: "claude-sonnet-5-6",
				effort: "medium",
				task_class: "general",
				repo: "acme/app",
			});
			await appendTelemetryEvent(dir, {
				ts: nowUtcIso(),
				event: "failed",
				run_id: "r3",
				provider: "claude",
				model: "claude-sonnet-5-6",
				effort: "medium",
				task_class: "general",
				repo: "acme/app",
			});
			await appendTelemetryEvent(dir, {
				ts: nowUtcIso(),
				event: "archived",
				run_id: "r1",
				provider: "codex",
				model: "gpt-6.3-astra",
				effort: "low",
				task_class: "eval",
				repo: "repo-free",
			});
			await appendTelemetryEvent(dir, {
				ts: nowUtcIso(),
				event: "branch_deleted",
				run_id: "r1",
				provider: "codex",
				model: "gpt-6.3-astra",
				effort: "low",
				task_class: "eval",
				repo: "acme/app",
			});

			const summary = await summarizeTelemetry(dir);
			expect(summary.totalLaunched).toBe(1);
			expect(summary.totalCompleted).toBe(1);
			expect(summary.totalDetached).toBe(1);
			expect(summary.totalFailed).toBe(1);
			expect(summary.totalArchived).toBe(1);
			expect(summary.branchesDeleted).toBe(1);
			expect(summary.byProvider.codex).toBe(1);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("prepareCloudGitRef handles repo-free, published branch, detached HEAD ephemeral push, and dirty failure", async () => {
		// Non-git scratch folder -> repo-free
		const nonGitRunner = makeFakeRunner(async () => ({
			code: 128,
			stdout: "",
			stderr: "not a git repo",
		}));
		const rf = await prepareCloudGitRef("/tmp/scratch", "r1", nonGitRunner, {
			allowRepoFree: true,
		});
		expect(rf.repoFree).toBe(true);
		await expect(
			prepareCloudGitRef("/tmp/scratch", "r1", nonGitRunner, {
				allowRepoFree: false,
			}),
		).rejects.toThrow("not a git repository");

		// Dirty working tree rejected
		const dirtyRunner = makeFakeRunner(async (cmd) => {
			if (cmd.includes("--is-inside-work-tree")) {
				return { code: 0, stdout: "true\n", stderr: "" };
			}
			if (cmd.includes("--porcelain")) {
				return { code: 0, stdout: " M README.md\n", stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		});
		await expect(
			prepareCloudGitRef("/tmp/repo", "r1", dirtyRunner),
		).rejects.toThrow("uncommitted changes");

		// Published branch matches origin
		const publishedRunner = makeFakeRunner(async (cmd) => {
			if (cmd.includes("--is-inside-work-tree")) {
				return { code: 0, stdout: "true\n", stderr: "" };
			}
			if (cmd.includes("--porcelain")) {
				return { code: 0, stdout: "", stderr: "" };
			}
			if (cmd.includes("get-url")) {
				return { code: 0, stdout: "git@github.com:acme/app.git\n", stderr: "" };
			}
			if (cmd.includes("rev-parse") && cmd.includes("HEAD")) {
				return { code: 0, stdout: `${FULL_SHA}\n`, stderr: "" };
			}
			if (cmd.includes("symbolic-ref")) {
				return { code: 0, stdout: "main\n", stderr: "" };
			}
			if (cmd.includes("ls-remote")) {
				return {
					code: 0,
					stdout: `${FULL_SHA}\trefs/heads/main\n`,
					stderr: "",
				};
			}
			return { code: 0, stdout: "", stderr: "" };
		});
		const pub = await prepareCloudGitRef("/tmp/repo", "r1", publishedRunner);
		expect(pub.branch).toBe("main");
		expect(pub.ephemeralBranch).toBeUndefined();

		// Detached HEAD auto-pushes ephemeral t3-cloud/* branch and cleanup deletes it
		const pushed: string[][] = [];
		const detachedRunner = makeFakeRunner(async (cmd) => {
			if (cmd.includes("--is-inside-work-tree")) {
				return { code: 0, stdout: "true\n", stderr: "" };
			}
			if (cmd.includes("--porcelain")) {
				return { code: 0, stdout: "", stderr: "" };
			}
			if (cmd.includes("get-url")) {
				return { code: 0, stdout: "https://github.com/acme/app\n", stderr: "" };
			}
			if (cmd.includes("rev-parse") && cmd.includes("HEAD")) {
				return { code: 0, stdout: `${FULL_SHA}\n`, stderr: "" };
			}
			if (cmd.includes("symbolic-ref")) {
				return { code: 1, stdout: "", stderr: "" };
			}
			if (cmd.includes("push")) {
				pushed.push(cmd);
				return { code: 0, stdout: "", stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		});
		const eph = await prepareCloudGitRef(
			"/tmp/repo",
			"20270102-run1",
			detachedRunner,
		);
		expect(eph.ephemeralBranch).toBe("t3-cloud/20270102-run1");
		expect(
			await cleanupEphemeralBranch(
				"/tmp/repo",
				eph.ephemeralBranch!,
				detachedRunner,
			),
		).toBe(true);
		expect(
			await cleanupEphemeralBranch("/tmp/repo", "main", detachedRunner),
		).toBe(false);
		expect(pushed.length).toBe(2);
	});

	test("ensureClaudeWorkspaceTrust propagates trust only from already-trusted parent checkout", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dot-cloud-trust-"));
		const mainDir = join(dir, "main-repo");
		const wtDir = join(dir, "wt-repo");
		await mkdir(mainDir, { recursive: true });
		await mkdir(wtDir, { recursive: true });
		try {
			const claudeJson = join(dir, ".claude.json");
			await writeFile(
				claudeJson,
				JSON.stringify({
					projects: {
						[mainDir]: { hasTrustDialogAccepted: true },
					},
				}),
			);
			const runner = makeFakeRunner(async (cmd) => {
				if (cmd.includes("--show-toplevel")) {
					return { code: 0, stdout: `${wtDir}\n`, stderr: "" };
				}
				if (cmd.includes("--git-common-dir")) {
					return { code: 0, stdout: `${mainDir}/.git\n`, stderr: "" };
				}
				return { code: 0, stdout: "", stderr: "" };
			});

			const res = await ensureClaudeWorkspaceTrust(wtDir, runner, {
				CLAUDE_CONFIG_DIR: dir,
			});
			expect(res.trusted).toBe(true);
			expect(res.propagated).toBe(true);

			// Second call sees it already trusted
			const res2 = await ensureClaudeWorkspaceTrust(wtDir, runner, {
				CLAUDE_CONFIG_DIR: dir,
			});
			expect(res2.trusted).toBe(true);
			expect(res2.propagated).toBe(false);

			// Untrusted parent repo is NEVER auto-trusted
			await writeFile(claudeJson, JSON.stringify({ projects: {} }));
			const res3 = await ensureClaudeWorkspaceTrust(wtDir, runner, {
				CLAUDE_CONFIG_DIR: dir,
			});
			expect(res3.trusted).toBe(false);
			expect(res3.propagated).toBe(false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("executeCodexCloud streams events, writes record, and archives cleanly", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dot-cloud-codex-"));
		try {
			const thoughts: string[] = [];
			const tools: string[] = [];
			const texts: string[] = [];

			const runner = makeFakeRunner(
				async (cmd) => {
					if (cmd[0] === "git") return { code: 128, stdout: "", stderr: "" };
					if (cmd[0] === "codex" && cmd[1] === "archive") {
						return { code: 0, stdout: "archived", stderr: "" };
					}
					return { code: 0, stdout: "", stderr: "" };
				},
				async (cmd, _opts, handlers) => {
					const outIdx = cmd.indexOf("-o");
					if (outIdx !== -1 && cmd[outIdx + 1]) {
						await writeFile(cmd[outIdx + 1], "Linux STREAM_OK");
					}
					const lines = [
						JSON.stringify({
							type: "thread.started",
							thread_id: "thr_codex_1",
						}),
						JSON.stringify({
							type: "item.completed",
							item: { id: "r1", type: "reasoning", text: "Checking OS" },
						}),
						JSON.stringify({
							type: "item.started",
							item: {
								id: "c1",
								type: "command_execution",
								command: "uname -s",
							},
						}),
						JSON.stringify({
							type: "item.completed",
							item: {
								id: "c1",
								type: "command_execution",
								command: "uname -s",
								exit_code: 0,
								aggregated_output: "Linux",
							},
						}),
						JSON.stringify({
							type: "item.completed",
							item: { id: "f1", type: "file_change" },
						}),
						JSON.stringify({
							type: "item.completed",
							item: {
								id: "m1",
								type: "agent_message",
								text: "Linux STREAM_OK",
							},
						}),
						JSON.stringify({
							type: "turn.completed",
							message: "Linux STREAM_OK",
						}),
					];
					for (const line of lines) handlers?.onStdoutLine?.(line);
					return { code: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
				},
			);

			const record = await executeCodexCloud({
				cwd: dir,
				stateDir: dir,
				model: "gpt-6.3-astra",
				effort: "xhigh",
				taskClass: "eval",
				prompt: "Run uname -s",
				runner,
				callbacks: {
					onThought: (t) => thoughts.push(t),
					onToolCall: (c) => tools.push(`${c.title}:${c.status}`),
					onText: (t) => texts.push(t),
				},
			});

			expect(record.status).toBe("completed");
			expect(record.session_id).toBe("thr_codex_1");
			expect(record.effort).toBe("xhigh");
			expect(record.output_excerpt).toBe("Linux STREAM_OK");
			expect(thoughts).toEqual(["Checking OS"]);
			expect(tools).toContain("uname -s:in_progress");
			expect(tools).toContain("uname -s:completed");
			expect(texts.join("")).toContain("Linux STREAM_OK");
			expect(formatCloudResultBlock(record)).toContain(
				"PROVIDER_CLOUD_RESULT_JSON",
			);

			const loaded = await loadRunRecord(dir, record.run_id);
			expect(loaded?.session_id).toBe("thr_codex_1");
			expect((await listRunRecords(dir)).length).toBe(1);

			const archived = await archiveCloudRun(dir, record.run_id, runner);
			expect(archived.providerArchiveStatus).toBe("archived");
			expect((await listRunRecords(dir)).length).toBe(0);
			expect(
				(await listRunRecords(dir, { includeArchived: true })).length,
			).toBe(1);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("executeClaudeCloud launches via PTY, polls official RPC, extracts transcript, and archives", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dot-cloud-claude-"));
		try {
			const runner = makeFakeRunner(async (cmd, opts) => {
				if (cmd[0] === "git") {
					if (cmd.includes("--is-inside-work-tree")) {
						return { code: 0, stdout: "true\n", stderr: "" };
					}
					if (cmd.includes("--porcelain")) {
						return { code: 0, stdout: "", stderr: "" };
					}
					if (cmd.includes("get-url")) {
						return {
							code: 0,
							stdout: "git@github.com:acme/repo.git\n",
							stderr: "",
						};
					}
					if (cmd.includes("rev-parse") && cmd.includes("HEAD")) {
						return { code: 0, stdout: `${FULL_SHA}\n`, stderr: "" };
					}
					if (cmd.includes("symbolic-ref")) {
						return { code: 1, stdout: "", stderr: "" };
					}
					if (cmd.includes("push")) return { code: 0, stdout: "", stderr: "" };
					return { code: 0, stdout: `${dir}\n`, stderr: "" };
				}
				if (cmd[0] === "script") {
					const logPath = cmd[cmd.length - 1];
					const target = cmd.includes("-c") ? logPath : cmd[2];
					await writeFile(
						target,
						"Created cloud session: Demo\nView: https://claude.ai/code/session_01DEMO999?from=cli\nResume with: claude --teleport session_01DEMO999\n",
					);
					return { code: 0, stdout: "", stderr: "" };
				}
				if (cmd[0] === "claude" && opts?.stdin) {
					if (opts.stdin.includes("get_cloud_session_transcript")) {
						return {
							code: 0,
							stdout: `${
								JSON.stringify({
									type: "control_response",
									response: {
										request_id: "req-2",
										subtype: "success",
										response: {
											messages: [
												{
													role: "assistant",
													content: [{
														type: "text",
														text: "All 42 tests passed.",
													}],
												},
											],
										},
									},
								})
							}\n`,
							stderr: "",
						};
					}
					if (opts.stdin.includes("get_cloud_session")) {
						return {
							code: 0,
							stdout: `${
								JSON.stringify({
									type: "control_response",
									response: {
										request_id: "req-2",
										subtype: "success",
										response: { session: { status: "idle" } },
									},
								})
							}\n`,
							stderr: "",
						};
					}
					if (opts.stdin.includes("archive_cloud_session")) {
						return {
							code: 0,
							stdout: `${
								JSON.stringify({
									type: "control_response",
									response: {
										request_id: "req-2",
										subtype: "error",
										error: "Unsupported control request subtype",
									},
								})
							}\n`,
							stderr: "",
						};
					}
				}
				return { code: 0, stdout: "", stderr: "" };
			});

			const rec = await executeClaudeCloud({
				cwd: dir,
				stateDir: dir,
				model: "claude-sonnet-5-6",
				effort: "high",
				taskClass: "general",
				prompt: "Run parser tests.",
				pollCompletion: true,
				pollIntervalMs: 1,
				maxPollMs: 5_000,
				runner,
				platform: "linux",
				env: { CLAUDE_CONFIG_DIR: dir },
			});
			expect(rec.status).toBe("completed");
			expect(rec.session_id).toBe("session_01DEMO999");
			expect(rec.view_url).toBe(
				"https://claude.ai/code/session_01DEMO999?from=cli",
			);
			expect(rec.output_excerpt).toContain("All 42 tests passed.");
			expect(rec.ephemeral_branch).toMatch(/^t3-cloud\//);

			const arch = await archiveCloudRun(dir, rec.run_id, runner, { cwd: dir });
			expect(arch.providerArchiveStatus).toBe("unsupported_by_cli");
			expect(arch.ephemeralBranchDeleted).toBe(true);

			// Archive error & agy/grok provider archive branches
			await expect(
				archiveCloudRun(dir, "missing-run", runner),
			).rejects.toThrow("not found");

			const agyRec = {
				...rec,
				run_id: "agy-r1",
				provider: "agy" as const,
				session_id: "conv-1",
				ephemeral_branch: undefined,
			};
			await writeFile(join(dir, "runs", "agy-r1.json"), JSON.stringify(agyRec));
			const agyArch = await archiveCloudRun(
				dir,
				"agy-r1",
				makeFakeRunner(async () => ({
					code: 0,
					stdout: "cleaned",
					stderr: "",
				})),
			);
			expect(agyArch.providerArchiveStatus).toBe("archived");

			const grokRec = {
				...rec,
				run_id: "grok-r1",
				provider: "grok" as const,
				session_id: "gs-1",
				ephemeral_branch: undefined,
			};
			await writeFile(
				join(dir, "runs", "grok-r1.json"),
				JSON.stringify(grokRec),
			);
			const grokArch = await archiveCloudRun(
				dir,
				"grok-r1",
				makeFakeRunner(async () => ({
					code: 0,
					stdout: "deleted",
					stderr: "",
				})),
			);
			expect(grokArch.providerArchiveStatus).toBe("archived");

			// Codex incomplete failure + resume path
			await expect(
				executeCodexCloud({
					cwd: dir,
					stateDir: dir,
					model: "gpt-6.3-astra",
					effort: "medium",
					taskClass: "general",
					prompt: "Run check",
					resumeSessionId: "thr_prev",
					runner: makeFakeRunner(
						async () => ({ code: 128, stdout: "", stderr: "" }),
						async () => ({ code: 1, stdout: "", stderr: "network error" }),
					),
				}),
			).rejects.toThrow("did not complete cleanly");

			// prepareCloudGitRef with autoPushEphemeral: false rejects detached HEAD
			await expect(
				prepareCloudGitRef(
					dir,
					"r-det",
					makeFakeRunner(async (cmd) => {
						if (cmd.includes("--is-inside-work-tree")) {
							return { code: 0, stdout: "true\n", stderr: "" };
						}
						if (cmd.includes("--porcelain")) {
							return { code: 0, stdout: "", stderr: "" };
						}
						if (cmd.includes("get-url")) {
							return {
								code: 0,
								stdout: "git@github.com:acme/app.git\n",
								stderr: "",
							};
						}
						if (cmd.includes("rev-parse") && cmd.includes("HEAD")) {
							return { code: 0, stdout: `${FULL_SHA}\n`, stderr: "" };
						}
						return { code: 1, stdout: "", stderr: "" };
					}),
					{ autoPushEphemeral: false },
				),
			).rejects.toThrow("detached or not published");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("extractClaudeTranscriptText and callClaudeControlRpc handle edge cases", async () => {
		expect(
			extractClaudeTranscriptText({
				events: [
					{ role: "user", text: "ignored" },
					{ role: "assistant", text: "first line" },
					{ type: "result", message: { content: "second line" } },
				],
			}),
		).toBe("first line\n\nsecond line");

		const noResp = await callClaudeControlRpc(
			{ subtype: "ping" },
			makeFakeRunner(async () => ({ code: 1, stdout: "", stderr: "boom" })),
		);
		expect(noResp.ok).toBe(false);
		expect(noResp.subtype).toBe("no_response");
	});

	test("configureT3CloudProviders merges acpRegistry entries without losing existing settings", async () => {
		const t3Home = await mkdtemp(join(tmpdir(), "dot-cloud-t3-"));
		try {
			const settingsPath = join(t3Home, "userdata", "settings.json");
			await mkdir(join(t3Home, "userdata"), { recursive: true });
			await writeFile(
				settingsPath,
				JSON.stringify({
					workflowsEnabled: true,
					providerInstances: {
						codex: { driver: "codex", enabled: true },
					},
				}),
			);

			const dry = await configureT3CloudProviders({
				t3Home,
				dotBinaryPath: "/usr/local/bin/dot",
				providers: ["codex", "claude", "agy"],
				dryRun: true,
			});
			expect(dry.written).toBe(false);
			expect(dry.registered).toEqual([
				"cloud-codex",
				"cloud-claude",
				"cloud-agy",
			]);

			const applied = await configureT3CloudProviders({
				t3Home,
				dotBinaryPath: "/usr/local/bin/dot",
				providers: ["codex", "claude", "agy", "grok"],
			});
			expect(applied.written).toBe(true);
			const saved = JSON.parse(await readFile(settingsPath, "utf8")) as {
				workflowsEnabled: boolean;
				providerInstances: Record<
					string,
					{ driver: string; config?: { commandArgs?: string[] } }
				>;
			};
			expect(saved.workflowsEnabled).toBe(true);
			expect(saved.providerInstances.codex.driver).toBe("codex");
			expect(saved.providerInstances["cloud-codex"].driver).toBe("acpRegistry");
			expect(
				saved.providerInstances["cloud-codex"].config?.commandArgs,
			).toEqual(["cloud", "acp", "codex"]);
			expect(
				saved.providerInstances["cloud-agy"].config?.commandArgs,
			).toEqual(["cloud", "acp", "agy"]);
		} finally {
			await rm(t3Home, { recursive: true, force: true });
		}
	});

	test("createBunCommandRunner executes real echo & stream commands", async () => {
		const runner = createBunCommandRunner();
		const res = await runner.exec(["/bin/echo", "hello"]);
		expect(res.code).toBe(0);
		expect(res.stdout.trim()).toBe("hello");

		const lines: string[] = [];
		const streamRes = await runner.spawnStream(
			["/bin/sh", "-c", "printf 'a\\nb\\n'"],
			{},
			{ onStdoutLine: (l) => lines.push(l) },
		);
		expect(streamRes.code).toBe(0);
		expect(lines).toEqual(["a", "b"]);
	});
});

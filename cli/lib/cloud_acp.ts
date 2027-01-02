/**
 * Self-owned, zero-dependency ACP (Agent Client Protocol) v1 NDJSON stdio server
 * wrapping our audited cloud VM policy & runtime so T3 Code exposes `cloud-codex`,
 * `cloud-claude`, `cloud-agy`, and `cloud-grok` as native `delegate_task` targets.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
	CLOUD_EFFORTS,
	CLOUD_TASK_CLASSES,
	type CloudEffort,
	type CloudModelOption,
	type CloudProvider,
	type CloudTaskClass,
	defaultEffortFor,
	defaultModelFor,
	discoverProviderModels,
	isCloudEffort,
	isCloudTaskClass,
	validateCloudModelAndEffort,
} from "./cloud_policy.ts";
import {
	archiveCloudRun,
	type ArchiveRunResult,
	type CloudProgressCallbacks,
	type CloudRunRecord,
	type CommandRunner,
	createBunCommandRunner,
	executeClaudeCloud,
	executeCodexCloud,
	formatCloudResultBlock,
	nowUtcIso,
	readEnvRegistry,
	resolveCloudStateDir,
	resolveDotProviderCacheDir,
	sessionTitleFor,
	setEnvBinding,
	T3_CLOUD_PROVIDER_SPECS,
} from "./cloud_runtime.ts";

export const ACP_PROTOCOL_VERSION = 1;

export interface AcpConfigOptionValue {
	value: string;
	name: string;
	description?: string;
}

export interface AcpConfigOption {
	id: string;
	name: string;
	description: string;
	category?: string;
	type: "select";
	currentValue: string;
	options: AcpConfigOptionValue[];
}

export interface AcpSessionRecord {
	sessionId: string;
	provider: CloudProvider;
	cwd: string;
	title: string;
	model: string;
	effort: CloudEffort;
	taskClass: CloudTaskClass;
	autoArchive: "eval" | "always" | "manual";
	envId: string;
	remoteSessionId?: string;
	lastRunId?: string;
	archived?: boolean;
	transcript: Array<{ role: "user" | "assistant"; text: string }>;
	createdAt: string;
	updatedAt: string;
}

export interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

export interface JsonRpcMessage {
	jsonrpc: "2.0";
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { code: number; message: string };
}

export interface CloudAcpServerOptions {
	provider: CloudProvider;
	version: string;
	stateDir?: string;
	cachesDir?: string;
	runner?: CommandRunner;
	send: (msg: JsonRpcMessage) => void;
	executeProviderTurn?: (
		session: AcpSessionRecord,
		prompt: string,
		callbacks: CloudProgressCallbacks,
		signal: AbortSignal,
	) => Promise<CloudRunRecord>;
	archiveRun?: (
		runId: string,
		cwd: string,
	) => Promise<ArchiveRunResult>;
}

const ERR_INVALID_PARAMS = -32602;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INTERNAL = -32603;

function providerTitle(provider: CloudProvider): string {
	return (
		T3_CLOUD_PROVIDER_SPECS.find((s) => s.provider === provider)?.displayName ??
			`${provider} Cloud`
	);
}

export class CloudAcpError extends Error {
	constructor(readonly code: number, message: string) {
		super(message);
		this.name = "CloudAcpError";
	}
}

export class CloudAcpServer {
	readonly #provider: CloudProvider;
	readonly #version: string;
	readonly #stateDir: string;
	readonly #cachesDir: string;
	readonly #runner: CommandRunner;
	readonly #send: (msg: JsonRpcMessage) => void;
	readonly #active = new Map<string, AbortController>();
	readonly #executeTurn: NonNullable<
		CloudAcpServerOptions["executeProviderTurn"]
	>;
	readonly #archiveRun: NonNullable<CloudAcpServerOptions["archiveRun"]>;

	constructor(opts: CloudAcpServerOptions) {
		this.#provider = opts.provider;
		this.#version = opts.version;
		this.#stateDir = opts.stateDir ?? resolveCloudStateDir();
		this.#cachesDir = opts.cachesDir ?? resolveDotProviderCacheDir();
		this.#runner = opts.runner ?? createBunCommandRunner();
		this.#send = opts.send;
		this.#executeTurn = opts.executeProviderTurn ??
			((session, prompt, callbacks, signal) =>
				this.#defaultExecuteTurn(session, prompt, callbacks, signal));
		this.#archiveRun = opts.archiveRun ??
			((runId, cwd) =>
				archiveCloudRun(this.#stateDir, runId, this.#runner, { cwd }));
	}

	#sessionsDir(): string {
		return join(this.#stateDir, "acp-sessions", this.#provider);
	}

	async #saveSession(session: AcpSessionRecord): Promise<void> {
		const dir = this.#sessionsDir();
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const file = join(dir, `${session.sessionId}.json`);
		const tmp = `${file}.tmp.${process.pid}`;
		await writeFile(tmp, `${JSON.stringify(session, null, 2)}\n`, {
			mode: 0o600,
		});
		await rename(tmp, file);
	}

	async #loadSession(sessionId: string): Promise<AcpSessionRecord> {
		if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) {
			throw new CloudAcpError(
				ERR_INVALID_PARAMS,
				`Invalid sessionId: ${sessionId}`,
			);
		}
		try {
			const raw = await readFile(
				join(this.#sessionsDir(), `${sessionId}.json`),
				"utf8",
			);
			return JSON.parse(raw) as AcpSessionRecord;
		} catch {
			throw new CloudAcpError(
				ERR_INVALID_PARAMS,
				`Session not found: ${sessionId}`,
			);
		}
	}

	async #listSessions(cwd?: string): Promise<AcpSessionRecord[]> {
		let files: string[];
		try {
			files = (await readdir(this.#sessionsDir())).filter((f) =>
				f.endsWith(".json")
			);
		} catch {
			return [];
		}
		const items: AcpSessionRecord[] = [];
		for (const file of files) {
			try {
				const raw = await readFile(join(this.#sessionsDir(), file), "utf8");
				const rec = JSON.parse(raw) as AcpSessionRecord;
				if (rec.archived) continue;
				if (cwd && rec.cwd !== cwd) continue;
				items.push(rec);
			} catch {
				// Ignore corrupt session files.
			}
		}
		items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		return items;
	}

	async #buildConfigOptions(
		session: AcpSessionRecord,
	): Promise<AcpConfigOption[]> {
		const models: CloudModelOption[] = await discoverProviderModels(
			this.#provider,
			this.#cachesDir,
		);
		const modelOptions: AcpConfigOptionValue[] = models.map((m) => ({
			value: m.id,
			name: m.name,
			description: m.description,
		}));
		if (!modelOptions.some((o) => o.value === session.model)) {
			modelOptions.unshift({ value: session.model, name: session.model });
		}

		const options: AcpConfigOption[] = [
			{
				id: "model",
				name: "Model",
				description: `Cloud model for ${providerTitle(this.#provider)}`,
				category: "model",
				type: "select",
				currentValue: session.model,
				options: modelOptions,
			},
			{
				id: "thought_level",
				name: "Reasoning Effort",
				description: "Reasoning depth matched to task difficulty",
				category: "thought_level",
				type: "select",
				currentValue: session.effort,
				options: CLOUD_EFFORTS.map((level) => ({
					value: level,
					name: level === "xhigh"
						? "Extra High"
						: level.charAt(0).toUpperCase() + level.slice(1),
				})),
			},
			{
				id: "task_class",
				name: "Task Class",
				description:
					"Task category (performance, security, eval, setup, general)",
				type: "select",
				currentValue: session.taskClass,
				options: CLOUD_TASK_CLASSES.map((tc) => ({
					value: tc,
					name: tc.charAt(0).toUpperCase() + tc.slice(1),
				})),
			},
			{
				id: "auto_archive",
				name: "Auto-Archive",
				description:
					"Archive cloud thread after completion/acceptance (eval = eval/setup only, always = after run, manual = on /accept)",
				type: "select",
				currentValue: session.autoArchive,
				options: [
					{
						value: "eval",
						name: "Eval & Setup (default)",
						description:
							"Auto-archive eval/setup runs immediately; archive real tasks via /accept",
					},
					{
						value: "always",
						name: "Always on completion",
						description: "Archive cloud thread as soon as a turn completes",
					},
					{
						value: "manual",
						name: "Manual (/accept)",
						description: "Keep active until /accept or /archive is run",
					},
				],
			},
		];

		const registry = await readEnvRegistry(this.#stateDir);
		const matchingEnvs = Object.values(registry).filter(
			(b) => b.provider === this.#provider && (b.envId || b.projectId),
		);
		if (matchingEnvs.length > 0 || session.envId) {
			const envValues: AcpConfigOptionValue[] = [
				{
					value: "auto",
					name: "Auto (match repo or repo-free)",
					description: "Resolve environment automatically from registry",
				},
				...matchingEnvs.map((b) => ({
					value: b.envId || b.projectId,
					name: `${b.repo} (${b.envId || b.projectId})`,
					description: b.note || "Registered cloud environment",
				})),
			];
			if (
				session.envId &&
				!envValues.some((e) => e.value === session.envId)
			) {
				envValues.push({ value: session.envId, name: session.envId });
			}
			options.push({
				id: "environment",
				name: "Environment",
				description: "Saved cloud environment or project ID",
				type: "select",
				currentValue: session.envId || "auto",
				options: envValues,
			});
		}

		return options;
	}

	#emitUpdate(sessionId: string, update: Record<string, unknown>): void {
		this.#send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId, update },
		});
	}

	#emitText(sessionId: string, text: string): void {
		this.#emitUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text },
		});
	}

	async #defaultExecuteTurn(
		session: AcpSessionRecord,
		prompt: string,
		callbacks: CloudProgressCallbacks,
		signal: AbortSignal,
	): Promise<CloudRunRecord> {
		const envId = session.envId && session.envId !== "auto"
			? session.envId
			: undefined;

		switch (this.#provider) {
			case "codex":
				return await executeCodexCloud({
					cwd: session.cwd,
					stateDir: this.#stateDir,
					model: session.model,
					effort: session.effort,
					taskClass: session.taskClass,
					prompt,
					envId,
					resumeSessionId: session.remoteSessionId,
					runner: this.#runner,
					callbacks,
					signal,
				});

			case "claude":
				return await executeClaudeCloud({
					cwd: session.cwd,
					stateDir: this.#stateDir,
					model: session.model,
					effort: session.effort,
					taskClass: session.taskClass,
					prompt,
					pollCompletion: true,
					runner: this.#runner,
					callbacks,
					signal,
				});

			case "agy":
				throw new CloudAcpError(
					ERR_INTERNAL,
					`Antigravity Cloud policy validated (${session.model} / ${session.effort} / ${session.taskClass}), but 'agy --remote-agent' does not support non-interactive '--print' yet. Launch interactively via: bash ~/.agents/skills/provider-cloud/scripts/provider-cloud.sh run --provider agy --project <id> --model ${session.model} --effort ${session.effort} --task-class ${session.taskClass} --allow-interactive ...`,
				);

			case "grok": {
				const check = validateCloudModelAndEffort(
					"grok",
					session.model,
					session.effort,
					session.taskClass,
				);
				if (!check.ok) {
					throw new CloudAcpError(
						ERR_INVALID_PARAMS,
						check.reason ?? "invalid",
					);
				}
				throw new CloudAcpError(
					ERR_INTERNAL,
					`Grok Build Cloud policy validated (${session.model} / ${session.taskClass}), but installed 'grok' CLI has no non-interactive hosted cloud launcher yet.`,
				);
			}
		}
	}

	async #handleSlashCommand(
		session: AcpSessionRecord,
		text: string,
	): Promise<boolean> {
		const trimmed = text.trim();
		if (trimmed === "/accept" || trimmed === "/archive") {
			if (!session.lastRunId) {
				this.#emitText(
					session.sessionId,
					"No cloud run has completed in this session yet; nothing to archive.\n",
				);
				return true;
			}
			const result = await this.#archiveRun(session.lastRunId, session.cwd);
			session.archived = true;
			session.updatedAt = nowUtcIso();
			await this.#saveSession(session);
			const summary = [
				`Accepted and archived cloud run \`${result.runId}\` (${result.provider}).`,
				`- Provider archive: \`${result.providerArchiveStatus}\` (${result.providerArchiveDetail})`,
				`- Ephemeral branch deleted: \`${result.ephemeralBranchDeleted}\``,
				...(result.viewUrl ? [`- Provider URL: ${result.viewUrl}`] : []),
			].join("\n");
			this.#emitText(session.sessionId, `${summary}\n`);
			return true;
		}

		if (trimmed === "/status") {
			const lines = [
				`Cloud ACP session \`${session.sessionId}\` (${
					providerTitle(session.provider)
				})`,
				`- Model: \`${session.model}\` | Effort: \`${session.effort}\` | Task class: \`${session.taskClass}\` | Auto-archive: \`${session.autoArchive}\``,
				`- Remote session: \`${
					session.remoteSessionId ?? "none"
				}\` | Last run: \`${session.lastRunId ?? "none"}\` | Archived: \`${
					Boolean(session.archived)
				}\``,
			].join("\n");
			this.#emitText(session.sessionId, `${lines}\n`);
			return true;
		}

		if (trimmed.startsWith("/env ")) {
			const id = trimmed.slice(5).trim();
			if (!id) {
				this.#emitText(
					session.sessionId,
					"Usage: /env <environment-or-project-id>\n",
				);
				return true;
			}
			session.envId = id;
			session.updatedAt = nowUtcIso();
			await this.#saveSession(session);
			await setEnvBinding(this.#stateDir, {
				provider: this.#provider,
				repo: session.cwd,
				envId: this.#provider === "agy" ? "" : id,
				projectId: this.#provider === "agy" ? id : "",
				note: "saved via /env in cloud ACP",
			});
			this.#emitText(
				session.sessionId,
				`Updated cloud environment/project ID to \`${id}\`.\n`,
			);
			return true;
		}

		return false;
	}

	/** Handle a single incoming JSON-RPC request or notification. */
	async handleMessage(msg: JsonRpcRequest): Promise<void> {
		const hasId = msg.id !== undefined && msg.id !== null;
		const reply = (result: unknown) => {
			if (hasId) {
				this.#send({ jsonrpc: "2.0", id: msg.id, result });
			}
		};
		const fail = (code: number, message: string) => {
			if (hasId) {
				this.#send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
			}
		};

		try {
			const params = msg.params ?? {};
			switch (msg.method) {
				case "initialize": {
					reply({
						protocolVersion: ACP_PROTOCOL_VERSION,
						agentInfo: {
							name: "dot-cloud-acp",
							title: providerTitle(this.#provider),
							version: this.#version,
						},
						agentCapabilities: {
							loadSession: true,
							sessionCapabilities: { list: {}, resume: {} },
						},
						authMethods: [],
					});
					return;
				}

				case "session/new": {
					const cwd = String(params.cwd ?? "");
					if (!cwd || !isAbsolute(cwd)) {
						throw new CloudAcpError(
							ERR_INVALID_PARAMS,
							"Expected an absolute workspace path in params.cwd",
						);
					}
					const defaultTaskClass: CloudTaskClass = "general";
					const model = defaultModelFor(this.#provider, defaultTaskClass);
					const effort = defaultEffortFor(
						this.#provider,
						model,
						defaultTaskClass,
					);
					const now = nowUtcIso();
					const session: AcpSessionRecord = {
						sessionId: `cld_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
						provider: this.#provider,
						cwd: resolve(cwd),
						title: `${providerTitle(this.#provider)}`,
						model,
						effort,
						taskClass: defaultTaskClass,
						autoArchive: "eval",
						envId: "",
						transcript: [],
						createdAt: now,
						updatedAt: now,
					};
					await this.#saveSession(session);
					const configOptions = await this.#buildConfigOptions(session);
					reply({ sessionId: session.sessionId, configOptions });
					return;
				}

				case "session/list": {
					const cwd = typeof params.cwd === "string" && params.cwd
						? resolve(params.cwd)
						: undefined;
					const sessions = await this.#listSessions(cwd);
					reply({
						sessions: sessions.map((s) => ({
							sessionId: s.sessionId,
							cwd: s.cwd,
							title: s.title,
							updatedAt: s.updatedAt,
						})),
					});
					return;
				}

				case "session/load":
				case "session/resume": {
					const sessionId = String(params.sessionId ?? "");
					const cwd = String(params.cwd ?? "");
					const session = await this.#loadSession(sessionId);
					if (cwd && resolve(cwd) !== session.cwd) {
						throw new CloudAcpError(
							ERR_INVALID_PARAMS,
							"Session belongs to a different workspace",
						);
					}
					if (msg.method === "session/load") {
						for (const item of session.transcript) {
							this.#emitUpdate(session.sessionId, {
								sessionUpdate: item.role === "user"
									? "user_message_chunk"
									: "agent_message_chunk",
								content: { type: "text", text: item.text },
							});
						}
					}
					const configOptions = await this.#buildConfigOptions(session);
					reply({ configOptions });
					return;
				}

				case "session/set_config_option": {
					const sessionId = String(params.sessionId ?? "");
					const configId = String(params.configId ?? "");
					const value = String(params.value ?? "");
					const session = await this.#loadSession(sessionId);

					if (configId === "model") {
						const check = validateCloudModelAndEffort(
							this.#provider,
							value,
							session.effort,
							session.taskClass,
						);
						if (!check.ok) {
							throw new CloudAcpError(
								ERR_INVALID_PARAMS,
								check.reason ?? "Invalid model",
							);
						}
						session.model = value;
					} else if (configId === "thought_level" || configId === "effort") {
						if (!isCloudEffort(value)) {
							throw new CloudAcpError(
								ERR_INVALID_PARAMS,
								`Invalid effort '${value}'`,
							);
						}
						const check = validateCloudModelAndEffort(
							this.#provider,
							session.model,
							value,
							session.taskClass,
						);
						if (!check.ok) {
							throw new CloudAcpError(
								ERR_INVALID_PARAMS,
								check.reason ?? "Invalid effort",
							);
						}
						session.effort = value;
					} else if (configId === "task_class") {
						if (!isCloudTaskClass(value)) {
							throw new CloudAcpError(
								ERR_INVALID_PARAMS,
								`Invalid task_class '${value}'`,
							);
						}
						session.taskClass = value;
						// Apply preferred default for Antigravity performance/security when user switches task class.
						if (
							this.#provider === "agy" &&
							(value === "performance" || value === "security") &&
							session.model === "gemini-4-neon"
						) {
							session.effort = "xhigh";
						}
					} else if (configId === "auto_archive") {
						if (value !== "eval" && value !== "always" && value !== "manual") {
							throw new CloudAcpError(
								ERR_INVALID_PARAMS,
								`Invalid auto_archive '${value}'`,
							);
						}
						session.autoArchive = value;
					} else if (configId === "environment") {
						session.envId = value === "auto" ? "" : value;
					} else {
						throw new CloudAcpError(
							ERR_INVALID_PARAMS,
							`Unknown config option '${configId}'`,
						);
					}

					session.updatedAt = nowUtcIso();
					await this.#saveSession(session);
					const configOptions = await this.#buildConfigOptions(session);
					reply({ configOptions });
					return;
				}

				case "session/prompt": {
					const sessionId = String(params.sessionId ?? "");
					if (this.#active.has(sessionId)) {
						throw new CloudAcpError(
							ERR_INVALID_PARAMS,
							"This session already has a prompt in progress",
						);
					}
					const promptBlocks = Array.isArray(params.prompt)
						? params.prompt
						: [];
					const promptText = promptBlocks
						.filter(
							(b): b is { type: "text"; text: string } =>
								Boolean(
									b &&
										typeof b === "object" &&
										(b as Record<string, unknown>).type === "text" &&
										typeof (b as Record<string, unknown>).text === "string",
								),
						)
						.map((b) => b.text)
						.join("\n")
						.trim();
					if (!promptText) {
						throw new CloudAcpError(
							ERR_INVALID_PARAMS,
							"Expected a non-empty text prompt",
						);
					}

					const session = await this.#loadSession(sessionId);
					if (await this.#handleSlashCommand(session, promptText)) {
						reply({ stopReason: "end_turn" });
						return;
					}

					const controller = new AbortController();
					this.#active.set(sessionId, controller);
					const emittedChunks: string[] = [];

					try {
						const callbacks: CloudProgressCallbacks = {
							onStatus: (statusMsg) => {
								this.#emitUpdate(sessionId, {
									sessionUpdate: "agent_thought_chunk",
									content: { type: "text", text: `${statusMsg}\n` },
								});
							},
							onThought: (thought) => {
								this.#emitUpdate(sessionId, {
									sessionUpdate: "agent_thought_chunk",
									content: { type: "text", text: `${thought}\n` },
								});
							},
							onText: (chunk) => {
								emittedChunks.push(chunk);
								this.#emitText(sessionId, chunk);
							},
							onToolCall: (call) => {
								this.#emitUpdate(sessionId, {
									sessionUpdate: call.status === "in_progress"
										? "tool_call"
										: "tool_call_update",
									toolCallId: call.id,
									title: call.title,
									kind: call.kind,
									status: call.status,
									...(call.output
										? {
											content: [
												{
													type: "content",
													content: { type: "text", text: call.output },
												},
											],
										}
										: {}),
								});
							},
						};

						const record = await this.#executeTurn(
							session,
							promptText,
							callbacks,
							controller.signal,
						);

						session.remoteSessionId = record.session_id ||
							session.remoteSessionId;
						session.lastRunId = record.run_id;
						session.title = sessionTitleFor(session.cwd, record.run_id);

						const shouldAutoArchive = record.status === "completed" &&
							(session.autoArchive === "always" ||
								(session.autoArchive === "eval" &&
									(session.taskClass === "eval" ||
										session.taskClass === "setup")));

						let archiveNote = "";
						if (shouldAutoArchive) {
							const archived = await this.#archiveRun(
								record.run_id,
								session.cwd,
							);
							session.archived = true;
							archiveNote =
								`\nAuto-archived: \`${archived.providerArchiveStatus}\` (${archived.providerArchiveDetail}); ephemeral_branch_deleted=\`${archived.ephemeralBranchDeleted}\``;
						}

						const footer = `\n${
							formatCloudResultBlock(record)
						}${archiveNote}\n`;
						emittedChunks.push(footer);
						this.#emitText(sessionId, footer);

						session.transcript.push(
							{ role: "user", text: promptText },
							{ role: "assistant", text: emittedChunks.join("") },
						);
						session.updatedAt = nowUtcIso();
						await this.#saveSession(session);
						reply({ stopReason: "end_turn" });
					} catch (error) {
						if (controller.signal.aborted) {
							reply({ stopReason: "cancelled" });
							return;
						}
						throw error;
					} finally {
						this.#active.delete(sessionId);
					}
					return;
				}

				case "session/cancel": {
					const sessionId = String(params.sessionId ?? "");
					this.#active.get(sessionId)?.abort();
					return;
				}

				default:
					if (hasId) {
						fail(ERR_METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
					}
			}
		} catch (error) {
			if (error instanceof CloudAcpError) {
				fail(error.code, error.message);
				return;
			}
			fail(
				ERR_INTERNAL,
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	cancelAll(): void {
		for (const controller of this.#active.values()) {
			controller.abort();
		}
	}
}

/** Run the NDJSON ACP stdio loop until stdin closes. */
export async function runCloudAcpStdio(
	provider: CloudProvider,
	version: string,
): Promise<void> {
	const server = new CloudAcpServer({
		provider,
		version,
		send: (msg) => {
			process.stdout.write(`${JSON.stringify(msg)}\n`);
		},
	});

	let buffer = "";
	const pending: Promise<void>[] = [];

	for await (const chunk of process.stdin) {
		buffer += String(chunk);
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let parsed: JsonRpcRequest;
			try {
				parsed = JSON.parse(trimmed) as JsonRpcRequest;
			} catch {
				continue;
			}
			pending.push(server.handleMessage(parsed));
		}
	}

	await Promise.allSettled(pending);
	server.cancelAll();
}

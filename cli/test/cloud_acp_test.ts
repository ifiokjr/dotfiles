import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ACP_PROTOCOL_VERSION,
	CloudAcpServer,
	type JsonRpcMessage,
} from "../lib/cloud_acp.ts";
import type { CloudRunRecord } from "../lib/cloud_runtime.ts";

function fakeRunRecord(
	overrides: Partial<CloudRunRecord> = {},
): CloudRunRecord {
	return {
		run_id: "20270102T120000Z-codex-12345678",
		scope: "codex__repo-free__none-12345678",
		provider: "codex",
		model: "gpt-6.3-astra",
		effort: "low",
		task_class: "eval",
		mode: "stream-json",
		repo: "repo-free",
		branch: "none",
		base_sha: "0".repeat(40),
		status: "completed",
		exit_code: 0,
		session_id: "thr_acp_test_1",
		view_url: "",
		retrieve_cmd: "codex resume --cloud thr_acp_test_1",
		log_path: "/tmp/test.log",
		result_path: "/tmp/test.json",
		output_excerpt: "Linux ACP_OK",
		updated_at: "2027-01-02T12:00:05Z",
		...overrides,
	};
}

function getReply(sent: JsonRpcMessage[], id: number): JsonRpcMessage {
	const msg = sent.find((m) => m.id === id);
	if (!msg) throw new Error(`Missing JSON-RPC reply for id=${id}`);
	return msg;
}

describe("cloud_acp", () => {
	test("full ACP lifecycle: initialize, session/new, config options, prompt streaming, auto-archive, slash commands, load/resume/list", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dot-cloud-acp-"));
		try {
			const sent: JsonRpcMessage[] = [];
			const archivedIds: string[] = [];

			const server = new CloudAcpServer({
				provider: "codex",
				version: "0.1.0",
				stateDir: dir,
				cachesDir: dir,
				send: (msg) => sent.push(msg),
				executeProviderTurn: async (session, prompt, callbacks) => {
					callbacks.onStatus?.("Launching Codex Cloud...");
					callbacks.onThought?.("Inspecting environment");
					callbacks.onToolCall?.({
						id: "tc1",
						title: "uname -s",
						kind: "execute",
						status: "in_progress",
					});
					callbacks.onToolCall?.({
						id: "tc1",
						title: "uname -s",
						kind: "execute",
						status: "completed",
						output: "Linux",
					});
					callbacks.onText?.(`Echo: ${prompt}`);
					return fakeRunRecord({
						model: session.model,
						effort: session.effort,
						task_class: session.taskClass,
					});
				},
				archiveRun: async (runId) => {
					archivedIds.push(runId);
					return {
						runId,
						provider: "codex",
						sessionId: "thr_acp_test_1",
						archivedLocally: true,
						providerArchiveStatus: "archived",
						providerArchiveDetail: "archived via codex archive",
						ephemeralBranchDeleted: false,
						viewUrl: "https://example.invalid/session",
					};
				},
			});

			// 1. initialize
			await server.handleMessage({ id: 1, method: "initialize", params: {} });
			const initResult = getReply(sent, 1).result as {
				protocolVersion: number;
			};
			expect(initResult.protocolVersion).toBe(ACP_PROTOCOL_VERSION);

			// 2. session/new rejects relative cwd, accepts absolute cwd
			await server.handleMessage({
				id: 2,
				method: "session/new",
				params: { cwd: "relative/path" },
			});
			expect(getReply(sent, 2).error?.code).toBe(-32602);

			await server.handleMessage({
				id: 3,
				method: "session/new",
				params: { cwd: dir },
			});
			const newRes = getReply(sent, 3).result as {
				sessionId: string;
				configOptions: Array<{ id: string; currentValue: string }>;
			};
			expect(newRes.sessionId).toMatch(/^cld_/);
			const sessionId = newRes.sessionId;
			expect(newRes.configOptions.map((o) => o.id)).toEqual([
				"model",
				"thought_level",
				"task_class",
				"auto_archive",
			]);

			// 3. session/set_config_option validates model, effort (supports xhigh!), task_class, auto_archive, environment
			await server.handleMessage({
				id: 4,
				method: "session/set_config_option",
				params: { sessionId, configId: "thought_level", value: "xhigh" },
			});
			expect(getReply(sent, 4).error).toBeUndefined();

			await server.handleMessage({
				id: 5,
				method: "session/set_config_option",
				params: { sessionId, configId: "model", value: "gpt-6.1-terra" },
			});
			expect(getReply(sent, 5).error?.code).toBe(-32602);

			await server.handleMessage({
				id: 6,
				method: "session/set_config_option",
				params: { sessionId, configId: "auto_archive", value: "manual" },
			});
			expect(getReply(sent, 6).error).toBeUndefined();

			await server.handleMessage({
				id: 61,
				method: "session/set_config_option",
				params: { sessionId, configId: "thought_level", value: "ultra" },
			});
			expect(getReply(sent, 61).error?.code).toBe(-32602);

			await server.handleMessage({
				id: 62,
				method: "session/set_config_option",
				params: { sessionId, configId: "task_class", value: "bogus" },
			});
			expect(getReply(sent, 62).error?.code).toBe(-32602);

			await server.handleMessage({
				id: 63,
				method: "session/set_config_option",
				params: { sessionId, configId: "auto_archive", value: "never" },
			});
			expect(getReply(sent, 63).error?.code).toBe(-32602);

			await server.handleMessage({
				id: 64,
				method: "session/set_config_option",
				params: { sessionId, configId: "unknown_opt", value: "x" },
			});
			expect(getReply(sent, 64).error?.code).toBe(-32602);

			// 4. slash commands before any run: /accept, /status, /env
			await server.handleMessage({
				id: 65,
				method: "session/prompt",
				params: { sessionId, prompt: [{ type: "text", text: "/accept" }] },
			});
			expect(getReply(sent, 65).error).toBeUndefined();

			await server.handleMessage({
				id: 7,
				method: "session/prompt",
				params: { sessionId, prompt: [{ type: "text", text: "/status" }] },
			});
			expect(
				(getReply(sent, 7).result as { stopReason: string }).stopReason,
			).toBe("end_turn");

			await server.handleMessage({
				id: 8,
				method: "session/prompt",
				params: { sessionId, prompt: [{ type: "text", text: "/env env-xyz" }] },
			});
			expect(getReply(sent, 8).error).toBeUndefined();

			await server.handleMessage({
				id: 81,
				method: "session/set_config_option",
				params: { sessionId, configId: "environment", value: "auto" },
			});
			expect(getReply(sent, 81).error).toBeUndefined();

			// Empty prompt rejected
			await server.handleMessage({
				id: 82,
				method: "session/prompt",
				params: { sessionId, prompt: [{ type: "text", text: "   " }] },
			});
			expect(getReply(sent, 82).error?.code).toBe(-32602);

			// 5. real prompt streams thoughts, tool_call, tool_call_update, and result JSON
			await server.handleMessage({
				id: 9,
				method: "session/prompt",
				params: {
					sessionId,
					prompt: [{ type: "text", text: "Check Linux kernel" }],
				},
			});
			expect(
				(getReply(sent, 9).result as { stopReason: string }).stopReason,
			).toBe("end_turn");
			const updates = sent.filter((m) => m.method === "session/update");
			expect(
				updates.some(
					(u) =>
						(u.params?.update as { sessionUpdate?: string })?.sessionUpdate ===
							"tool_call",
				),
			).toBe(true);
			expect(
				updates.some((u) =>
					String(
						(u.params?.update as { content?: { text?: string } })?.content
							?.text ?? "",
					).includes("PROVIDER_CLOUD_RESULT_JSON")
				),
			).toBe(true);

			// 6. session/list shows active session, session/load & session/resume work, workspace mismatch rejected
			await server.handleMessage({
				id: 10,
				method: "session/list",
				params: { cwd: dir },
			});
			expect(
				(
					getReply(sent, 10).result as {
						sessions: Array<{ sessionId: string }>;
					}
				).sessions.length,
			).toBe(1);

			await server.handleMessage({
				id: 11,
				method: "session/load",
				params: { sessionId, cwd: dir },
			});
			expect(getReply(sent, 11).error).toBeUndefined();

			await server.handleMessage({
				id: 111,
				method: "session/resume",
				params: { sessionId, cwd: dir },
			});
			expect(getReply(sent, 111).error).toBeUndefined();

			await server.handleMessage({
				id: 112,
				method: "session/load",
				params: { sessionId, cwd: "/tmp/other-workspace" },
			});
			expect(getReply(sent, 112).error?.code).toBe(-32602);

			await server.handleMessage({
				id: 113,
				method: "session/load",
				params: { sessionId: "../escape", cwd: dir },
			});
			expect(getReply(sent, 113).error?.code).toBe(-32602);

			await server.handleMessage({
				id: 114,
				method: "session/load",
				params: { sessionId: "cld_missing", cwd: dir },
			});
			expect(getReply(sent, 114).error?.code).toBe(-32602);

			// 7. /accept archives the cloud thread and removes it from active session/list!
			await server.handleMessage({
				id: 12,
				method: "session/prompt",
				params: { sessionId, prompt: [{ type: "text", text: "/accept" }] },
			});
			expect(archivedIds).toEqual(["20270102T120000Z-codex-12345678"]);

			await server.handleMessage({
				id: 13,
				method: "session/list",
				params: { cwd: dir },
			});
			expect(
				(
					getReply(sent, 13).result as {
						sessions: Array<{ sessionId: string }>;
					}
				).sessions.length,
			).toBe(0);

			// 8. unknown method returns -32601
			await server.handleMessage({ id: 14, method: "nope/unknown" });
			expect(getReply(sent, 14).error?.code).toBe(-32601);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("auto-archives eval runs, sets Neon xhigh on security, and handles default agy/grok fail-closed + cancellation", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dot-cloud-acp-agy-"));
		try {
			const sent: JsonRpcMessage[] = [];
			let archiveCalls = 0;

			const server = new CloudAcpServer({
				provider: "agy",
				version: "0.1.0",
				stateDir: dir,
				cachesDir: dir,
				send: (msg) => sent.push(msg),
				executeProviderTurn: async (session) =>
					fakeRunRecord({
						provider: "agy",
						model: session.model,
						effort: session.effort,
						task_class: session.taskClass,
					}),
				archiveRun: async (runId) => {
					archiveCalls++;
					return {
						runId,
						provider: "agy",
						sessionId: "conv-1",
						archivedLocally: true,
						providerArchiveStatus: "archived",
						providerArchiveDetail: "cleaned",
						ephemeralBranchDeleted: false,
						viewUrl: "",
					};
				},
			});

			await server.handleMessage({
				id: 1,
				method: "session/new",
				params: { cwd: dir },
			});
			const sessionId = (getReply(sent, 1).result as { sessionId: string })
				.sessionId;

			// Switching task_class to security automatically defaults Neon to xhigh
			await server.handleMessage({
				id: 2,
				method: "session/set_config_option",
				params: { sessionId, configId: "task_class", value: "security" },
			});
			const opts2 = (
				getReply(sent, 2).result as {
					configOptions: Array<{ id: string; currentValue: string }>;
				}
			).configOptions;
			expect(opts2.find((o) => o.id === "thought_level")?.currentValue).toBe(
				"xhigh",
			);

			// Switching to Carbon & eval triggers automatic archive on turn completion
			await server.handleMessage({
				id: 3,
				method: "session/set_config_option",
				params: { sessionId, configId: "model", value: "gemini-4-carbon" },
			});
			await server.handleMessage({
				id: 4,
				method: "session/set_config_option",
				params: { sessionId, configId: "task_class", value: "eval" },
			});
			await server.handleMessage({
				id: 5,
				method: "session/prompt",
				params: {
					sessionId,
					prompt: [{ type: "text", text: "Run eval suite" }],
				},
			});
			expect(archiveCalls).toBe(1);

			// Default execution paths for agy and grok report clear fail-closed errors
			const agySent: JsonRpcMessage[] = [];
			const agyDefault = new CloudAcpServer({
				provider: "agy",
				version: "0.1.0",
				stateDir: dir,
				cachesDir: dir,
				send: (msg) => agySent.push(msg),
			});
			await agyDefault.handleMessage({
				id: 1,
				method: "session/new",
				params: { cwd: dir },
			});
			const agySid = (getReply(agySent, 1).result as { sessionId: string })
				.sessionId;
			await agyDefault.handleMessage({
				id: 2,
				method: "session/prompt",
				params: {
					sessionId: agySid,
					prompt: [{ type: "text", text: "Run check" }],
				},
			});
			expect(getReply(agySent, 2).error?.message).toContain(
				"does not support non-interactive",
			);

			const grokSent: JsonRpcMessage[] = [];
			const grokDefault = new CloudAcpServer({
				provider: "grok",
				version: "0.1.0",
				stateDir: dir,
				cachesDir: dir,
				send: (msg) => grokSent.push(msg),
			});
			await grokDefault.handleMessage({
				id: 1,
				method: "session/new",
				params: { cwd: dir },
			});
			const grokSid = (getReply(grokSent, 1).result as { sessionId: string })
				.sessionId;
			await grokDefault.handleMessage({
				id: 2,
				method: "session/prompt",
				params: {
					sessionId: grokSid,
					prompt: [{ type: "text", text: "Run check" }],
				},
			});
			expect(getReply(grokSent, 2).error?.message).toContain(
				"Grok Build Cloud policy validated",
			);

			// In-flight cancellation returns stopReason: "cancelled"
			const cancelSent: JsonRpcMessage[] = [];
			const cancelServer = new CloudAcpServer({
				provider: "codex",
				version: "0.1.0",
				stateDir: dir,
				cachesDir: dir,
				send: (msg) => cancelSent.push(msg),
				executeProviderTurn: async (_s, _p, _cb, signal) =>
					await new Promise<CloudRunRecord>((_resolve, reject) => {
						signal.addEventListener(
							"abort",
							() => reject(new Error("aborted")),
						);
					}),
			});
			await cancelServer.handleMessage({
				id: 1,
				method: "session/new",
				params: { cwd: dir },
			});
			const cSid = (getReply(cancelSent, 1).result as { sessionId: string })
				.sessionId;
			const promptPromise = cancelServer.handleMessage({
				id: 2,
				method: "session/prompt",
				params: {
					sessionId: cSid,
					prompt: [{ type: "text", text: "Long task" }],
				},
			});
			await new Promise((r) => setTimeout(r, 10));
			// Concurrent prompt while active is rejected
			await cancelServer.handleMessage({
				id: 3,
				method: "session/prompt",
				params: {
					sessionId: cSid,
					prompt: [{ type: "text", text: "Second task" }],
				},
			});
			expect(getReply(cancelSent, 3).error?.code).toBe(-32602);
			await cancelServer.handleMessage({
				method: "session/cancel",
				params: { sessionId: cSid },
			});
			await promptPromise;
			expect(
				(getReply(cancelSent, 2).result as { stopReason: string }).stopReason,
			).toBe("cancelled");
			cancelServer.cancelAll();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

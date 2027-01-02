import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	baseModelsForProvider,
	defaultEffortFor,
	defaultModelFor,
	discoverProviderModels,
	dotProviderKeyFor,
	isBannedCloudModel,
	isCloudEffort,
	isCloudProvider,
	isCloudTaskClass,
	isOpenWeightModel,
	isSuperCheapSetupModel,
	listCloudTiers,
	pickCloudCandidate,
	validateCloudModelAndEffort,
	validateCloudPromptPrivacy,
} from "../lib/cloud_policy.ts";
import type { ProviderUsageSnapshot } from "../lib/models.ts";

function makeSnapshot(
	instanceId: string,
	usedPercent: number,
	opts: { enabled?: boolean; status?: string; windowId?: string } = {},
): ProviderUsageSnapshot {
	return {
		instanceId,
		displayName: instanceId,
		enabled: opts.enabled ?? true,
		status: opts.status ?? "ready",
		checkedAt: "2027-01-02T10:00:00Z",
		usageCheckedAt: "2027-01-02T10:00:00Z",
		stale: false,
		windows: [
			{
				id: opts.windowId ?? "primary",
				label: opts.windowId ?? "primary",
				kind: "rolling",
				rawUsedPercent: usedPercent,
				effectiveUsedPercent: usedPercent,
				resetsAt: "2027-01-03T00:00:00Z",
				hasReset: false,
				windowDurationMins: 300,
			},
		],
	};
}

describe("cloud_policy", () => {
	test("type guards and provider key helpers", () => {
		expect(isCloudProvider("codex")).toBe(true);
		expect(isCloudProvider("grok")).toBe(true);
		expect(isCloudProvider("unknown")).toBe(false);
		expect(isCloudTaskClass("performance")).toBe(true);
		expect(isCloudTaskClass("bogus")).toBe(false);
		expect(isCloudEffort("xhigh")).toBe(true);
		expect(isCloudEffort("max")).toBe(false);
		expect(dotProviderKeyFor("codex")).toBe("codex");
		expect(dotProviderKeyFor("claude")).toBe("claudeAgent");
		expect(dotProviderKeyFor("agy")).toBe("antigravity");
		expect(dotProviderKeyFor("grok")).toBe("cursor");
	});

	test("enforces global bans, open-weight classifier, and cheap setup models", () => {
		expect(isBannedCloudModel("")).not.toBeNull();
		expect(isBannedCloudModel("opencode-go/deepseek-v4-pro")).not.toBeNull();
		expect(isBannedCloudModel("zai-coding-plan/glm-5.4")).not.toBeNull();
		expect(isBannedCloudModel("claude-fable-5-2")).not.toBeNull();
		expect(isBannedCloudModel("grok-5-fast")).not.toBeNull();
		expect(isBannedCloudModel("deepseek-v4.1-flash-fast")).not.toBeNull();
		expect(isBannedCloudModel("gpt-6.3-astra")).toBeNull();

		expect(isOpenWeightModel("deepseek-v4.1-flash")).toBe(true);
		expect(isOpenWeightModel("deepseek-v41-flash-1017")).toBe(true);
		expect(isOpenWeightModel("kimi-k3")).toBe(true);
		expect(isOpenWeightModel("qwen-3-coder")).toBe(true);
		expect(isOpenWeightModel("llama-4-scout")).toBe(true);
		expect(isOpenWeightModel("opencode-go/deepseek-v4.1-flash")).toBe(true);
		expect(isOpenWeightModel("deepseek-v4-pro")).toBe(false);
		expect(isOpenWeightModel("claude-opus-5-6")).toBe(false);

		expect(isSuperCheapSetupModel("gpt-5.4-nano")).toBe(true);
		expect(isSuperCheapSetupModel("gemini-3-flash")).toBe(true);
		expect(isSuperCheapSetupModel("gpt-6.3-astra")).toBe(false);
	});

	test("defaults match per-provider rules including Neon xhigh preference for perf/security", () => {
		expect(defaultModelFor("codex", "general")).toBe("gpt-6.3-astra");
		expect(defaultModelFor("claude", "performance")).toBe("claude-opus-5-6");
		expect(defaultModelFor("claude", "general")).toBe("claude-sonnet-5-6");
		expect(defaultModelFor("agy", "eval")).toBe("gemini-helium");
		expect(defaultModelFor("agy", "security")).toBe("gemini-4-neon");
		expect(defaultModelFor("grok", "eval")).toBe("deepseek-v4.1-flash");
		expect(defaultModelFor("grok", "setup")).toBe("gpt-5.4-nano");
		expect(defaultModelFor("grok", "general")).toBe("grok-5");

		expect(defaultEffortFor("agy", "gemini-4-neon", "performance")).toBe(
			"xhigh",
		);
		expect(defaultEffortFor("agy", "gemini-4-neon", "security")).toBe("xhigh");
		expect(defaultEffortFor("agy", "gemini-4-neon", "general")).toBe("medium");
		expect(defaultEffortFor("agy", "gemini-4-neon", "eval")).toBe("low");
		expect(defaultEffortFor("agy", "gemini-helium", "eval")).toBe("medium");
		expect(defaultEffortFor("agy", "gemini-4-carbon", "performance")).toBe(
			"high",
		);
		expect(defaultEffortFor("agy", "gemini-4-carbon", "general")).toBe(
			"medium",
		);
		expect(defaultEffortFor("codex", "gpt-6.3-astra", "eval")).toBe("low");
		expect(defaultEffortFor("codex", "gpt-6.3-astra", "security")).toBe("high");
		expect(defaultEffortFor("codex", "gpt-6.3-astra", "general")).toBe(
			"medium",
		);
		expect(defaultEffortFor("claude", "claude-opus-5-6", "general")).toBe(
			"high",
		);
		expect(defaultEffortFor("claude", "claude-sonnet-5-6", "general")).toBe(
			"medium",
		);
		expect(defaultEffortFor("claude", "claude-sonnet-5-6", "setup")).toBe(
			"low",
		);
		expect(defaultEffortFor("grok", "grok-5", "general")).toBe("high");
		expect(defaultEffortFor("grok", "deepseek-v4.1-flash", "eval")).toBe("low");
	});

	test("validates Codex (including xhigh), Claude, Antigravity (Carbon + ungated xhigh + future models), and Grok (Grok 5 + open models + setup cheap)", () => {
		// Codex
		expect(
			validateCloudModelAndEffort("codex", "gpt-6.3-astra", "xhigh", "general")
				.ok,
		).toBe(true);
		expect(
			validateCloudModelAndEffort("codex", "gpt-6.1-terra", "high", "general")
				.ok,
		).toBe(false);
		expect(
			validateCloudModelAndEffort("codex", "gpt-6.3-astra", "max", "general")
				.ok,
		).toBe(false);

		// Claude
		expect(
			validateCloudModelAndEffort(
				"claude",
				"claude-opus-5-6",
				"xhigh",
				"general",
			).ok,
		).toBe(true);
		expect(
			validateCloudModelAndEffort(
				"claude",
				"claude-sonnet-5-6",
				"medium",
				"general",
			).ok,
		).toBe(true);
		expect(
			validateCloudModelAndEffort(
				"claude",
				"claude-haiku-5-5",
				"low",
				"general",
			).ok,
		).toBe(false);

		// Antigravity: ungated xhigh, Carbon, Helium, and future gemini-* releases
		expect(
			validateCloudModelAndEffort(
				"agy",
				"gemini-4-neon",
				"xhigh",
				"general",
			).ok,
		).toBe(true);
		expect(
			validateCloudModelAndEffort(
				"agy",
				"gemini-4-carbon",
				"high",
				"general",
			).ok,
		).toBe(true);
		expect(
			validateCloudModelAndEffort(
				"agy",
				"gemini-4-carbon",
				"xhigh",
				"general",
			).ok,
		).toBe(false);
		expect(
			validateCloudModelAndEffort(
				"agy",
				"gemini-5-nova",
				"medium",
				"general",
			).ok,
		).toBe(true);
		expect(
			validateCloudModelAndEffort("agy", "claude-opus-5-5", "medium", "general")
				.ok,
		).toBe(false);

		// Grok: Grok 5, open-weight models, cheap setup models; rejects grok-4.7, fast, closed 3p frontier, deepseek-v4-pro
		expect(
			validateCloudModelAndEffort("grok", "grok-5", "high", "general").ok,
		).toBe(true);
		expect(
			validateCloudModelAndEffort(
				"grok",
				"deepseek-v4.1-flash",
				"medium",
				"general",
			).ok,
		).toBe(true);
		expect(
			validateCloudModelAndEffort("grok", "kimi-k3", "high", "general").ok,
		).toBe(true);
		expect(
			validateCloudModelAndEffort("grok", "gpt-5.4-nano", "low", "setup").ok,
		).toBe(true);
		expect(
			validateCloudModelAndEffort("grok", "gpt-5.4-nano", "low", "general").ok,
		).toBe(false);
		expect(
			validateCloudModelAndEffort("grok", "grok-4.7", "high", "general").ok,
		).toBe(false);
		expect(
			validateCloudModelAndEffort("grok", "grok-5-fast", "high", "general").ok,
		).toBe(false);
		expect(
			validateCloudModelAndEffort("grok", "claude-opus-5-6", "high", "general")
				.ok,
		).toBe(false);
		expect(
			validateCloudModelAndEffort("grok", "deepseek-v4-pro", "high", "eval").ok,
		).toBe(false);

		// Invalid task class
		expect(
			validateCloudModelAndEffort("codex", "gpt-6.3-astra", "low", "invalid")
				.ok,
		).toBe(false);
	});

	test("privacy gate rejects secrets, local paths, emails, handle, and leading dash", () => {
		expect(validateCloudPromptPrivacy("Run cargo test and report output.").ok)
			.toBe(true);
		expect(validateCloudPromptPrivacy("   ").ok).toBe(false);
		expect(validateCloudPromptPrivacy("--dangerously-skip").ok).toBe(false);
		expect(validateCloudPromptPrivacy("Use op://vault/item/key").ok).toBe(
			false,
		);
		expect(
			validateCloudPromptPrivacy(["api", "_key", "=aaaaaaa"].join("")).ok,
		).toBe(false);
		expect(validateCloudPromptPrivacy("Read /Users/alice/notes.md").ok).toBe(
			false,
		);
		expect(validateCloudPromptPrivacy("Mail alice@example.com").ok).toBe(false);
		expect(validateCloudPromptPrivacy("For ifiokjr only").ok).toBe(false);
	});

	test("discoverProviderModels dynamically surfaces future Antigravity and Grok open models while filtering banned ones", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dot-cloud-policy-"));
		try {
			await writeFile(
				join(dir, "antigravity.json"),
				JSON.stringify({
					models: [
						{ slug: "gemini-4-neon", name: "Gemini Neon" },
						{ slug: "gemini-5-quantum", name: "Gemini 5 Quantum" },
						{ slug: "gemini-pro-orchestrator-neon", name: "Orchestrator" },
						{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
					],
				}),
			);
			await writeFile(
				join(dir, "cursor.json"),
				JSON.stringify({
					models: [
						{ slug: "grok-5.1", name: "Grok 5.1" },
						{ slug: "grok-4.7-build-fast", name: "Grok 4.7 Fast" },
						{ slug: "qwen-3-coder", name: "Qwen 3 Coder" },
						{ slug: "claude-opus-5-6", name: "Claude Opus 5.6" },
					],
				}),
			);

			const agyModels = await discoverProviderModels("agy", dir);
			expect(agyModels.map((m) => m.id)).toContain("gemini-4-carbon");
			expect(agyModels.map((m) => m.id)).toContain("gemini-5-quantum");
			expect(agyModels.map((m) => m.id)).not.toContain(
				"gemini-pro-orchestrator-neon",
			);
			expect(agyModels.map((m) => m.id)).not.toContain("claude-opus-5-5");

			const grokModels = await discoverProviderModels("grok", dir);
			expect(grokModels.map((m) => m.id)).toContain("grok-5.1");
			expect(grokModels.map((m) => m.id)).toContain("qwen-3-coder");
			expect(grokModels.map((m) => m.id)).not.toContain("grok-4.7-build-fast");
			expect(grokModels.map((m) => m.id)).not.toContain("claude-opus-5-6");

			// Codex & Claude return curated base lists
			expect(await discoverProviderModels("codex", dir)).toEqual(
				baseModelsForProvider("codex"),
			);
			expect(await discoverProviderModels("claude", dir)).toEqual(
				baseModelsForProvider("claude"),
			);
			expect(await discoverProviderModels("agy", "/nonexistent")).toEqual(
				baseModelsForProvider("agy"),
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("pickCloudCandidate prefers Neon xhigh for perf/security and routes around low/exhausted/excluded providers", () => {
		expect(listCloudTiers()).toContain("performance");
		expect(listCloudTiers()).toContain("security");
		expect(listCloudTiers()).toContain("eval");

		const healthy = new Map<string, ProviderUsageSnapshot>([
			[
				"antigravity",
				makeSnapshot("antigravity", 12, { windowId: "gemini-5h" }),
			],
			["codex", makeSnapshot("codex", 25)],
			["claudeAgent", makeSnapshot("claudeAgent", 30)],
		]);

		const perf = pickCloudCandidate("performance", healthy);
		expect(perf.selected?.candidate.acpProviderId).toBe("cloud-agy");
		expect(perf.selected?.candidate.model).toBe("gemini-4-neon");
		expect(perf.selected?.candidate.effort).toBe("xhigh");

		const sec = pickCloudCandidate("security", healthy);
		expect(sec.selected?.candidate.model).toBe("gemini-4-neon");
		expect(sec.selected?.candidate.effort).toBe("xhigh");

		const evalPick = pickCloudCandidate("eval", healthy);
		expect(evalPick.selected?.candidate.model).toBe("gemini-helium");

		// When antigravity is exhausted and codex is low, pick claudeAgent if ok; else low fallback.
		const stressed = new Map<string, ProviderUsageSnapshot>([
			[
				"antigravity",
				makeSnapshot("antigravity", 99, { windowId: "gemini-5h" }),
			],
			["codex", makeSnapshot("codex", 90)],
			["claudeAgent", makeSnapshot("claudeAgent", 40)],
		]);
		const perfFallback = pickCloudCandidate("performance", stressed);
		expect(perfFallback.selected?.candidate.acpProviderId).toBe("cloud-claude");

		// Exclude claude -> falls back to low codex
		const lowFallback = pickCloudCandidate("performance", stressed, [
			"claudeAgent",
		]);
		expect(lowFallback.selected?.candidate.acpProviderId).toBe("cloud-codex");
		expect(lowFallback.selected?.health).toBe("low");

		// Unknown snapshot & disabled provider paths
		const partial = new Map<string, ProviderUsageSnapshot>([
			["codex", makeSnapshot("codex", 10, { enabled: false })],
		]);
		const impl = pickCloudCandidate("implement", partial);
		expect(impl.selected?.health).toBe("unknown");

		expect(() => pickCloudCandidate("does-not-exist", healthy)).toThrow();
	});
});

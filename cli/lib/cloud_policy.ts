/**
 * Declarative cloud VM model, reasoning, privacy, and usage-aware routing policy.
 *
 * Shared by `dot cloud`, `dot cloud acp`, and `dot models pick --cloud`.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	CandidateHealth,
	ProviderUsageSnapshot,
	UsageWindowSnapshot,
} from "./models.ts";

export type CloudProvider = "codex" | "claude" | "agy" | "grok";
export type CloudTaskClass =
	| "general"
	| "performance"
	| "security"
	| "eval"
	| "setup";
export type CloudEffort = "low" | "medium" | "high" | "xhigh";

export interface CloudModelOption {
	id: string;
	name: string;
	description: string;
}

export interface PolicyValidation {
	ok: boolean;
	reason?: string;
}

export interface CloudPickCandidate {
	acpProviderId: string;
	provider: CloudProvider;
	dotProviderKey: string;
	model: string;
	effort: CloudEffort;
	taskClass: CloudTaskClass;
	note: string;
}

export interface CloudPickEvaluation {
	candidate: CloudPickCandidate;
	health: CandidateHealth;
	maxUsedPercent: number | null;
	bottleneck: UsageWindowSnapshot | null;
	reason: string;
}

export interface CloudPickResolution {
	tier: string;
	selected: CloudPickEvaluation | null;
	evaluations: CloudPickEvaluation[];
}

export const CLOUD_PROVIDERS: readonly CloudProvider[] = [
	"codex",
	"claude",
	"agy",
	"grok",
];

export const CLOUD_TASK_CLASSES: readonly CloudTaskClass[] = [
	"general",
	"performance",
	"security",
	"eval",
	"setup",
];

export const CLOUD_EFFORTS: readonly CloudEffort[] = [
	"low",
	"medium",
	"high",
	"xhigh",
];

const EXPLICIT_BANNED_MODELS = new Set([
	"gpt-6-astra",
	"gpt-6.2-astra",
	"gpt-5.6-cyber",
	"gpt-5.5-pro",
	"claude-fable-5-1",
	"claude-fable-5-2",
]);

const SUPER_CHEAP_SETUP_MODELS = new Set([
	"gpt-5.4-nano",
	"gemini-2.5-flash",
	"gemini-3-flash",
	"claude-haiku-5-5",
]);

const OPEN_WEIGHT_PREFIXES = [
	"deepseek-v4.1-flash",
	"deepseek-v41-flash",
	"deepseek-v",
	"deepseek-r",
	"kimi-",
	"qwen",
	"llama",
	"mistral",
	"devstral",
	"codestral",
	"gemma",
	"gpt-oss",
	"minimax-",
	"nemotron",
	"phi-",
	"glm-",
];

export function dotProviderKeyFor(provider: CloudProvider): string {
	switch (provider) {
		case "codex":
			return "codex";
		case "claude":
			return "claudeAgent";
		case "agy":
			return "antigravity";
		case "grok":
			return "cursor";
	}
}

export function isCloudProvider(value: string): value is CloudProvider {
	return (CLOUD_PROVIDERS as readonly string[]).includes(value);
}

export function isCloudTaskClass(value: string): value is CloudTaskClass {
	return (CLOUD_TASK_CLASSES as readonly string[]).includes(value);
}

export function isCloudEffort(value: string): value is CloudEffort {
	return (CLOUD_EFFORTS as readonly string[]).includes(value);
}

/** Check global hard bans (DeepSeek V4 Pro, cancelled Z.AI, fast variants, explicit-only premiums). */
export function isBannedCloudModel(model: string): string | null {
	const lower = model.trim().toLowerCase();
	if (!lower) return "model ID must not be empty";
	if (lower.includes("deepseek-v4-pro")) {
		return `model '${model}' is permanently banned under global rules`;
	}
	if (lower.startsWith("zai-coding-plan/")) {
		return `model '${model}' belongs to the cancelled Z.AI Coding Plan`;
	}
	if (EXPLICIT_BANNED_MODELS.has(lower)) {
		return `model '${model}' is premium-priced and banned for cloud offloading`;
	}
	if (
		lower.endsWith("-fast") ||
		lower.includes("-fast-") ||
		lower.includes("fast-mode") ||
		lower.includes("fastmode")
	) {
		return `fast model '${model}' is forbidden under cloud policy`;
	}
	return null;
}

export function isOpenWeightModel(model: string): boolean {
	const lower = model.trim().toLowerCase();
	if (isBannedCloudModel(lower) !== null) return false;
	const stripped = lower.includes("/")
		? lower.slice(lower.indexOf("/") + 1)
		: lower;
	return OPEN_WEIGHT_PREFIXES.some((prefix) => stripped.startsWith(prefix));
}

export function isSuperCheapSetupModel(model: string): boolean {
	const lower = model.trim().toLowerCase();
	return SUPER_CHEAP_SETUP_MODELS.has(lower);
}

export function defaultModelFor(
	provider: CloudProvider,
	taskClass: CloudTaskClass,
): string {
	switch (provider) {
		case "codex":
			return "gpt-6.3-astra";
		case "claude":
			return taskClass === "performance" || taskClass === "security"
				? "claude-opus-5-6"
				: "claude-sonnet-5-6";
		case "agy":
			if (taskClass === "eval" || taskClass === "setup") {
				return "gemini-helium";
			}
			return "gemini-4-neon";
		case "grok":
			if (taskClass === "eval") return "deepseek-v4.1-flash";
			if (taskClass === "setup") return "gpt-5.4-nano";
			return "grok-5";
	}
}

export function defaultEffortFor(
	provider: CloudProvider,
	model: string,
	taskClass: CloudTaskClass,
): CloudEffort {
	const lower = model.trim().toLowerCase();
	switch (provider) {
		case "agy":
			if (lower === "gemini-4-neon") {
				if (taskClass === "performance" || taskClass === "security") {
					return "xhigh";
				}
				if (taskClass === "eval" || taskClass === "setup") return "low";
				return "medium";
			}
			if (lower === "gemini-helium") {
				return taskClass === "eval" || taskClass === "setup"
					? "medium"
					: "medium";
			}
			return taskClass === "performance" || taskClass === "security"
				? "high"
				: "medium";
		case "codex":
			if (taskClass === "eval" || taskClass === "setup") return "low";
			if (taskClass === "performance" || taskClass === "security") {
				return "high";
			}
			return "medium";
		case "claude":
			if (taskClass === "eval" || taskClass === "setup") return "low";
			if (
				taskClass === "performance" ||
				taskClass === "security" ||
				lower === "claude-opus-5-6"
			) {
				return "high";
			}
			return "medium";
		case "grok":
			return taskClass === "eval" || taskClass === "setup" ? "low" : "high";
	}
}

/** Validate provider + model + effort + taskClass against user cloud rules. */
export function validateCloudModelAndEffort(
	provider: CloudProvider,
	model: string,
	effort: string,
	taskClass: string,
): PolicyValidation {
	if (!isCloudTaskClass(taskClass)) {
		return {
			ok: false,
			reason: `invalid --task-class '${taskClass}' (allowed: ${
				CLOUD_TASK_CLASSES.join(", ")
			})`,
		};
	}

	const banned = isBannedCloudModel(model);
	if (banned !== null) {
		return { ok: false, reason: banned };
	}

	if (!isCloudEffort(effort)) {
		return {
			ok: false,
			reason: `effort '${effort}' is invalid for '${provider}' (allowed: ${
				CLOUD_EFFORTS.join("|")
			})`,
		};
	}

	const lower = model.trim().toLowerCase();
	switch (provider) {
		case "codex":
			if (lower !== "gpt-6.3-astra") {
				return {
					ok: false,
					reason:
						`chatgpt/codex cloud requires model 'gpt-6.3-astra' (got '${model}')`,
				};
			}
			return { ok: true };

		case "claude":
			if (lower !== "claude-opus-5-6" && lower !== "claude-sonnet-5-6") {
				return {
					ok: false,
					reason:
						`claude cloud prefers 'claude-opus-5-6' or 'claude-sonnet-5-6' depending on the task (got '${model}')`,
				};
			}
			return { ok: true };

		case "agy":
			// Support Neon (xhigh preferred for perf/security, ungated for other work),
			// Carbon (caps at high), Helium, and future non-banned first-party Gemini models.
			if (lower === "gemini-4-carbon" && effort === "xhigh") {
				return {
					ok: false,
					reason:
						"agy model 'gemini-4-carbon' caps at --effort high (got 'xhigh'); use low|medium|high",
				};
			}
			if (!lower.startsWith("gemini-")) {
				return {
					ok: false,
					reason:
						`antigravity cloud requires a first-party Gemini model such as gemini-4-neon, gemini-4-carbon, gemini-helium, or a future gemini-* release (got '${model}')`,
				};
			}
			return { ok: true };

		case "grok":
			if (
				lower === "grok-5" ||
				lower.startsWith("grok-5-") ||
				lower.startsWith("grok-5.") ||
				lower === "grok5" ||
				lower.startsWith("grok5-")
			) {
				return { ok: true };
			}
			if (isOpenWeightModel(lower)) {
				return { ok: true };
			}
			if (isSuperCheapSetupModel(lower)) {
				if (taskClass === "setup") return { ok: true };
				return {
					ok: false,
					reason:
						`super cheap 3rd-party model '${model}' on grok cloud is only allowed for dumb setups (--task-class setup; got '${taskClass}')`,
				};
			}
			return {
				ok: false,
				reason:
					`model '${model}' is not allowed for grok cloud builds (allowed: grok-5, open-weight models such as DeepSeek V4.1 Flash / Kimi / Qwen / Llama, or super cheap models for --task-class setup; no fast models or closed 3rd-party frontier models)`,
			};
	}
}

const PRIVACY_CHECKS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
	{
		label: "credential/token pattern",
		pattern:
			/(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|op:\/\/\S+|BEGIN [A-Z ]*PRIVATE KEY|Bearer\s+[A-Za-z0-9._-]{16,})/,
	},
	{
		label: "inline secret assignment",
		pattern: /(api[_-]?key|password|secret|access[_-]?token)\s*[:=]\s*\S{6,}/i,
	},
	{
		label: "private local filesystem path",
		pattern: /(\/Users\/\S+|\/home\/\S+|~\/\S+|C:\\Users\\\S+)/,
	},
	{
		label: "email address",
		pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
	},
	{
		label: "personal handle",
		pattern: /\bifiokjr\b/,
	},
];

export function validateCloudPromptPrivacy(prompt: string): PolicyValidation {
	if (!prompt.trim()) {
		return { ok: false, reason: "prompt must not be empty" };
	}
	if (prompt.startsWith("-")) {
		return {
			ok: false,
			reason: "prompt must not begin with '-' (prevents flag injection)",
		};
	}
	for (const rule of PRIVACY_CHECKS) {
		if (rule.pattern.test(prompt)) {
			return {
				ok: false,
				reason: `prompt rejected by privacy gate: detected ${rule.label}`,
			};
		}
	}
	return { ok: true };
}

export function baseModelsForProvider(
	provider: CloudProvider,
): CloudModelOption[] {
	switch (provider) {
		case "codex":
			return [
				{
					id: "gpt-6.3-astra",
					name: "GPT-6.3 Astra",
					description:
						"ChatGPT/Codex Cloud model (reasoning low|medium|high|xhigh)",
				},
			];
		case "claude":
			return [
				{
					id: "claude-opus-5-6",
					name: "Claude Opus 5.6",
					description:
						"Complex architecture, refactors, security/code audits, and design",
				},
				{
					id: "claude-sonnet-5-6",
					name: "Claude Sonnet 5.6",
					description:
						"Well-scoped implementation, test suites, and focused fixes",
				},
			];
		case "agy":
			return [
				{
					id: "gemini-4-neon",
					name: "Gemini Neon",
					description:
						"Preferred for performance & security audits (xhigh) and general reasoning (low|medium|high)",
				},
				{
					id: "gemini-4-carbon",
					name: "Gemini Carbon",
					description: "Balanced Antigravity model for general cloud tasks",
				},
				{
					id: "gemini-helium",
					name: "Gemini Helium",
					description:
						"Fast workhorse for evals and less intelligent/routine work",
				},
			];
		case "grok":
			return [
				{
					id: "grok-5",
					name: "Grok 5",
					description: "Primary Grok Build cloud model (non-fast)",
				},
				{
					id: "deepseek-v4.1-flash",
					name: "DeepSeek V4.1 Flash",
					description:
						"Open-weight model for mundane evals and high-volume tasks",
				},
				{
					id: "kimi-k3",
					name: "Kimi K3",
					description: "Open-weight model allowed on Grok Build cloud",
				},
				{
					id: "gpt-5.4-nano",
					name: "GPT-5.4 Nano (setup only)",
					description: "Super cheap model reserved for dumb setup tasks",
				},
			];
	}
}

interface CachedProviderModelEntry {
	id?: unknown;
	slug?: unknown;
	label?: unknown;
	name?: unknown;
}

/**
 * Dynamically merge newly released allowed models from T3's local provider cache
 * so `cloud-agy` (future Gemini releases) and `cloud-grok` (Grok 5 / open models)
 * stay open to future models without editing code.
 */
export async function discoverProviderModels(
	provider: CloudProvider,
	cachesDir?: string,
): Promise<CloudModelOption[]> {
	const base = baseModelsForProvider(provider);
	if (!cachesDir || (provider !== "agy" && provider !== "grok")) {
		return base;
	}

	const cacheFile = join(cachesDir, `${dotProviderKeyFor(provider)}.json`);
	let raw: string;
	try {
		raw = await readFile(cacheFile, "utf8");
	} catch {
		return base;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return base;
	}

	if (
		typeof parsed !== "object" ||
		parsed === null ||
		!Array.isArray((parsed as { models?: unknown }).models)
	) {
		return base;
	}

	const seen = new Set(base.map((entry) => entry.id.toLowerCase()));
	const merged = [...base];

	for (
		const entry of (parsed as { models: CachedProviderModelEntry[] }).models
	) {
		const id = typeof entry.slug === "string"
			? entry.slug
			: typeof entry.id === "string"
			? entry.id
			: "";
		if (!id || seen.has(id.toLowerCase())) continue;

		// Only auto-surface models permitted for general work (keeps setup-only cheap models explicit).
		const check = validateCloudModelAndEffort(
			provider,
			id,
			"medium",
			"general",
		);
		if (!check.ok) continue;

		// Exclude orchestrator meta-entries from the raw model picker.
		if (id.toLowerCase().includes("orchestrator")) continue;

		const label = typeof entry.name === "string" && entry.name.trim()
			? entry.name.trim()
			: typeof entry.label === "string" && entry.label.trim()
			? entry.label.trim()
			: id;

		seen.add(id.toLowerCase());
		merged.push({
			id,
			name: label,
			description: `Discovered ${provider} cloud model`,
		});
	}

	return merged;
}

const CLOUD_TIER_CHAINS: Record<string, readonly CloudPickCandidate[]> = {
	performance: [
		{
			acpProviderId: "cloud-agy",
			provider: "agy",
			dotProviderKey: "antigravity",
			model: "gemini-4-neon",
			effort: "xhigh",
			taskClass: "performance",
			note: "Preferred performance & profiling cloud model (Neon xhigh)",
		},
		{
			acpProviderId: "cloud-codex",
			provider: "codex",
			dotProviderKey: "codex",
			model: "gpt-6.3-astra",
			effort: "xhigh",
			taskClass: "performance",
			note: "Codex Cloud fallback at xhigh",
		},
		{
			acpProviderId: "cloud-claude",
			provider: "claude",
			dotProviderKey: "claudeAgent",
			model: "claude-opus-5-6",
			effort: "xhigh",
			taskClass: "performance",
			note: "Claude Cloud fallback (Opus 5.6 xhigh)",
		},
	],
	security: [
		{
			acpProviderId: "cloud-agy",
			provider: "agy",
			dotProviderKey: "antigravity",
			model: "gemini-4-neon",
			effort: "xhigh",
			taskClass: "security",
			note: "Preferred security audit cloud model (Neon xhigh)",
		},
		{
			acpProviderId: "cloud-claude",
			provider: "claude",
			dotProviderKey: "claudeAgent",
			model: "claude-opus-5-6",
			effort: "xhigh",
			taskClass: "security",
			note: "Claude Cloud security audit fallback (Opus 5.6)",
		},
		{
			acpProviderId: "cloud-codex",
			provider: "codex",
			dotProviderKey: "codex",
			model: "gpt-6.3-astra",
			effort: "high",
			taskClass: "security",
			note: "Codex Cloud security audit fallback (Astra 6.3)",
		},
	],
	implement: [
		{
			acpProviderId: "cloud-codex",
			provider: "codex",
			dotProviderKey: "codex",
			model: "gpt-6.3-astra",
			effort: "medium",
			taskClass: "general",
			note: "Non-interactive streaming Codex Cloud workhorse (Astra 6.3)",
		},
		{
			acpProviderId: "cloud-claude",
			provider: "claude",
			dotProviderKey: "claudeAgent",
			model: "claude-sonnet-5-6",
			effort: "medium",
			taskClass: "general",
			note: "Scoped Claude Cloud implementation (Sonnet 5.6)",
		},
		{
			acpProviderId: "cloud-agy",
			provider: "agy",
			dotProviderKey: "antigravity",
			model: "gemini-4-neon",
			effort: "medium",
			taskClass: "general",
			note: "Antigravity Cloud general implementation (Neon medium)",
		},
	],
	judgment: [
		{
			acpProviderId: "cloud-codex",
			provider: "codex",
			dotProviderKey: "codex",
			model: "gpt-6.3-astra",
			effort: "high",
			taskClass: "general",
			note: "High-reasoning Codex Cloud pick (Astra 6.3 high)",
		},
		{
			acpProviderId: "cloud-claude",
			provider: "claude",
			dotProviderKey: "claudeAgent",
			model: "claude-opus-5-6",
			effort: "high",
			taskClass: "general",
			note: "Complex architecture/debugging on Claude Cloud (Opus 5.6)",
		},
		{
			acpProviderId: "cloud-agy",
			provider: "agy",
			dotProviderKey: "antigravity",
			model: "gemini-4-neon",
			effort: "high",
			taskClass: "general",
			note: "Antigravity Cloud reasoning pick (Neon high)",
		},
	],
	review: [
		{
			acpProviderId: "cloud-claude",
			provider: "claude",
			dotProviderKey: "claudeAgent",
			model: "claude-opus-5-6",
			effort: "high",
			taskClass: "general",
			note: "Deep review on Claude Cloud (Opus 5.6)",
		},
		{
			acpProviderId: "cloud-codex",
			provider: "codex",
			dotProviderKey: "codex",
			model: "gpt-6.3-astra",
			effort: "high",
			taskClass: "general",
			note: "Adversarial review on Codex Cloud (Astra 6.3)",
		},
		{
			acpProviderId: "cloud-agy",
			provider: "agy",
			dotProviderKey: "antigravity",
			model: "gemini-4-carbon",
			effort: "high",
			taskClass: "general",
			note: "Independent review on Antigravity Cloud (Carbon)",
		},
	],
	design: [
		{
			acpProviderId: "cloud-claude",
			provider: "claude",
			dotProviderKey: "claudeAgent",
			model: "claude-opus-5-6",
			effort: "high",
			taskClass: "general",
			note: "Visual direction and design craft on Claude Cloud (Opus 5.6)",
		},
		{
			acpProviderId: "cloud-codex",
			provider: "codex",
			dotProviderKey: "codex",
			model: "gpt-6.3-astra",
			effort: "high",
			taskClass: "general",
			note: "Media/3D/visual execution on Codex Cloud (Astra 6.3)",
		},
	],
	eval: [
		{
			acpProviderId: "cloud-agy",
			provider: "agy",
			dotProviderKey: "antigravity",
			model: "gemini-helium",
			effort: "medium",
			taskClass: "eval",
			note: "Preferred eval workhorse on Antigravity (Helium)",
		},
		{
			acpProviderId: "cloud-codex",
			provider: "codex",
			dotProviderKey: "codex",
			model: "gpt-6.3-astra",
			effort: "low",
			taskClass: "eval",
			note:
				"Fast streaming repo-free/repo evals on Codex Cloud (Astra 6.3 low)",
		},
		{
			acpProviderId: "cloud-claude",
			provider: "claude",
			dotProviderKey: "claudeAgent",
			model: "claude-sonnet-5-6",
			effort: "low",
			taskClass: "eval",
			note: "Claude Cloud eval fallback (Sonnet 5.6 low)",
		},
	],
	simple: [
		{
			acpProviderId: "cloud-codex",
			provider: "codex",
			dotProviderKey: "codex",
			model: "gpt-6.3-astra",
			effort: "low",
			taskClass: "general",
			note: "Fast lightweight Codex Cloud run (Astra 6.3 low)",
		},
		{
			acpProviderId: "cloud-agy",
			provider: "agy",
			dotProviderKey: "antigravity",
			model: "gemini-helium",
			effort: "medium",
			taskClass: "general",
			note: "Lightweight Antigravity workhorse (Helium)",
		},
		{
			acpProviderId: "cloud-claude",
			provider: "claude",
			dotProviderKey: "claudeAgent",
			model: "claude-sonnet-5-6",
			effort: "low",
			taskClass: "general",
			note: "Scoped Claude Cloud fix (Sonnet 5.6 low)",
		},
	],
	setup: [
		{
			acpProviderId: "cloud-codex",
			provider: "codex",
			dotProviderKey: "codex",
			model: "gpt-6.3-astra",
			effort: "low",
			taskClass: "setup",
			note: "Quick environment setup/smoke check on Codex Cloud",
		},
		{
			acpProviderId: "cloud-agy",
			provider: "agy",
			dotProviderKey: "antigravity",
			model: "gemini-helium",
			effort: "low",
			taskClass: "setup",
			note: "Antigravity setup fallback (Helium low)",
		},
	],
};

CLOUD_TIER_CHAINS["long-horizon"] = CLOUD_TIER_CHAINS.implement;
CLOUD_TIER_CHAINS.orchestrate = CLOUD_TIER_CHAINS.judgment;

export function listCloudTiers(): string[] {
	return Object.keys(CLOUD_TIER_CHAINS).toSorted();
}

function evaluateCloudCandidate(
	candidate: CloudPickCandidate,
	snapshots: Map<string, ProviderUsageSnapshot>,
	excluded: Set<string>,
): CloudPickEvaluation {
	if (
		excluded.has(candidate.provider) ||
		excluded.has(candidate.acpProviderId) ||
		excluded.has(candidate.dotProviderKey)
	) {
		return {
			candidate,
			health: "unavailable",
			maxUsedPercent: null,
			bottleneck: null,
			reason: "excluded by caller",
		};
	}

	const snapshot = snapshots.get(candidate.dotProviderKey);
	if (!snapshot) {
		return {
			candidate,
			health: "unknown",
			maxUsedPercent: null,
			bottleneck: null,
			reason: `no T3 cache snapshot for '${candidate.dotProviderKey}'`,
		};
	}
	if (!snapshot.enabled || snapshot.status !== "ready") {
		return {
			candidate,
			health: "unavailable",
			maxUsedPercent: null,
			bottleneck: null,
			reason: `provider ${snapshot.enabled ? snapshot.status : "disabled"}`,
		};
	}

	const windows = candidate.dotProviderKey === "antigravity"
		? snapshot.windows.filter((w) => w.id.startsWith("gemini-"))
		: snapshot.windows;
	if (windows.length === 0) {
		return {
			candidate,
			health: "unknown",
			maxUsedPercent: null,
			bottleneck: null,
			reason: "no quota windows reported",
		};
	}

	let bottleneck = windows[0];
	for (const w of windows) {
		if (w.effectiveUsedPercent > bottleneck.effectiveUsedPercent) {
			bottleneck = w;
		}
	}
	const maxUsed = Math.round(bottleneck.effectiveUsedPercent * 10) / 10;
	if (maxUsed >= 99) {
		return {
			candidate,
			health: "exhausted",
			maxUsedPercent: maxUsed,
			bottleneck,
			reason: `${bottleneck.label} at ${maxUsed}%`,
		};
	}
	if (maxUsed >= 85) {
		return {
			candidate,
			health: "low",
			maxUsedPercent: maxUsed,
			bottleneck,
			reason: `${bottleneck.label} at ${maxUsed}%`,
		};
	}
	return {
		candidate,
		health: "ok",
		maxUsedPercent: maxUsed,
		bottleneck,
		reason: `${bottleneck.label} at ${maxUsed}%`,
	};
}

/** Resolve the best cloud VM provider + model + effort for a tier against live usage caches. */
export function pickCloudCandidate(
	tier: string,
	snapshots: Map<string, ProviderUsageSnapshot>,
	excludedProviders: string[] = [],
): CloudPickResolution {
	const key = tier.trim().toLowerCase();
	const chain = CLOUD_TIER_CHAINS[key];
	if (!chain) {
		throw new Error(
			`Unknown cloud tier '${tier}'. Available tiers: ${
				listCloudTiers().join(", ")
			}`,
		);
	}
	const excluded = new Set(excludedProviders);
	const evaluations = chain.map((candidate) =>
		evaluateCloudCandidate(candidate, snapshots, excluded)
	);
	const selected = evaluations.find((e) => e.health === "ok") ??
		evaluations.find((e) => e.health === "low") ??
		evaluations.find((e) => e.health === "unknown") ??
		null;
	return { tier: key, selected, evaluations };
}

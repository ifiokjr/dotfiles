import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	evaluateCandidate,
	formatCandidateOptions,
	formatPercent,
	formatResetCountdown,
	mergeLocalModelsToml,
	MODELS_CONFIG_RELATIVE,
	parseModelsToml,
	parseProviderCacheJson,
	pickModelForTier,
	type ProviderUsageSnapshot,
	readModelsConfig,
	readProviderUsageSnapshots,
	renderStatusReport,
	resolveAllTiers,
	resolveCouncil,
} from "../lib/models.ts";

const cliDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repoDir = dirname(cliDir);

const NOW = new Date("2026-11-19T08:00:00.000Z");

const SAMPLE_TOML = `
[thresholds]
low_percent = 80
exhausted_percent = 95
stale_minutes = 60

[bans]
models = ["opencode-go/deepseek-v4-pro"]
explicit_only = ["gpt-6-astra"]
reduced = ["zai-coding-plan/glm-5.3"]

[council]
description = "Three providers"

[[council.members]]
provider = "antigravity"
model = "gemini-4-neon"
usage_windows = ["gemini-5h", "gemini-weekly"]
note = "Google"

[council.members.options]
thought_level = "high"

[[council.members]]
provider = "claudeAgent"
model = "claude-opus-5-5"
usage_windows = ["seven_day"]
note = "Anthropic"

[council.members.options]
effort = "high"

[tiers.implement]
description = "Well-defined coding"

[[tiers.implement.candidates]]
provider = "opencode"
model = "opencode-go/deepseek-v4.1-flash"
usage_windows = ["go_rolling", "go_weekly", "go_monthly"]
note = "Sub 1"

[tiers.implement.candidates.options]
variant = "max"

[[tiers.implement.candidates]]
provider = "opencode-go-2"
model = "opencode-go/deepseek-v4.1-flash"
usage_windows = ["go_rolling", "go_weekly", "go_monthly"]
note = "Sub 2"

[tiers.implement.candidates.options]
variant = "max"

[[tiers.implement.candidates]]
provider = "opencode"
model = "zai-coding-plan/glm-5.3-flash"
usage_windows = []
note = "ZAI subscription"

[tiers.implement.candidates.options]
variant = "max"

[tiers.judgment]
description = "Hard reasoning"

[[tiers.judgment.candidates]]
provider = "antigravity"
model = "gemini-4-neon"
usage_windows = ["gemini-5h", "gemini-weekly"]
note = "Ultra"

[tiers.judgment.candidates.options]
thought_level = "xhigh"

[[tiers.judgment.candidates]]
provider = "claudeAgent"
model = "claude-opus-5-5"
usage_windows = ["seven_day"]
note = "Fallback"

[tiers.judgment.candidates.options]
effort = "xhigh"
`;

test("checked-in models.toml parses cleanly and obeys policy invariants", async () => {
	const { config, configPath } = await readModelsConfig(
		repoDir,
		"/nonexistent",
	);

	expect(configPath).toBe(join(repoDir, MODELS_CONFIG_RELATIVE));
	expect(config.thresholds.lowPercent).toBe(80);
	expect(config.thresholds.exhaustedPercent).toBe(95);
	expect(config.council.members.length).toBe(3);

	const expectedTiers = [
		"simple",
		"implement",
		"computer-use",
		"long-horizon",
		"judgment",
		"review",
		"design",
		"orchestrate",
	];
	for (const tier of expectedTiers) {
		expect(
			Boolean(config.tiers[tier] && config.tiers[tier].candidates.length > 0),
		)
			.toBe(true);
	}

	expect(config.tiers.simple.candidates[0].model).toBe("gemini-4-hydrogen");
	expect(config.tiers.judgment.candidates[0].model).toBe("gpt-6.3-astra");
	expect(config.tiers.judgment.candidates[0].options.reasoningEffort).toBe(
		"high",
	);
	expect(config.tiers["computer-use"].candidates[0].model).toBe(
		"gpt-6.1-terra",
	);
	expect(config.tiers.implement.candidates[0].model).toBe(
		"opencode-go/deepseek-v4.1-flash",
	);
	expect(config.tiers.implement.candidates[1].provider).toBe("opencode-go-2");
	expect(config.tiers.design.candidates[0].model).toBe("claude-opus-5-5");
	expect(
		config.tiers.design.candidates.some((candidate) =>
			candidate.model === "gpt-6.3-astra" &&
			candidate.options.reasoningEffort === "high"
		),
	).toBe(true);

	// GPT-6.3 Astra is the affordable current Astra; Fable 5.2 stays out of tiers.
	expect(config.bans.explicitOnly).not.toContain("gpt-6.3-astra");
	expect(config.bans.explicitOnly).toContain("claude-fable-5-2");
	for (const tier of Object.values(config.tiers)) {
		for (const candidate of tier.candidates) {
			expect(candidate.model).not.toBe("claude-fable-5-2");
		}
	}

	// Reduced GLM 5.3 must not appear as a default candidate in any tier.
	const reduced = new Set(config.bans.reduced);
	for (const tier of Object.values(config.tiers)) {
		for (const candidate of tier.candidates) {
			expect(reduced.has(candidate.model)).toBe(false);
		}
	}
});

test("parseModelsToml rejects banned models and invalid thresholds", () => {
	expect(() =>
		parseModelsToml(`
[bans]
models = ["opencode-go/deepseek-v4-pro"]

[tiers.implement]
description = "Bad"

[[tiers.implement.candidates]]
provider = "opencode"
model = "opencode-go/deepseek-v4-pro"
`)
	).toThrow("Banned model");

	expect(() =>
		parseModelsToml(`
[bans]
models = ["opencode-go/deepseek-v4-pro"]

[council]
[[council.members]]
provider = "opencode"
model = "opencode-go/deepseek-v4-pro"
`)
	).toThrow("cannot appear in council");

	expect(() =>
		parseModelsToml(`
[thresholds]
low_percent = 95
exhausted_percent = 80
`)
	).toThrow("cannot exceed");

	expect(() => parseModelsToml(`[thresholds]\nlow_percent = 0\n`)).toThrow(
		"between 1 and 100",
	);

	expect(() => parseModelsToml(`disabled_providers = "codex"`)).toThrow(
		"must be an array",
	);

	expect(() =>
		parseModelsToml(`
[tiers.bad]
[[tiers.bad.candidates]]
provider = ""
model = "x"
`)
	).toThrow("provider");

	expect(() =>
		parseModelsToml(`
[tiers.bad]
[[tiers.bad.candidates]]
provider = "opencode"
model = ""
`)
	).toThrow("model");

	expect(() =>
		parseModelsToml(`
[tiers.bad]
[[tiers.bad.candidates]]
provider = "opencode"
model = "x"
note = 42
`)
	).toThrow("note");

	expect(() =>
		parseModelsToml(`
[tiers.bad]
[[tiers.bad.candidates]]
provider = "opencode"
model = "x"
options = "nope"
`)
	).toThrow("options");

	expect(() =>
		parseModelsToml(`
[tiers.bad]
[[tiers.bad.candidates]]
provider = "opencode"
model = "x"
[tiers.bad.candidates.options]
nested = ["a"]
`)
	).toThrow("string, number, or boolean");

	expect(() => parseModelsToml(`tiers = "bad"`)).toThrow(
		"'tiers' must be a table",
	);

	expect(() => parseModelsToml(`[tiers]\nbad = "nope"`)).toThrow(
		"'tiers.bad' must be a table",
	);

	expect(() => parseModelsToml(`[tiers.bad]\ncandidates = "nope"`)).toThrow(
		"must be an array",
	);

	expect(() => parseModelsToml(`disabled_providers = [""]`)).toThrow(
		"non-empty strings",
	);

	expect(() => parseModelsToml(`[thresholds]\nlow_percent = "80"`)).toThrow(
		"finite number",
	);
});

test("mergeLocalModelsToml overrides thresholds, disabled providers, bans, council, and tiers", () => {
	const base = parseModelsToml(SAMPLE_TOML);
	const merged = mergeLocalModelsToml(
		base,
		`
disabled_providers = ["antigravity"]

[thresholds]
low_percent = 70
exhausted_percent = 90
stale_minutes = 30

[bans]
models = ["opencode-go/deepseek-v4-pro", "bad/model"]
explicit_only = ["gpt-6-astra"]
reduced = []

[council]
description = "Local council"

[tiers.judgment]
description = "Overridden judgment"
`,
	);

	expect(merged.thresholds).toEqual({
		lowPercent: 70,
		exhaustedPercent: 90,
		staleMinutes: 30,
	});
	expect(merged.disabledProviders).toEqual(["antigravity"]);
	expect(merged.bans.models).toEqual([
		"opencode-go/deepseek-v4-pro",
		"bad/model",
	]);
	expect(merged.bans.reduced).toEqual([]);
	expect(merged.council.description).toBe("Local council");
	expect(merged.council.members.length).toBe(2);
	expect(merged.tiers.judgment.description).toBe("Overridden judgment");
	expect(merged.tiers.judgment.candidates.length).toBe(2);

	expect(() =>
		mergeLocalModelsToml(
			base,
			`
[thresholds]
low_percent = 99
exhausted_percent = 90
`,
		)
	).toThrow("cannot exceed");

	expect(() => mergeLocalModelsToml(base, `tiers = "nope"`)).toThrow(
		"'tiers' must be a table",
	);

	expect(() => mergeLocalModelsToml(base, `[tiers]\njudgment = "nope"`))
		.toThrow("'tiers.judgment' must be a table");
});

test("readModelsConfig merges deployed config and local override from HOME", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "models-cfg-"));
	const homeDir = join(tempDir, "home");
	const emptyRepo = join(tempDir, "empty-repo");
	const agentsDir = join(homeDir, ".config", "agents");

	try {
		await mkdir(agentsDir, { recursive: true });
		await mkdir(emptyRepo, { recursive: true });
		await writeFile(join(agentsDir, "models.toml"), SAMPLE_TOML, "utf8");
		await writeFile(
			join(agentsDir, "models.local.toml"),
			`disabled_providers = ["opencode"]\n`,
			"utf8",
		);

		const loaded = await readModelsConfig(emptyRepo, homeDir);
		expect(loaded.configPath).toBe(join(agentsDir, "models.toml"));
		expect(loaded.localOverridePath).toBe(join(agentsDir, "models.local.toml"));
		expect(loaded.config.disabledProviders).toEqual(["opencode"]);

		// Missing everywhere throws a clear error.
		let threw = false;
		try {
			await readModelsConfig(emptyRepo, join(tempDir, "missing-home"));
		} catch (error) {
			threw = true;
			expect(error instanceof Error ? error.message : String(error)).toContain(
				"Model routing config not found",
			);
		}
		expect(threw).toBe(true);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("parseProviderCacheJson handles resets, staleness, and malformed payloads", () => {
	expect(parseProviderCacheJson("x", null, 60, NOW)).toBeNull();

	const snapshot = parseProviderCacheJson(
		"opencode",
		{
			instanceId: "opencode",
			displayName: "OpenCode",
			enabled: true,
			status: "ready",
			checkedAt: "2026-11-19T06:00:00.000Z",
			usageLimits: {
				checkedAt: "2026-11-19T06:30:00.000Z",
				windows: [
					{
						id: "go_rolling",
						kind: "session",
						label: "Go · Session",
						usedPercent: 92,
						resetsAt: "2026-11-19T07:30:00.000Z", // already reset before NOW
						windowDurationMins: 300,
					},
					{
						id: "go_monthly",
						kind: "monthly",
						label: "Go · Monthly",
						usedPercent: 83,
						resetsAt: "2026-12-07T10:40:56.000Z",
					},
					{ id: "bad_entry" },
				],
			},
		},
		60,
		NOW,
	);

	expect(snapshot?.stale).toBe(true);
	expect(snapshot?.windows.length).toBe(2);
	expect(snapshot?.windows[0].hasReset).toBe(true);
	expect(snapshot?.windows[0].effectiveUsedPercent).toBe(0);
	expect(snapshot?.windows[1].hasReset).toBe(false);
	expect(snapshot?.windows[1].effectiveUsedPercent).toBe(83);
});

test("readProviderUsageSnapshots loads valid JSON files and skips malformed ones", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "t3-caches-"));

	try {
		// Missing dir returns empty map.
		const missing = await readProviderUsageSnapshots(
			join(tempDir, "nope"),
			60,
			NOW,
		);
		expect(missing.size).toBe(0);

		await writeFile(
			join(tempDir, "antigravity.json"),
			JSON.stringify({
				instanceId: "antigravity",
				displayName: "Antigravity",
				enabled: true,
				status: "ready",
				checkedAt: "2026-11-19T07:55:00.000Z",
				usageLimits: {
					checkedAt: "2026-11-19T07:55:00.000Z",
					windows: [
						{
							id: "gemini-5h",
							label: "Gemini · 5-hour",
							kind: "session",
							usedPercent: 1.2,
							resetsAt: "2026-11-19T11:00:00.000Z",
						},
					],
				},
			}),
			"utf8",
		);
		await writeFile(join(tempDir, "corrupt.json"), "{ not json", "utf8");
		await writeFile(join(tempDir, "README.txt"), "ignored", "utf8");

		const snapshots = await readProviderUsageSnapshots(tempDir, 60, NOW);
		expect(snapshots.size).toBe(1);
		expect(snapshots.get("antigravity")?.stale).toBe(false);
		expect(snapshots.get("antigravity")?.windows[0].effectiveUsedPercent).toBe(
			1.2,
		);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("readProviderUsageSnapshots merges usage overlays into existing providers", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "usage-merge-"));
	const t3Dir = join(tempDir, "t3");
	const usageDir = join(tempDir, "usage");

	try {
		await mkdir(t3Dir, { recursive: true });
		await mkdir(usageDir, { recursive: true });
		await writeFile(
			join(t3Dir, "opencode.json"),
			JSON.stringify({
				instanceId: "opencode",
				displayName: "OpenCode",
				enabled: true,
				status: "ready",
				checkedAt: "2026-11-19T07:55:00.000Z",
				usageLimits: {
					checkedAt: "2026-11-19T07:55:00.000Z",
					windows: [
						{
							id: "go_rolling",
							label: "Go · Session",
							kind: "session",
							usedPercent: 0,
						},
						{
							id: "go_monthly",
							label: "Go · Monthly",
							kind: "monthly",
							usedPercent: 84,
						},
					],
				},
			}),
			"utf8",
		);
		await writeFile(
			join(usageDir, "zai-coding-plan.json"),
			JSON.stringify({
				instanceId: "opencode",
				displayName: "Z.AI Coding Plan",
				enabled: true,
				status: "ready",
				checkedAt: "2026-11-19T06:00:00.000Z",
				usageLimits: {
					checkedAt: "2026-11-19T06:00:00.000Z",
					windows: [
						{
							id: "go_rolling",
							label: "Overridden",
							kind: "session",
							usedPercent: 12,
						},
						{
							id: "zai_5h",
							label: "Z.AI · 5-hour",
							kind: "session",
							usedPercent: 96,
						},
						{
							id: "zai_weekly",
							label: "Z.AI · Weekly",
							kind: "weekly",
							usedPercent: 4,
						},
					],
				},
			}),
			"utf8",
		);
		// A provider T3 never reported must not appear just because an overlay exists.
		await writeFile(
			join(usageDir, "ghost.json"),
			JSON.stringify({
				instanceId: "ghost",
				enabled: true,
				status: "ready",
				usageLimits: { windows: [{ id: "ghost_window", usedPercent: 1 }] },
			}),
			"utf8",
		);

		const snapshots = await readProviderUsageSnapshots(
			t3Dir,
			60,
			NOW,
			usageDir,
		);
		expect(snapshots.has("ghost")).toBe(false);

		const opencode = snapshots.get("opencode");
		expect(opencode?.displayName).toBe("OpenCode");
		expect(opencode?.windows.map((window) => window.id)).toEqual([
			"go_rolling",
			"go_monthly",
			"zai_5h",
			"zai_weekly",
		]);
		expect(opencode?.windows[0].effectiveUsedPercent).toBe(12);
		expect(opencode?.windows[0].label).toBe("Overridden");
		expect(opencode?.windows[2].effectiveUsedPercent).toBe(96);
		// The overlay is older than the TTL, so the merged snapshot is stale.
		expect(opencode?.stale).toBe(true);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("evaluateCandidate gates Z.AI candidates on Z.AI quota windows", () => {
	const thresholds = {
		lowPercent: 80,
		exhaustedPercent: 95,
		staleMinutes: 60,
	};
	const candidate = {
		provider: "opencode",
		model: "zai-coding-plan/glm-5.3-flash",
		options: {},
		usageWindows: ["zai_5h", "zai_weekly"],
		note: "",
	};
	const snapshot = parseProviderCacheJson(
		"opencode",
		{
			instanceId: "opencode",
			enabled: true,
			status: "ready",
			checkedAt: "2026-11-19T07:55:00.000Z",
			usageLimits: {
				checkedAt: "2026-11-19T07:55:00.000Z",
				windows: [
					{
						id: "zai_5h",
						label: "Z.AI · 5-hour",
						kind: "session",
						usedPercent: 96,
						resetsAt: "2026-11-19T20:01:11.999Z",
					},
					{
						id: "zai_weekly",
						label: "Z.AI · Weekly",
						kind: "weekly",
						usedPercent: 4,
						resetsAt: "2026-11-25T17:25:30.984Z",
					},
				],
			},
		},
		60,
		NOW,
	)!;

	const exhausted = evaluateCandidate(candidate, snapshot, thresholds);
	expect(exhausted.health).toBe("exhausted");
	expect(exhausted.bottleneck?.id).toBe("zai_5h");

	const relaxed = parseProviderCacheJson(
		"opencode",
		{
			instanceId: "opencode",
			enabled: true,
			status: "ready",
			checkedAt: "2026-11-19T07:55:00.000Z",
			usageLimits: {
				checkedAt: "2026-11-19T07:55:00.000Z",
				windows: [
					{ id: "zai_5h", label: "Z.AI · 5-hour", usedPercent: 50 },
					{ id: "zai_weekly", label: "Z.AI · Weekly", usedPercent: 4 },
				],
			},
		},
		60,
		NOW,
	)!;
	expect(evaluateCandidate(candidate, relaxed, thresholds).health).toBe("ok");
});

test("pickModelForTier routes around low/exhausted providers and falls back cleanly", () => {
	const config = parseModelsToml(SAMPLE_TOML);
	const snapshots = new Map<string, ProviderUsageSnapshot>([
		[
			"opencode",
			parseProviderCacheJson(
				"opencode",
				{
					instanceId: "opencode",
					displayName: "OpenCode",
					enabled: true,
					status: "ready",
					checkedAt: "2026-11-19T07:55:00.000Z",
					usageLimits: {
						checkedAt: "2026-11-19T07:55:00.000Z",
						windows: [
							{
								id: "go_rolling",
								label: "Go · Session",
								usedPercent: 2,
								resetsAt: "2026-11-19T11:00:00.000Z",
							},
							{
								id: "go_monthly",
								label: "Go · Monthly",
								usedPercent: 83,
								resetsAt: "2026-12-07T00:00:00.000Z",
							},
						],
					},
				},
				60,
				NOW,
			)!,
		],
		[
			"opencode-go-2",
			parseProviderCacheJson(
				"opencode-go-2",
				{
					instanceId: "opencode-go-2",
					displayName: "OpenCode Go (2nd sub)",
					enabled: true,
					status: "ready",
					checkedAt: "2026-11-19T07:55:00.000Z",
					usageLimits: {
						checkedAt: "2026-11-19T07:55:00.000Z",
						windows: [
							{ id: "go_rolling", label: "Go · Session", usedPercent: 0 },
							{ id: "go_monthly", label: "Go · Monthly", usedPercent: 0 },
						],
					},
				},
				60,
				NOW,
			)!,
		],
		[
			"antigravity",
			parseProviderCacheJson(
				"antigravity",
				{
					instanceId: "antigravity",
					displayName: "Antigravity",
					enabled: true,
					status: "ready",
					checkedAt: "2026-11-19T07:55:00.000Z",
					usageLimits: {
						checkedAt: "2026-11-19T07:55:00.000Z",
						windows: [
							{ id: "gemini-5h", label: "Gemini · 5-hour", usedPercent: 96 },
							{ id: "3p-5h", label: "Claude & GPT · 5-hour", usedPercent: 0 },
						],
					},
				},
				60,
				NOW,
			)!,
		],
		[
			"claudeAgent",
			parseProviderCacheJson(
				"claudeAgent",
				{
					instanceId: "claudeAgent",
					displayName: "Claude",
					enabled: true,
					status: "ready",
					checkedAt: "2026-11-19T07:55:00.000Z",
					usageLimits: {
						checkedAt: "2026-11-19T07:55:00.000Z",
						windows: [
							{ id: "seven_day", label: "Weekly", usedPercent: 85 },
						],
					},
				},
				60,
				NOW,
			)!,
		],
	]);

	// opencode is low (83% monthly), so implement automatically selects opencode-go-2!
	const implement = pickModelForTier("implement", config, snapshots);
	expect(implement.selected?.candidate.provider).toBe("opencode-go-2");
	expect(implement.usedLowFallback).toBe(false);
	expect(implement.evaluations[0].health).toBe("low");
	expect(implement.evaluations[1].health).toBe("ok");
	// Empty usage_windows for zai-coding-plan stays ok even though opencode Go is low.
	expect(implement.evaluations[2].health).toBe("ok");

	// Excluding opencode-go-2 routes implement to unmetered zai-coding-plan/glm-5.3-flash.
	const implementExcluded = pickModelForTier("implement", config, snapshots, [
		"opencode-go-2",
	]);
	expect(implementExcluded.selected?.candidate.model).toBe(
		"zai-coding-plan/glm-5.3-flash",
	);

	// antigravity is exhausted (96% on gemini-5h, ignoring 3p-5h); claudeAgent is low (85%) -> low fallback.
	const judgment = pickModelForTier("judgment", config, snapshots);
	expect(judgment.selected?.candidate.provider).toBe("claudeAgent");
	expect(judgment.usedLowFallback).toBe(true);
	expect(judgment.evaluations[0].health).toBe("exhausted");

	// If claudeAgent is also excluded, no candidate remains.
	const none = pickModelForTier("judgment", config, snapshots, ["claudeAgent"]);
	expect(none.selected).toBeNull();

	// Unknown tier throws clearly.
	expect(() => pickModelForTier("does-not-exist", config, snapshots)).toThrow(
		"Unknown tier",
	);

	// resolveAllTiers & resolveCouncil work across the config.
	const all = resolveAllTiers(config, snapshots);
	expect(all.length).toBe(2);
	const council = resolveCouncil(config, snapshots);
	expect(council.members.length).toBe(2);
	expect(council.members[0].health).toBe("exhausted");
	expect(council.members[1].health).toBe("low");

	// Status report formats cleanly without throwing.
	const report = renderStatusReport(config, snapshots, all, NOW);
	expect(report).toContain("opencode-go-2 / opencode-go/deepseek-v4.1-flash");
	expect(report).toContain("[LOW FALLBACK]");
	expect(report).toContain("[EXHAUSTED]");
	expect(report).toContain("[LOW]");
});

test("evaluateCandidate covers disabled, missing snapshot, not-ready, and missing windows", () => {
	const config = parseModelsToml(SAMPLE_TOML);
	const candidate = config.tiers.judgment.candidates[0];

	expect(
		evaluateCandidate(candidate, undefined, config.thresholds, ["antigravity"])
			.health,
	).toBe("unavailable");
	expect(
		evaluateCandidate(candidate, undefined, config.thresholds).health,
	).toBe("unknown");

	const disabledSnap = parseProviderCacheJson(
		"antigravity",
		{ instanceId: "antigravity", enabled: false, status: "disabled" },
		60,
		NOW,
	)!;
	expect(
		evaluateCandidate(candidate, disabledSnap, config.thresholds).health,
	).toBe("unavailable");

	const noMatchingWindowsSnap = parseProviderCacheJson(
		"antigravity",
		{
			instanceId: "antigravity",
			enabled: true,
			status: "ready",
			usageLimits: { windows: [{ id: "other", usedPercent: 10 }] },
		},
		60,
		NOW,
	)!;
	expect(
		evaluateCandidate(candidate, noMatchingWindowsSnap, config.thresholds)
			.health,
	).toBe("unknown");
});

test("formatting helpers cover edge cases", () => {
	expect(formatPercent(0)).toBe("0%");
	expect(formatPercent(0.874)).toBe("0.9%");
	expect(formatPercent(47.56)).toBe("48%");

	expect(formatCandidateOptions({})).toBe("-");
	expect(
		formatCandidateOptions({ thought_level: "xhigh", fastMode: false }),
	).toBe("thought_level=xhigh, fastMode=false");

	expect(formatResetCountdown(null, NOW)).toBe("");
	expect(formatResetCountdown("not-a-date", NOW)).toBe("");
	expect(formatResetCountdown("2026-11-19T07:00:00.000Z", NOW)).toBe("reset");
	expect(formatResetCountdown("2026-11-19T08:45:00.000Z", NOW)).toBe(
		"resets in 45m",
	);
	expect(formatResetCountdown("2026-11-19T11:00:00.000Z", NOW)).toBe(
		"resets in 3h",
	);
	expect(formatResetCountdown("2026-11-19T11:20:00.000Z", NOW)).toBe(
		"resets in 3h 20m",
	);
	expect(formatResetCountdown("2026-11-21T08:00:00.000Z", NOW)).toBe(
		"resets in 2d",
	);
	expect(formatResetCountdown("2026-11-21T13:00:00.000Z", NOW)).toBe(
		"resets in 2d 5h",
	);

	// Empty snapshot report & none-available rendering.
	const config = parseModelsToml(SAMPLE_TOML);
	const emptyReport = renderStatusReport(
		config,
		new Map(),
		[
			{
				tier: "judgment",
				description: "Hard",
				selected: null,
				usedLowFallback: false,
				evaluations: [],
			},
		],
		NOW,
	);
	expect(emptyReport).toContain("no enabled provider caches found");
	expect(emptyReport).toContain("NONE AVAILABLE");
});

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	parseZaiQuota,
	refreshZaiUsage,
	ZAI_USAGE_RELATIVE,
	type ZaiQuotaWindow,
} from "../lib/zaiUsage.ts";

const NOW = new Date("2026-11-19T08:00:00.000Z");

const QUOTA_PAYLOAD = {
	code: 200,
	success: true,
	data: {
		level: "max",
		limits: [
			{
				type: "CREDIT_LIMIT",
				unit: 3,
				number: 5,
				usage: 28_000,
				currentValue: 238,
				remaining: 27_761,
				percentage: 1,
				nextResetTime: 1_795_118_471_999,
			},
			{
				type: "CREDIT_LIMIT",
				unit: 6,
				number: 1,
				usage: 140_000,
				currentValue: 6_464,
				remaining: 133_535,
				percentage: 4,
				nextResetTime: 1_795_627_530_984,
			},
		],
	},
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

async function withTempHome(
	run: (homeDir: string) => Promise<void>,
): Promise<void> {
	const homeDir = await mkdtemp(join(tmpdir(), "zai-home-"));
	const previous = process.env.ZAI_CODING_PLAN_API_KEY;
	delete process.env.ZAI_CODING_PLAN_API_KEY;
	try {
		await run(homeDir);
	} finally {
		if (previous !== undefined) {
			process.env.ZAI_CODING_PLAN_API_KEY = previous;
		} else {
			delete process.env.ZAI_CODING_PLAN_API_KEY;
		}
		await rm(homeDir, { recursive: true, force: true });
	}
}

async function writeAuth(homeDir: string, key: string): Promise<void> {
	const dir = join(homeDir, ".local", "share", "opencode");
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "auth.json"),
		JSON.stringify({ "zai-coding-plan": { type: "api", key } }),
		"utf8",
	);
}

function windowIds(windows: readonly ZaiQuotaWindow[]): string[] {
	return windows.map((window) => window.id);
}

function asRecord(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("Expected a JSON object");
	}
	return value as Record<string, unknown>;
}

function windowIdsFromUnknown(value: unknown): string[] {
	if (!Array.isArray(value)) throw new Error("Expected a windows array");
	return value.map((item) => {
		const window = asRecord(item);
		return typeof window.id === "string" ? window.id : "";
	});
}

test("parseZaiQuota maps the 5-hour and weekly credit windows", () => {
	const quota = parseZaiQuota(QUOTA_PAYLOAD);

	expect(quota.planLevel).toBe("max");
	expect(windowIds(quota.windows)).toEqual(["zai_5h", "zai_weekly"]);

	const [fiveHour, weekly] = quota.windows;
	expect(fiveHour.kind).toBe("session");
	expect(fiveHour.label).toBe("Z.AI · 5-hour");
	expect(fiveHour.usedPercent).toBe(1);
	expect(fiveHour.windowDurationMins).toBe(300);
	expect(fiveHour.resetsAt).toBe("2026-11-19T20:01:11.999Z");
	expect(fiveHour.providerIds).toEqual(["zai-coding-plan"]);

	expect(weekly.kind).toBe("weekly");
	expect(weekly.usedPercent).toBe(4);
	expect(weekly.windowDurationMins).toBe(10_080);
	expect(weekly.resetsAt).toBe("2026-11-25T17:25:30.984Z");
});

test("parseZaiQuota computes percentages and ignores unusable limits", () => {
	const quota = parseZaiQuota({
		data: {
			limits: [
				{ type: "CREDIT_LIMIT", unit: 3, usage: 1_000, currentValue: 250 },
				{ type: "CREDIT_LIMIT", unit: 6, percentage: 4.5 },
				{ type: "CREDIT_LIMIT", unit: 7, percentage: 90 },
				{ type: "CREDIT_LIMIT", unit: 3, percentage: 99 },
				{ type: "TIME_LIMIT", percentage: 12 },
				"not a limit",
			],
		},
	});

	expect(quota.planLevel).toBeNull();
	expect(windowIds(quota.windows)).toEqual(["zai_5h", "zai_weekly"]);
	expect(quota.windows[0].usedPercent).toBe(25);
	expect(quota.windows[1].usedPercent).toBe(4.5);
	expect(quota.windows[0].resetsAt).toBeUndefined();

	// Legacy plans report only the 5-hour token percentage.
	const legacy = parseZaiQuota({
		data: { limits: [{ type: "TOKENS_LIMIT", percentage: 12 }] },
	});
	expect(windowIds(legacy.windows)).toEqual(["zai_5h"]);
	expect(legacy.windows[0].usedPercent).toBe(12);

	// Values are clamped, and a missing total cannot produce a percentage.
	const clamped = parseZaiQuota({
		data: {
			limits: [
				{ type: "CREDIT_LIMIT", unit: 3, percentage: 140 },
				{ type: "CREDIT_LIMIT", unit: 6, usage: 0, currentValue: 10 },
			],
		},
	});
	expect(clamped.windows[0].usedPercent).toBe(100);
	expect(clamped.windows.length).toBe(1);

	expect(parseZaiQuota(null)).toEqual({ planLevel: null, windows: [] });
	expect(parseZaiQuota({ data: "nope" })).toEqual({
		planLevel: null,
		windows: [],
	});
	expect(parseZaiQuota({ data: { level: "  ", limits: [] } })).toEqual({
		planLevel: null,
		windows: [],
	});
});

test("refreshZaiUsage writes the cache and honours the TTL", async () => {
	await withTempHome(async (homeDir) => {
		await writeAuth(homeDir, "test-key");
		let calls = 0;
		const fetchImpl = () => {
			calls += 1;
			return Promise.resolve(jsonResponse(QUOTA_PAYLOAD));
		};
		const cachePath = join(homeDir, ZAI_USAGE_RELATIVE);

		const written = await refreshZaiUsage({
			homeDir,
			now: NOW,
			fetchImpl,
		});
		expect(written.status).toBe("written");
		expect(calls).toBe(1);
		expect(written.status === "written" ? written.planLevel : null).toBe("max");

		const cache: unknown = JSON.parse(await readFile(cachePath, "utf8"));
		const record = asRecord(cache);
		expect(record.instanceId).toBe("opencode");
		expect(record.planLevel).toBe("max");
		const usage = asRecord(record.usageLimits);
		expect(usage.checkedAt).toBe(NOW.toISOString());
		expect(windowIdsFromUnknown(usage.windows)).toEqual([
			"zai_5h",
			"zai_weekly",
		]);

		const fresh = await refreshZaiUsage({
			homeDir,
			now: new Date(NOW.getTime() + 60_000),
			fetchImpl,
		});
		expect(fresh.status).toBe("fresh");
		expect(calls).toBe(1);

		const forced = await refreshZaiUsage({
			homeDir,
			now: new Date(NOW.getTime() + 60_000),
			force: true,
			fetchImpl,
		});
		expect(forced.status).toBe("written");
		expect(calls).toBe(2);
	});
});

test("refreshZaiUsage uses the env override and reports missing credentials", async () => {
	await withTempHome(async (homeDir) => {
		const missing = await refreshZaiUsage({
			homeDir,
			now: NOW,
			fetchImpl: () => Promise.reject(new Error("must not fetch")),
		});
		expect(missing.status).toBe("no-credential");

		// OAuth credentials carry no coding-plan key, so they are not usable here.
		const authDir = join(homeDir, ".local", "share", "opencode");
		await mkdir(authDir, { recursive: true });
		await writeFile(
			join(authDir, "auth.json"),
			JSON.stringify({ "zai-coding-plan": { type: "oauth", access: "x" } }),
			"utf8",
		);
		expect((await refreshZaiUsage({ homeDir, now: NOW })).status).toBe(
			"no-credential",
		);

		process.env.ZAI_CODING_PLAN_API_KEY = "env-key";
		let authorization: string | null = null;
		const fetchImpl = (_input: string | URL | Request, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			authorization = headers.get("Authorization");
			return Promise.resolve(jsonResponse(QUOTA_PAYLOAD));
		};
		const written = await refreshZaiUsage({ homeDir, now: NOW, fetchImpl });
		expect(written.status).toBe("written");
		expect<string | null>(authorization).toBe("env-key");
	});
});

test("refreshZaiUsage preserves the previous cache when a refresh fails", async () => {
	await withTempHome(async (homeDir) => {
		await writeAuth(homeDir, "test-key");
		const cachePath = join(homeDir, ZAI_USAGE_RELATIVE);
		await refreshZaiUsage({
			homeDir,
			now: NOW,
			fetchImpl: () => Promise.resolve(jsonResponse(QUOTA_PAYLOAD)),
		});
		const before = await readFile(cachePath, "utf8");

		const failed: Array<
			(input: string | URL | Request, init?: RequestInit) => Promise<Response>
		> = [
			() => Promise.reject(new Error("socket closed")),
			() => Promise.resolve(jsonResponse({}, 500)),
			() => Promise.resolve(jsonResponse({ data: { limits: [] } })),
		];

		for (const fetchImpl of failed) {
			const result = await refreshZaiUsage({
				homeDir,
				now: new Date(NOW.getTime() + 60_000),
				force: true,
				fetchImpl,
			});
			expect(result.status).toBe("failed");
			if (result.status === "failed") {
				expect(result.message).toContain("Z.AI");
				expect(result.message.includes("test-key")).toBe(false);
			}
			expect(await readFile(cachePath, "utf8")).toBe(before);
		}
	});
});

test("refreshZaiUsage repairs a corrupt cache instead of trusting it", async () => {
	await withTempHome(async (homeDir) => {
		await writeAuth(homeDir, "test-key");
		const cachePath = join(homeDir, ZAI_USAGE_RELATIVE);
		await mkdir(join(homeDir, ".config", "agents", "usage"), {
			recursive: true,
		});
		await writeFile(cachePath, "{ not json", "utf8");

		const result = await refreshZaiUsage({
			homeDir,
			now: NOW,
			fetchImpl: () => Promise.resolve(jsonResponse(QUOTA_PAYLOAD)),
		});
		expect(result.status).toBe("written");
	});
});

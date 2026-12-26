/** The on-disk format of a run, and how its score is computed. */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Tokens } from "./claude.ts";
import { EVALS_DIR } from "./tooling.ts";

export interface RunConfig {
	id: string;
	label?: string;
	/** The ref as typed and the commit it meant. Missing for a working-tree run. */
	ref?: { name: string; sha: string };
	cases: string[];
	models: string[];
	trials: number;
	effort?: string;
}

export interface TrialResult {
	case: string;
	model: string;
	trial: number;
	/** Null for an infrastructure error, which does not count towards the score. */
	pass: boolean | null;
	checks: { name: string; pass: boolean; detail?: string }[];
	turns: number;
	durationMs: number;
	tokens: Tokens;
	costUsd: number | null;
	error?: string;
}

export interface CaseSummary {
	case: string;
	model: string;
	passed: number;
	total: number;
	errors: number;
	/** Null when no trial produced a result. */
	rate: number | null;
	/** Failed checks and how often each failed. */
	failedChecks: Record<string, number>;
}

export interface Summary {
	config: RunConfig;
	/** Mean pass rate across cases, per model. */
	scores: Record<string, number | null>;
	/** Mean of the case and model pass rates. */
	overall: number | null;
	costUsd: number;
	rows: CaseSummary[];
}

/** The smoke case tests the harness, not the tooling. */
export const isScored = (caseId: string): boolean => caseId !== "smoke";

export const trialKey = (
	r: { case: string; model: string; trial: number },
): string => `${r.case}.${r.model}.${r.trial}`;

export function runDir(id: string): string {
	if (!/^\w[\w.-]*$/.test(id)) throw new Error(`invalid run id: ${id}`);
	return join(EVALS_DIR, "results", id);
}

export async function readConfig(id: string): Promise<RunConfig> {
	const path = join(runDir(id), "run.json");
	if (!existsSync(path)) throw new Error(`no such run: ${id}`);
	return (await Bun.file(path).json()) as RunConfig;
}

/** Latest result per trial: a retried trial replaces its earlier error. */
export async function readResults(
	id: string,
): Promise<Map<string, TrialResult>> {
	const file = Bun.file(join(runDir(id), "results.jsonl"));
	const results = new Map<string, TrialResult>();
	if (!(await file.exists())) return results;
	for (const line of (await file.text()).split("\n")) {
		if (line === "") continue;
		const result = JSON.parse(line) as TrialResult;
		results.set(trialKey(result), result);
	}
	return results;
}

export const mean = (values: number[]): number | null =>
	values.length === 0
		? null
		: values.reduce((sum, value) => sum + value, 0) / values.length;

export const percent = (
	rate: number | null,
): string => (rate === null ? "–" : `${Math.round(rate * 100)}%`);

export function summarize(
	config: RunConfig,
	results: Iterable<TrialResult>,
): Summary {
	const all = [...results];
	const rows = config.cases.flatMap((caseId) =>
		config.models.map((model): CaseSummary => {
			const trials = all.filter((r) => r.case === caseId && r.model === model);
			const counted = trials.filter((r) => r.pass !== null);
			const passed = counted.filter((r) => r.pass === true).length;
			const failedChecks: Record<string, number> = {};
			for (
				const failed of counted.flatMap((r) => r.checks.filter((c) => !c.pass))
			) {
				failedChecks[failed.name] = (failedChecks[failed.name] ?? 0) + 1;
			}
			return {
				case: caseId,
				model,
				passed,
				total: counted.length,
				errors: trials.length - counted.length,
				rate: counted.length === 0 ? null : passed / counted.length,
				failedChecks,
			};
		})
	);
	const scored = rows.filter((row) => isScored(row.case));
	const score = (of: CaseSummary[]): number | null =>
		mean(of.flatMap((row) => (row.rate === null ? [] : [row.rate])));
	return {
		config,
		scores: Object.fromEntries(
			config.models.map((m) => [
				m,
				score(scored.filter((row) => row.model === m)),
			]),
		),
		overall: score(scored),
		costUsd: all.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
		rows,
	};
}

export function renderSummary(s: Summary): string {
	const tooling = s.config.ref === undefined
		? "working tree"
		: `${s.config.ref.name} (${s.config.ref.sha.slice(0, 9)})`;
	const lines = [
		`# Eval run ${s.config.id}`,
		"",
		`Tooling: ${tooling}. Trials per case and model: ${s.config.trials}. Effort: ${
			s.config.effort ?? "default"
		}. List-price cost: $${s.costUsd.toFixed(2)}.`,
		"",
		`**Overall score: ${percent(s.overall)}**`,
		"",
		...Object.entries(s.scores).map(([model, score]) =>
			`- ${model}: ${percent(score)}`
		),
		"",
		"| Case | Model | Passed | Errors | Failed checks |",
		"| --- | --- | --- | --- | --- |",
		...s.rows.map((row) => {
			const failed = Object.entries(row.failedChecks).map(([name, count]) =>
				`${name} (${count})`
			).join("; ");
			return `| ${row.case} | ${row.model} | ${row.passed}/${row.total} | ${row.errors} | ${
				failed.replaceAll("|", "\\|")
			} |`;
		}),
	];
	return `${lines.join("\n")}\n`;
}

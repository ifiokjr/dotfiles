#!/usr/bin/env bun
/** Runs the eval cases. See README.md. */

import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { EvalCase } from "./lib/case.ts";
import { type InfraError, killAll, runAgent, toTrial } from "./lib/claude.ts";
import { withSlot } from "./lib/slots.ts";
import {
	isScored,
	percent,
	readConfig,
	readResults,
	renderSummary,
	type RunConfig,
	runDir,
	summarize,
	trialKey,
	type TrialResult,
} from "./lib/results.ts";
import { createSandbox, TRIALS_ROOT } from "./lib/sandbox.ts";
import { EVALS_DIR, run, snapshotTooling } from "./lib/tooling.ts";

const USAGE = `bun evals/run.ts [options]
  --cases a,b            cases to run (default: all except smoke)
  --models a,b           default: claude-sonnet-5-5,claude-opus-5-5
  --trials 3             trials per case and model
  --concurrency 8        trials running at once
  --ref origin/main      test the tooling as of a git ref (default: working tree)
  --label name           added to the run id
  --effort medium        passed to claude
  --resume <run-id>      run the missing and errored trials of a run
  --list                 list the cases
  --setup-only <case>    build one sandbox and print its path
  --check-fixtures       build every sandbox, with no model calls`;

const CASES_DIR = join(EVALS_DIR, "cases");

const message = (
	error: unknown,
): string => (error instanceof Error ? error.message : String(error));
const csv = (
	value: string,
): string[] => [
	...new Set(value.split(",").map((s) => s.trim()).filter(Boolean)),
];

function positiveInt(name: string, value: string): number {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) {
		throw new Error(`--${name} must be a positive integer`);
	}
	return parsed;
}

async function loadCase(id: string): Promise<EvalCase> {
	const path = join(CASES_DIR, id, "case.ts");
	if (!existsSync(path)) throw new Error(`no such case: ${id}`);
	const module = (await import(path)) as { default?: EvalCase };
	const evalCase = module.default;
	if (evalCase === undefined) {
		throw new Error(`${id}: case.ts has no default export`);
	}
	if (evalCase.id !== id) {
		throw new Error(
			`${id}: id is "${evalCase.id}" but must equal the directory name`,
		);
	}
	if (evalCase.checks.length === 0) throw new Error(`${id}: has no checks`);
	return evalCase;
}

/** Load every case, or report all the broken ones together. */
async function loadCases(ids: string[]): Promise<EvalCase[]> {
	const loaded = await Promise.allSettled(ids.map(loadCase));
	const errors = loaded.flatMap((
		r,
	) => (r.status === "rejected" ? [message(r.reason)] : []));
	if (errors.length > 0) {
		throw new Error(`cannot load cases:\n  ${errors.join("\n  ")}`);
	}
	return loaded.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
}

async function caseIds(): Promise<string[]> {
	const entries = await readdir(CASES_DIR, { withFileTypes: true });
	return entries
		.filter((entry) =>
			entry.isDirectory() && existsSync(join(CASES_DIR, entry.name, "case.ts"))
		)
		.map((entry) => entry.name)
		.sort();
}

function newRunId(label?: string): string {
	const stamp = new Date().toISOString().slice(0, 19).replaceAll(/[-:]/g, "")
		.replace("T", "-");
	// Two runs can start in the same second.
	const id = `${stamp}-${crypto.randomUUID().slice(0, 4)}`;
	return label === undefined ? id : `${id}-${label}`;
}

async function inPool<T>(
	items: T[],
	size: number,
	work: (item: T) => Promise<void>,
): Promise<void> {
	const queue = items.values();
	const worker = async (): Promise<void> => {
		for (const item of queue) await work(item);
	};
	await Promise.all(
		Array.from({ length: Math.min(size, items.length) }, worker),
	);
}

interface Job {
	evalCase: EvalCase;
	model: string;
	trial: number;
}

interface Outcome {
	result: TrialResult;
	usageLimit: boolean;
	retry: boolean;
	utilisation?: number;
}

async function runTrial(job: Job, config: RunConfig): Promise<Outcome> {
	const { evalCase, model, trial } = job;
	const dir = runDir(config.id);
	const started = performance.now();
	const result: TrialResult = {
		case: evalCase.id,
		model,
		trial,
		pass: null,
		checks: [],
		turns: 0,
		durationMs: 0,
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		costUsd: null,
	};
	let infra: InfraError | undefined;
	let utilisation: number | undefined;

	try {
		const path = join(TRIALS_ROOT, config.id, evalCase.id, `${model}-${trial}`);
		const sandbox = await createSandbox(path, join(dir, "tooling"), evalCase);
		const { transcript, error } = await runAgent(sandbox, evalCase, {
			model,
			effort: config.effort,
			transcriptPath: join(dir, "transcripts", `${trialKey(result)}.jsonl`),
			t3PromptPath: join(dir, "tooling", "t3.md"),
		});
		infra = error;
		utilisation = transcript.utilisation;
		result.turns = transcript.turns;
		result.tokens = transcript.tokens;
		result.costUsd = transcript.costUsd;
		result.durationMs = Math.round(performance.now() - started);
		result.error = error?.message;

		if (error === undefined) {
			const view = toTrial(sandbox, evalCase.prompt, transcript);
			for (const check of evalCase.checks) {
				const outcome = await check.run(view);
				result.checks.push({
					name: check.name,
					...(typeof outcome === "boolean" ? { pass: outcome } : outcome),
				});
			}
			result.pass = result.checks.every((check) => check.pass);
		}
	} catch (error) {
		// A broken fixture, check or judge says nothing about the agent.
		result.error = message(error);
		result.durationMs ||= Math.round(performance.now() - started);
	}
	return {
		result,
		usageLimit: infra?.usageLimit ?? false,
		retry: infra?.retry ?? false,
		utilisation,
	};
}

function progressLine(done: number, total: number, r: TrialResult): string {
	const status = r.pass === null ? "ERROR" : r.pass ? "pass " : "FAIL ";
	const failed = r.checks.filter((c) => !c.pass).map((
		c,
	) => (c.detail ? `${c.name} (${c.detail})` : c.name));
	const why = (r.error ?? failed.join("; ")).replaceAll(/\s+/g, " ").slice(
		0,
		200,
	);
	const seconds = Math.round(r.durationMs / 1000);
	return `[${done}/${total}] ${status} ${
		trialKey(r)
	} ${seconds}s ${r.turns} turns${why ? ` — ${why}` : ""}`;
}

/** Freeze the tooling and the simulated T3 prompt into the run directory. */
async function prepareRun(config: RunConfig): Promise<void> {
	const dir = runDir(config.id);
	await mkdir(join(dir, "transcripts"), { recursive: true });
	const tooling = join(dir, "tooling");
	await snapshotTooling(tooling, config.ref?.sha);
	const t3 = Bun.file(join(EVALS_DIR, "harness/t3.md"));
	if (await t3.exists()) await Bun.write(join(tooling, "t3.md"), t3);
	await Bun.write(join(dir, "run.json"), JSON.stringify(config, null, "\t"));
}

async function execute(
	config: RunConfig,
	cases: EvalCase[],
	concurrency: number,
): Promise<void> {
	const dir = runDir(config.id);
	const results = await readResults(config.id);
	const jobs: Job[] = [];
	// One trial of everything first, so a run that stops early still covers every case.
	for (let trial = 1; trial <= config.trials; trial++) {
		for (const evalCase of cases) {
			for (const model of config.models) {
				const previous = results.get(
					trialKey({ case: evalCase.id, model, trial }),
				);
				if (previous === undefined || previous.pass === null) {
					jobs.push({ evalCase, model, trial });
				}
			}
		}
	}
	console.log(
		`run ${config.id}: ${jobs.length} trials, sandboxes in ${
			join(TRIALS_ROOT, config.id)
		}`,
	);

	let done = 0;
	let stopped = false;
	const usage: number[] = [];
	await inPool(jobs, concurrency, async (job) => {
		if (stopped) return;
		let outcome = await withSlot(() => runTrial(job, config));
		for (let attempt = 1; outcome.retry && attempt <= 5; attempt++) {
			await Bun.sleep(attempt * 15_000 * (0.5 + Math.random()));
			outcome = await withSlot(() => runTrial(job, config));
		}
		const { result, usageLimit, utilisation } = outcome;
		await appendFile(join(dir, "results.jsonl"), `${JSON.stringify(result)}\n`);
		results.set(trialKey(result), result);
		if (utilisation !== undefined) {
			if (usage.length === 0) {
				console.log(`rate limit utilisation (first): ${percent(utilisation)}`);
			}
			usage.push(utilisation);
		}
		console.log(progressLine(++done, jobs.length, result));
		if (usageLimit && !stopped) {
			stopped = true;
			console.log("usage limit reached: no new trials will start");
		}
	});

	const last = usage.at(-1);
	if (last !== undefined) {
		console.log(`rate limit utilisation (last): ${percent(last)}`);
	}

	const summary = summarize(config, results.values());
	const markdown = renderSummary(summary);
	await Bun.write(
		join(dir, "summary.json"),
		JSON.stringify(summary, null, "\t"),
	);
	await Bun.write(join(dir, "summary.md"), markdown);
	console.log(`\n${markdown}\n${join(dir, "summary.md")}`);

	const missing = config.cases.length * config.models.length * config.trials -
		[...results.values()].filter((r) => r.pass !== null).length;
	if (missing > 0) {
		console.log(
			`${missing} trials have no result. Retry them with: bun evals/run.ts --resume ${config.id}`,
		);
		process.exitCode = 1;
	}
}

async function buildFixtures(cases: EvalCase[]): Promise<void> {
	const id = newRunId("fixtures");
	const tooling = join(runDir(id), "tooling");
	await snapshotTooling(tooling);
	await inPool(cases, 8, async (evalCase) => {
		try {
			const sandbox = await createSandbox(
				join(TRIALS_ROOT, id, evalCase.id, "setup"),
				tooling,
				evalCase,
			);
			console.log(`ok    ${evalCase.id}  ${sandbox.trial}`);
		} catch (error) {
			console.log(`ERROR ${evalCase.id}  ${message(error)}`);
			process.exitCode = 1;
		}
	});
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			cases: { type: "string" },
			models: { type: "string", default: "claude-sonnet-5-5,claude-opus-5-5" },
			trials: { type: "string", default: "3" },
			concurrency: { type: "string", default: "8" },
			ref: { type: "string" },
			label: { type: "string" },
			effort: { type: "string" },
			resume: { type: "string" },
			list: { type: "boolean", default: false },
			"setup-only": { type: "string" },
			"check-fixtures": { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	if (values.help) return console.log(USAGE);

	const setupOnly = values["setup-only"];
	if (setupOnly !== undefined) {
		return buildFixtures([await loadCase(setupOnly)]);
	}

	const named = values.cases === undefined ? undefined : csv(values.cases);
	if (values.list) {
		for (const c of await loadCases(named ?? (await caseIds()))) {
			console.log(
				`${c.id}  [${c.category}, ${c.history.threads} threads]  ${c.title}`,
			);
		}
		return;
	}
	if (values["check-fixtures"]) {
		return buildFixtures(await loadCases(named ?? (await caseIds())));
	}

	const concurrency = positiveInt("concurrency", values.concurrency);
	if (values.resume !== undefined) {
		const config = await readConfig(values.resume);
		return execute(config, await loadCases(config.cases), concurrency);
	}

	const cases = await loadCases(named ?? (await caseIds()).filter(isScored));
	const config: RunConfig = {
		id: newRunId(values.label),
		label: values.label,
		ref: values.ref === undefined ? undefined : {
			name: values.ref,
			sha: await run([
				"git",
				"rev-parse",
				"--verify",
				`${values.ref}^{commit}`,
			]),
		},
		cases: cases.map((c) => c.id),
		models: csv(values.models),
		trials: positiveInt("trials", values.trials),
		effort: values.effort,
	};
	if (config.cases.length === 0 || config.models.length === 0) {
		throw new Error("nothing to run");
	}
	await prepareRun(config);
	return execute(config, cases, concurrency);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		killAll();
		process.exit(130);
	});
}

try {
	await main();
} catch (error) {
	console.error(message(error));
	process.exitCode = 1;
}

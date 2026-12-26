#!/usr/bin/env bun
/** Compares two runs: `bun evals/report.ts <runA> <runB>`. */

import {
	type CaseSummary,
	isScored,
	mean,
	percent,
	readConfig,
	readResults,
	summarize,
	type Summary,
} from "./lib/results.ts";

const load = async (id: string): Promise<Summary> =>
	summarize(await readConfig(id), (await readResults(id)).values());

const rowKey = (row: CaseSummary): string => `${row.case} | ${row.model}`;

function delta(a: number | null, b: number | null): string {
	if (a === null || b === null) return "–";
	const points = Math.round((b - a) * 100);
	return points > 0 ? `+${points}` : String(points);
}

const [idA, idB] = process.argv.slice(2);
if (idA === undefined || idB === undefined) {
	console.error("usage: bun evals/report.ts <runA> <runB>");
	process.exit(1);
}

try {
	const [a, b] = await Promise.all([load(idA), load(idB)]);
	const rowsA = new Map(a.rows.map((row) => [rowKey(row), row]));
	const rowsB = new Map(b.rows.map((row) => [rowKey(row), row]));
	const cell = (row: CaseSummary | undefined): string =>
		row === undefined || row.rate === null
			? "–"
			: `${percent(row.rate)} (${row.passed}/${row.total})`;

	console.log(`A: ${idA}\nB: ${idB}\n`);
	console.log(
		"| Case | Model | A | B | Delta |\n| --- | --- | --- | --- | --- |",
	);
	for (const key of new Set([...rowsA.keys(), ...rowsB.keys()])) {
		const [rowA, rowB] = [rowsA.get(key), rowsB.get(key)];
		console.log(
			`| ${key} | ${cell(rowA)} | ${cell(rowB)} | ${
				delta(rowA?.rate ?? null, rowB?.rate ?? null)
			} |`,
		);
	}

	// Only rows with a result in both runs, so a case missing from one run cannot move the score.
	const pairs = [...rowsA].flatMap(([key, rowA]) => {
		const rateB = rowsB.get(key)?.rate ?? null;
		return isScored(rowA.case) && rowA.rate !== null && rateB !== null
			? [[rowA.rate, rateB] as const]
			: [];
	});
	const scoreA = mean(pairs.map(([rate]) => rate));
	const scoreB = mean(pairs.map(([, rate]) => rate));
	console.log(
		`\nOverall (${pairs.length} shared rows): ${percent(scoreA)} -> ${
			percent(scoreB)
		} (${delta(scoreA, scoreB)} points)`,
	);
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}

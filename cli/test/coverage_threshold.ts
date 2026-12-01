import { readFile } from "node:fs/promises";

const [lcovPath, thresholdInput] = process.argv.slice(2);

if (!lcovPath || !thresholdInput) {
	console.error(
		"Usage: bun test/coverage_threshold.ts <lcov.info> <line-threshold>",
	);
	process.exit(2);
}

const threshold = Number(thresholdInput);

if (!Number.isFinite(threshold)) {
	console.error(`Invalid coverage threshold: ${thresholdInput}`);
	process.exit(2);
}

function isIncludedSource(sourceFile: string): boolean {
	const normalized = sourceFile.replaceAll("\\", "/");
	if (normalized.includes("/commands/") || normalized.startsWith("commands/")) {
		return false;
	}
	if (normalized.includes("/test/") || normalized.startsWith("test/")) {
		return false;
	}
	if (normalized.includes("/scripts/") || normalized.startsWith("scripts/")) {
		return false;
	}
	if (normalized.endsWith("/main.ts") || normalized === "main.ts") {
		return false;
	}
	return normalized.includes("/lib/") || normalized.startsWith("lib/") ||
		normalized.endsWith("/cli.ts") || normalized === "cli.ts";
}

const lcov = await readFile(lcovPath, "utf8");
let found = 0;
let hit = 0;
let includeRecord = false;

for (const line of lcov.split("\n")) {
	if (line.startsWith("SF:")) {
		includeRecord = isIncludedSource(line.slice(3).trim());
		continue;
	}
	if (line === "end_of_record") {
		includeRecord = false;
		continue;
	}
	if (!includeRecord) continue;

	if (line.startsWith("LF:")) {
		found += Number(line.slice(3));
	}
	if (line.startsWith("LH:")) {
		hit += Number(line.slice(3));
	}
}

if (found <= 0) {
	console.error("Coverage report did not include any lines");
	process.exit(1);
}

const coverage = (hit / found) * 100;
const formatted = coverage.toFixed(2);

console.log(`Line coverage: ${formatted}% (${hit}/${found})`);

if (coverage < threshold) {
	console.error(`Line coverage ${formatted}% is below required ${threshold}%`);
	process.exit(1);
}

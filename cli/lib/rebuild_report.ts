/**
 * End-of-run rebuild report.
 *
 * Every rebuild prints a per-step summary and atomically writes
 * `~/.local/state/dotfiles/last-rebuild.json`. The summary exists because a
 * rebuild is not one operation: checkout update, flake check, build,
 * activation, CLI self-install, and shell integrations can each fail
 * independently, and Tuckr symlinks can expose checkout changes before the
 * Nix generation switches. Recording the checkout revision separately from
 * the activation outcome keeps those two facts from being conflated.
 */

import { rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { printHeader, printInfo, printWarning } from "./config.ts";
import { ensureDir } from "./fs.ts";
import { formatDuration } from "./rebuild_log.ts";

/** Status of one rebuild step. */
export type RebuildStepStatus = "OK" | "SKIPPED" | "DEGRADED" | "FAILED";

/** The steps every rebuild reports on, in execution order. */
export const REBUILD_STEP_NAMES = [
	"update",
	"check",
	"build",
	"activate",
	"self-install",
	"shell-integrations",
] as const;

/** Name of one rebuild step. */
export type RebuildStepName = typeof REBUILD_STEP_NAMES[number];

/** One step's outcome. */
export interface RebuildStepReport {
	name: RebuildStepName;
	status: RebuildStepStatus;
	durationMs: number;
	detail?: string;
}

/** Activation is reported separately from the checkout revision. */
export interface RebuildActivationReport {
	status: RebuildStepStatus;
	/** The `/nix/store` path that was activated, when one was built. */
	path: string | null;
	/** The active generation link target after activation, best effort. */
	generation: string | null;
	detail?: string;
}

/** The JSON document written to `last-rebuild.json`. */
export interface RebuildReport {
	timestamp: string;
	/** Checkout revision the rebuild ran against. */
	rev: string | null;
	/** Branch name, or null for a detached HEAD. */
	ref: string | null;
	exitCode: number;
	steps: RebuildStepReport[];
	activation: RebuildActivationReport;
	/** Out-link the build produced (`last-build`). */
	outputPath: string | null;
}

/** Absolute path of the machine-local rebuild report. */
export function rebuildReportPath(home = process.env.HOME ?? ""): string {
	return join(home, ".local/state/dotfiles/last-rebuild.json");
}

/** Write the report atomically: temp file on the same filesystem, then rename. */
export async function writeRebuildReport(
	path: string,
	report: RebuildReport,
): Promise<void> {
	await ensureDir(dirname(path));
	const temporary = `${path}.${crypto.randomUUID()}.tmp`;
	await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	try {
		await rename(temporary, path);
	} catch (error) {
		// A failed rename must not leave a stray temp file behind.
		await rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
}

/** Options for `RebuildReporter`. */
export interface RebuildReporterOptions {
	path?: string;
	home?: string;
	/** Clock override for deterministic tests. */
	now?: () => number;
}

/**
 * Collect step outcomes, then print and persist one summary.
 *
 * Recording a step twice keeps the last value; steps that never ran are
 * filled in as SKIPPED when the run finishes so the report always describes
 * all six steps.
 */
export class RebuildReporter {
	readonly timestamp: string;
	readonly #path: string;
	readonly #now: () => number;
	readonly #steps = new Map<RebuildStepName, RebuildStepReport>();
	#rev: string | null = null;
	#ref: string | null = null;
	#outputPath: string | null = null;
	#activation: RebuildActivationReport = {
		generation: null,
		path: null,
		status: "SKIPPED",
	};

	constructor(options: RebuildReporterOptions = {}) {
		this.#now = options.now ?? (() => Date.now());
		this.#path = options.path ?? rebuildReportPath(options.home);
		this.timestamp = new Date(this.#now()).toISOString();
	}

	/** Record the checkout revision and branch the run is based on. */
	setCheckout(rev: string | null, ref: string | null): void {
		this.#rev = rev || null;
		this.#ref = ref || null;
	}

	/** Record the out-link the build wrote. */
	setOutputPath(path: string | null): void {
		this.#outputPath = path;
	}

	/** Record the activation outcome separately from the step list. */
	setActivation(activation: RebuildActivationReport): void {
		this.#activation = activation;
	}

	/** Record one step outcome. */
	record(
		name: RebuildStepName,
		status: RebuildStepStatus,
		durationMs: number,
		detail?: string,
	): void {
		this.#steps.set(name, {
			durationMs: Math.max(0, Math.round(durationMs)),
			detail,
			name,
			status,
		});
	}

	/** Build the JSON document, filling unreached steps with SKIPPED. */
	toReport(exitCode: number): RebuildReport {
		const steps = REBUILD_STEP_NAMES.map((name) =>
			this.#steps.get(name) ?? {
				durationMs: 0,
				detail: "not reached",
				name,
				status: "SKIPPED" as const,
			}
		);

		return {
			activation: this.#activation,
			exitCode,
			outputPath: this.#outputPath,
			ref: this.#ref,
			rev: this.#rev,
			steps,
			timestamp: this.timestamp,
		};
	}

	/** Human-readable summary lines, one per step plus checkout/activation. */
	summaryLines(exitCode: number): string[] {
		const report = this.toReport(exitCode);
		const lines = report.steps.map((step) =>
			`  ${step.name}: ${step.status}${
				step.detail ? ` (${step.detail})` : ""
			} [${formatDuration(step.durationMs)}]`
		);

		lines.push(
			`  checkout: ${report.rev ?? "unknown"}${
				report.ref ? ` (${report.ref})` : " (detached)"
			}`,
		);
		lines.push(
			`  activation: ${report.activation.status}${
				report.activation.path ? ` ${report.activation.path}` : ""
			}${
				report.activation.generation
					? ` -> ${report.activation.generation}`
					: ""
			}`,
		);
		return lines;
	}

	/**
	 * Print the summary and write the report. Reporting never fails the
	 * rebuild: a disk error becomes a warning and the run keeps its exit code.
	 */
	async finish(exitCode: number): Promise<RebuildReport> {
		const report = this.toReport(exitCode);

		printHeader("Rebuild summary");
		for (const line of this.summaryLines(exitCode)) console.log(line);

		try {
			await writeRebuildReport(this.#path, report);
			printInfo(`Wrote rebuild report to ${this.#path}`);
		} catch (error) {
			printWarning(
				`Could not write the rebuild report to ${this.#path}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}

		return report;
	}
}

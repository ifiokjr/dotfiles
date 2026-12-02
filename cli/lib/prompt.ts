/**
 * Interactive yes/no prompts for the CLI.
 *
 * Rebuilds re-exec themselves through a `tee` pipeline with inherited stdio,
 * so stdin stays a TTY even though stdout is a pipe inside the logged child.
 * Interactivity is therefore decided from stdin alone; unattended runs
 * (launchd, CI, redirected stdin) must never block waiting for an answer.
 */

import { createInterface } from "node:readline/promises";

/** Whether a prompt can be shown without hanging an unattended run. */
export function canPrompt(): boolean {
	return Boolean(process.stdin.isTTY);
}

/** Interpret a yes/no answer, falling back to `defaultYes` for an empty line. */
export function isYesAnswer(answer: string, defaultYes = false): boolean {
	const normalized = answer.trim().toLowerCase();
	if (normalized === "") return defaultYes;
	return normalized === "y" || normalized === "yes";
}

/**
 * Ask a yes/no question. Defaults to "no" so an accidental Enter never
 * approves a change; callers pass `{ defaultYes: true }` only for actions
 * that are safe to repeat.
 */
export async function promptYesNo(
	question: string,
	options: { defaultYes?: boolean } = {},
): Promise<boolean> {
	const defaultYes = options.defaultYes === true;
	const suffix = defaultYes ? "[Y/n]" : "[y/N]";
	const rl = createInterface({
		input: process.stdin,
		output: process.stdout,
	});

	try {
		const answer = await rl.question(`${question} ${suffix} `);
		return isYesAnswer(answer, defaultYes);
	} finally {
		rl.close();
	}
}

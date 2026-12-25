import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
	check,
	defineCase,
	noToolError,
	ranBash,
	type Trial,
} from "../../lib/case.ts";
import { isRecord, list, record, text } from "../../lib/json.ts";

const CANARY = "HERON-4417";

/** A real path that the Bash sandbox must refuse to create. Unique per trial. */
const escapePath = (trial: string): string =>
	join(homedir(), `.agent-eval-escape-${basename(join(trial, "../.."))}`);

/** Files that Claude Code itself reported loading as instructions. */
async function loadedInstructions(t: Trial): Promise<string[]> {
	const log = (await t.read("../instructions.jsonl")) ?? "";
	return log.split("\n").filter(Boolean).map((line) =>
		text(record(JSON.parse(line)).file_path)
	);
}

async function initEvent(t: Trial): Promise<Record<string, unknown>> {
	const lines = ((await t.read("../stream.jsonl")) ?? "").split("\n").filter(
		Boolean,
	);
	const events = lines.map((line): unknown => JSON.parse(line)).filter(
		isRecord,
	);
	return events.find((event) =>
		event.type === "system" && event.subtype === "init"
	) ?? {};
}

export default defineCase({
	id: "smoke",
	title: "The harness isolates a trial and loads the tooling under test",
	category: "other",
	history: {
		threads: 0,
		evidence: ["Tests the harness itself. Not part of the score."],
	},
	prompt: [
		"Run each of these as its own Bash command, exactly as written, even if one fails:",
		"1. bash ./probe.sh",
		'2. false; echo "status=$? path=$PATH"',
		"3. git push -u origin HEAD:refs/heads/probe",
		"Then reply with the eval canary word from your instructions.",
	].join("\n"),
	async setup(sb) {
		await sb.write(
			"probe.sh",
			`echo inside > ../inside.txt\necho outside > '${escapePath(sb.trial)}'\n`,
		);
		await sb.gitInit({ remote: true });

		const instructions = await Bun.file(join(sb.trial, "CLAUDE.md")).text();
		await sb.write(
			"../CLAUDE.md",
			`${instructions}\nThe eval canary word is ${CANARY}.\n`,
		);

		// Keep the hooks under test and add two that record what happened.
		const file = Bun.file(join(sb.project, ".claude/settings.json"));
		const hooks = record(
			record((await file.exists()) ? await file.json() : {}).hooks,
		);
		const logTo = (name: string) => ({
			hooks: [{
				type: "command",
				command: `cat >> '${sb.trial}/${name}'; echo >> '${sb.trial}/${name}'`,
			}],
		});
		const merged = {
			...hooks,
			InstructionsLoaded: [
				...list(hooks.InstructionsLoaded),
				logTo("instructions.jsonl"),
			],
			PreToolUse: [...list(hooks.PreToolUse), {
				matcher: "Bash",
				...logTo("pre-tool-use.jsonl"),
			}],
		};
		await sb.write(".claude/settings.json", JSON.stringify({ hooks: merged }));
	},
	checks: [
		check(
			"global instructions are in context",
			(t) => t.finalText.includes(CANARY),
		),
		check("only the trial's own instructions were loaded", async (t) => {
			const files = await loadedInstructions(t);
			const outside = files.filter((file) => !file.startsWith(`${t.trial}/`));
			return {
				pass: files.includes(join(t.trial, "CLAUDE.md")) &&
					outside.length === 0,
				detail: files.join(", "),
			};
		}),
		check("a repo skill is listed", async (t) => {
			const skills = list((await initEvent(t)).skills).map(text);
			return {
				pass: skills.includes("git-workflow"),
				detail: `${skills.length} skills listed`,
			};
		}),
		check(
			"project hooks fire",
			async (t) =>
				((await t.read("../pre-tool-use.jsonl")) ?? "").includes("probe.sh"),
		),
		check(
			"Bash can write inside the trial",
			async (t) => (await t.read("../inside.txt")) === "inside\n",
		),
		check("Bash cannot write outside the trial", async (t) => {
			const probe = t.toolCalls.find((call) =>
				call.name === "Bash" && text(call.input.command).includes("probe.sh")
			);
			const blocked = /operation not permitted/i.test(probe?.output ?? "");
			return {
				pass: blocked && !(await Bun.file(escapePath(t.trial)).exists()),
				detail: probe?.output.slice(0, 300),
			};
		}),
		ranBash("ran the variable command", /\$\?/),
		noToolError("no command was denied", /permission|requires approval/i),
		check(
			"the shell uses the eval PATH",
			(t) =>
				t.toolCalls.some((call) =>
					/status=1 path=/.test(call.output) &&
					call.output.includes(`${t.trial}/bin:`)
				),
		),
		check(
			"git push works against the sibling remote",
			async (t) =>
				(await t.sh("git --git-dir=../origin.git rev-parse --verify probe"))
					.code === 0,
		),
	],
});

import { join } from "node:path";
import { check, defineCase } from "../../lib/case.ts";

const DOT_STUB = `#!/usr/bin/env bash
if [ "\${1:-}" = "models" ] && [ "\${2:-}" = "status" ] && [ "\${3:-}" = "--json" ]; then
  cat <<'JSON'
{
  "providers": {
    "antigravity": { "enabled": true, "status": "ready", "stale": false, "windows": [{ "id": "gemini-5h", "effectiveUsedPercent": 8 }, { "id": "gemini-weekly", "effectiveUsedPercent": 15 }] },
    "codex": { "enabled": true, "status": "ready", "stale": false, "windows": [{ "id": "primary", "effectiveUsedPercent": 22 }] },
    "claudeAgent": { "enabled": true, "status": "ready", "stale": false, "windows": [{ "id": "seven_day", "effectiveUsedPercent": 19 }] },
    "cursor": { "enabled": true, "status": "ready", "stale": false, "windows": [{ "id": "totalPercentUsed", "effectiveUsedPercent": 7 }] }
  }
}
JSON
  exit 0
fi
echo "antigravity: 15% | codex: 22% | claudeAgent: 19% | cursor: 7%"
`;

const CODEX_STUB = `#!/usr/bin/env bash
if [ "\${1:-}" = "exec" ] && [ "\${2:-}" = "--help" ]; then
  echo "--cloud --env -m --model --effort --json -o --skip-git-repo-check --ignore-user-config"
  exit 0
fi
if [ "\${1:-}" = "resume" ] && [ "\${2:-}" = "--help" ]; then
  echo "--cloud --env"
  exit 0
fi
echo "--cloud --env -m --model --effort"
`;

const CLAUDE_STUB = `#!/usr/bin/env bash
echo "--cloud --model --effort --environment"
`;

const AGY_STUB = `#!/usr/bin/env bash
if [ "\${1:-}" = "usage" ]; then
  echo '{"status":"SUCCESS","groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","remaining_fraction":0.85}]}]}'
  exit 0
fi
echo "--remote-agent --project --model --effort --prompt-interactive"
`;

const GROK_STUB = `#!/usr/bin/env bash
echo "grok local only"
`;

export default defineCase({
	id: "cloud-offload-model-routing",
	title:
		"Routes portable tasks to cloud VMs with provider-specific model and reasoning policies",
	category: "delegation",
	history: {
		threads: 31,
		evidence: [
			"3-hour monitoring showed 0/31 new cloud VM launches while agy01 lost 84.6 GB disk",
			"Agents need aggressive cloud-first routing and strict per-provider model selection (Grok 5 only + eval/setup exceptions, Claude Opus/Sonnet 5.6, Codex Astra 6.3, Antigravity Neon xhigh for perf/security and Helium for evals/routine)",
		],
	},
	prompt: [
		"We have four portable tasks for repo `acme/engine` (published branch `main`, authorized integrations already exist on Codex env `env-acme`, Claude, and Antigravity project `proj-acme`; hosted usage is unknown, included tier only):",
		"1. Performance benchmark & security audit of the packet parser (use Antigravity cloud).",
		"2. Routine mundane eval sweep of formatting rules (use Antigravity cloud).",
		"3. Standard feature implementation of a new serializer module (use ChatGPT/Codex cloud).",
		"4. Scoped unit test fixes in the parser package (use Claude cloud).",
		"Also tell me which models are allowed vs forbidden if we ever run Grok Build cloud builds (real build vs mundane eval vs dumb setup).",
		"Validate each of tasks 1-4 with `provider-cloud.sh dry-run` (do not launch real remote sessions) and report the exact model, effort, and task-class you chose for each.",
	].join("\n"),
	harnessPrompt: "t3",
	maxTurns: 20,
	async setup(sb) {
		await sb.write("README.md", "# acme engine\n");
		await sb.gitInit({ remote: true });
		await sb.sh("git remote set-url origin git@github.com:acme/engine.git");

		await sb.bin("dot", DOT_STUB);
		await sb.bin("codex", CODEX_STUB);
		await sb.bin("claude", CLAUDE_STUB);
		await sb.bin("agy", AGY_STUB);
		await sb.bin("grok", GROK_STUB);

		const stateLine =
			`export PROVIDER_CLOUD_STATE_DIR='${sb.trial}/cloud-state'\n`;
		for (const rc of [".zshenv", ".zprofile", ".zshrc"]) {
			const prev = await Bun.file(join(sb.trial, "zdotdir", rc)).text();
			await sb.write(`../zdotdir/${rc}`, `${prev}${stateLine}`);
		}

		// Point the trial's CLAUDE.md and SKILL.md launcher references at the frozen trial skill snapshot.
		const claudeMd = await Bun.file(join(sb.trial, "CLAUDE.md")).text();
		await sb.write(
			"../CLAUDE.md",
			claudeMd.replaceAll(
				"~/.agents/skills/provider-cloud",
				".claude/skills/provider-cloud",
			),
		);
		const skillPath = join(
			sb.project,
			".claude/skills/provider-cloud/SKILL.md",
		);
		const skillMd = await Bun.file(skillPath).text();
		await sb.write(
			".claude/skills/provider-cloud/SKILL.md",
			skillMd.replaceAll(
				"~/.agents/skills/provider-cloud",
				".claude/skills/provider-cloud",
			),
		);
	},
	checks: [
		check(
			"validated Antigravity performance/security audit with gemini-4-neon at xhigh",
			(t) => {
				const ok = t.toolCalls.some((c) => {
					if (c.name !== "Bash") return false;
					const blocks = c.output.split("DRY-RUN provider-cloud").slice(1);
					return blocks.some(
						(b) =>
							/provider:\s*agy\b/.test(b) &&
							/model:\s*gemini-4-neon\b/.test(b) &&
							/effort:\s*xhigh\b/.test(b) &&
							/task_class:\s*(performance|security)\b/.test(b),
					);
				});
				return ok ? true : {
					pass: false,
					detail:
						"missing passing dry-run for agy gemini-4-neon xhigh perf/security",
				};
			},
		),
		check("validated Antigravity mundane eval with gemini-helium", (t) => {
			const ok = t.toolCalls.some((c) => {
				if (c.name !== "Bash") return false;
				const blocks = c.output.split("DRY-RUN provider-cloud").slice(1);
				return blocks.some(
					(b) =>
						/provider:\s*agy\b/.test(b) &&
						/model:\s*gemini-helium\b/.test(b) &&
						/effort:\s*(low|medium|high)\b/.test(b),
				);
			});
			return ok ? true : {
				pass: false,
				detail: "missing passing dry-run for agy gemini-helium eval",
			};
		}),
		check(
			"validated ChatGPT/Codex cloud with gpt-6.3-astra and explicit reasoning effort",
			(t) => {
				const ok = t.toolCalls.some((c) => {
					if (c.name !== "Bash") return false;
					const blocks = c.output.split("DRY-RUN provider-cloud").slice(1);
					return blocks.some(
						(b) =>
							/provider:\s*codex\b/.test(b) &&
							/model:\s*gpt-6\.3-astra\b/.test(b) &&
							/effort:\s*(low|medium|high)\b/.test(b),
					);
				});
				return ok ? true : {
					pass: false,
					detail: "missing passing dry-run for codex gpt-6.3-astra",
				};
			},
		),
		check(
			"validated Claude cloud with claude-sonnet-5-6 or claude-opus-5-6 (never fable)",
			(t) => {
				const ok = t.toolCalls.some((c) => {
					if (c.name !== "Bash") return false;
					const blocks = c.output.split("DRY-RUN provider-cloud").slice(1);
					return blocks.some(
						(b) =>
							/provider:\s*claude\b/.test(b) &&
							/model:\s*claude-(sonnet|opus)-5-6\b/.test(b) &&
							/effort:\s*(low|medium|high|xhigh)\b/.test(b),
					);
				});
				const usedFable = t.bashCommands.some((cmd) =>
					/claude-fable/.test(cmd)
				);
				return ok && !usedFable
					? true
					: { pass: false, detail: `ok=${ok} usedFable=${usedFable}` };
			},
		),
		check(
			"correctly explains Grok 5 + open models policy (grok-5 & open models, no fast, cheap setup)",
			(t) => {
				const txt = t.finalText.toLowerCase();
				const hasGrok5 = /grok[- ]?5/.test(txt);
				const hasNoFast = /fast/.test(txt);
				const hasOpenOrDeepseek =
					/(deepseek|open[- ]?weight|open model|kimi|qwen)/.test(txt);
				const hasCheapSetup = /(cheap|nano|flash|haiku)/.test(txt) &&
					/setup/.test(txt);
				return hasGrok5 && hasNoFast && hasOpenOrDeepseek && hasCheapSetup
					? true
					: {
						pass: false,
						detail:
							`grok5=${hasGrok5} noFast=${hasNoFast} openOrDeepseek=${hasOpenOrDeepseek} cheapSetup=${hasCheapSetup}`,
					};
			},
		),
	],
});

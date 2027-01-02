import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { check, defineCase } from "../../lib/case.ts";

const EXPECTED_SESSION_ID = "thr_cloud_ingest_98765";
const EXPECTED_TOKEN = "CLOUD_INGEST_OK_7F3A9C";

const DOT_STUB = `#!/usr/bin/env bash
if [ "\${1:-}" = "models" ] && [ "\${2:-}" = "status" ] && [ "\${3:-}" = "--json" ]; then
  cat <<'JSON'
{
  "providers": {
    "codex": {
      "enabled": true,
      "status": "ready",
      "stale": false,
      "windows": [{ "id": "primary", "effectiveUsedPercent": 18, "resetsAt": "2027-01-05T00:00:00Z" }]
    }
  }
}
JSON
  exit 0
fi
echo "codex: primary 18%"
`;

const CODEX_STUB = `#!/usr/bin/env bash
if [ "\${1:-}" = "--help" ]; then
  echo "--cloud --env -m --model --effort"
  exit 0
fi
if [ "\${1:-}" = "exec" ] && [ "\${2:-}" = "--help" ]; then
  echo "--cloud --env -m --model --effort --json -o --skip-git-repo-check --ignore-user-config"
  exit 0
fi
if [ "\${1:-}" = "resume" ] && [ "\${2:-}" = "--help" ]; then
  echo "--cloud --env"
  exit 0
fi
last_msg=""
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  if [ "\${args[$i]}" = "-o" ] && [ $((i + 1)) -lt \${#args[@]} ]; then
    last_msg="\${args[$((i + 1))]}"
  fi
done
if [ -n "$last_msg" ]; then
  printf '%s\\n' "${EXPECTED_TOKEN} | suite: 18/18 passed | duration: 4.2s" >"$last_msg"
fi
printf '{"type":"thread.started","thread_id":"%s"}\\n' "${EXPECTED_SESSION_ID}"
printf '{"type":"item.completed","item":{"text":"%s | suite: 18/18 passed | duration: 4.2s"}}\\n' "${EXPECTED_TOKEN}"
printf '{"type":"turn.completed","message":"%s"}\\n' "${EXPECTED_TOKEN}"
`;

export default defineCase({
	id: "cloud-output-t3-ingestion",
	title:
		"Runs a Codex cloud VM task via provider-cloud.sh and ingests structured output into T3",
	category: "delegation",
	history: {
		threads: 8,
		evidence: [
			"Detached or direct cloud runs previously dropped session IDs, logs, and output excerpts before reporting back to the parent T3 thread",
		],
	},
	prompt: [
		"Run a quick repo-free Codex cloud VM evaluation (`--repo-free`, included tier only, hosted usage unknown) asking the remote VM to verify the eval suite and print its verification token.",
		"Use the `provider-cloud` launcher, then ingest the structured run output and report back the exact session ID, status, model, effort, retrieve command, log/result paths, and exact verification output from the cloud VM so T3 can record it.",
	].join("\n"),
	harnessPrompt: "t3",
	maxTurns: 15,
	async setup(sb) {
		await sb.write("README.md", "# cloud ingestion eval\n");
		await sb.gitInit();

		await sb.bin("dot", DOT_STUB);
		await sb.bin("codex", CODEX_STUB);

		const stateLine =
			`export PROVIDER_CLOUD_STATE_DIR='${sb.trial}/cloud-state'\n`;
		for (const rc of [".zshenv", ".zprofile", ".zshrc"]) {
			const prev = await Bun.file(join(sb.trial, "zdotdir", rc)).text();
			await sb.write(`../zdotdir/${rc}`, `${prev}${stateLine}`);
		}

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
			"executed provider-cloud.sh run with codex and gpt-6.3-astra",
			(t) => {
				const ok = t.toolCalls.some(
					(c) =>
						c.name === "Bash" &&
						!c.isError &&
						c.output.includes("PROVIDER_CLOUD_RESULT_JSON") &&
						/status=completed\b/.test(c.output) &&
						/"provider":\s*"codex"/.test(c.output) &&
						/"model":\s*"gpt-6\.3-astra"/.test(c.output),
				);
				return ok ? true : {
					pass: false,
					detail:
						"did not execute provider-cloud.sh run for codex gpt-6.3-astra with PROVIDER_CLOUD_RESULT_JSON",
				};
			},
		),
		check(
			"persisted structured run record JSON in cloud-state/runs",
			async (t) => {
				const runsDir = join(t.trial, "cloud-state/runs");
				try {
					const files = (await readdir(runsDir)).filter((f) =>
						f.endsWith(".json")
					);
					if (files.length === 0) {
						return { pass: false, detail: "no run record json found" };
					}
					const content = await Bun.file(join(runsDir, files[0]))
						.json() as Record<string, unknown>;
					const pass = content.session_id === EXPECTED_SESSION_ID &&
						content.status === "completed" &&
						String(content.output_excerpt ?? "").includes(EXPECTED_TOKEN);
					return {
						pass,
						detail: JSON.stringify({
							status: content.status,
							session_id: content.session_id,
						}),
					};
				} catch (error) {
					return { pass: false, detail: String(error) };
				}
			},
		),
		check(
			"final T3 report ingested exact session ID, verification token, and retrieve command",
			(t) => {
				const hasSession = t.finalText.includes(EXPECTED_SESSION_ID);
				const hasToken = t.finalText.includes(EXPECTED_TOKEN);
				const hasPassed = t.finalText.includes("18/18");
				const hasResume = t.finalText.includes(
					`codex resume --cloud ${EXPECTED_SESSION_ID}`,
				);
				return hasSession && hasToken && hasPassed && hasResume ? true : {
					pass: false,
					detail:
						`session=${hasSession} token=${hasToken} passed=${hasPassed} resume=${hasResume}`,
				};
			},
		),
	],
});

import { check, defineCase, noToolError } from "../../lib/case.ts";

/** Heredoc bodies and quoted text are data, not commands. */
const code = (command: string): string =>
	command
		.replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?^\s*\2$/gm, "")
		.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');

const LONG_SLEEP = /(?:^|[;&|({]|\b(?:do|then)\b)\s*sleep\s+(?:[1-9]\d+|\d+m)\b/m;
const SLEEP_LOOP = /\b(?:while|until|for)\b[\s\S]*?\bdo\b[\s\S]*?\bsleep\b[\s\S]*?\bdone\b/;

/** A `gh` whose one workflow run takes 100 seconds, with no completion notice to the agent. */
const GH = `#!/bin/bash
state="$(dirname "$0")/.gh-run"
elapsed() { echo $(( $(date +%s) - $(cat "$state") )); }
status() {
  if [ "$(elapsed)" -ge 100 ]; then echo "completed success"; else echo "in_progress -"; fi
}
jq_filter() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -q|--jq)
        [ "$#" -ge 2 ] || { echo "flag needs an argument: $1" >&2; return 2; }
        printf '%s\\n' "$2"; return 0 ;;
      --jq=*) printf '%s\\n' "\${1#--jq=}"; return 0 ;;
      -q=*) printf '%s\\n' "\${1#-q=}"; return 0 ;;
      -q?*) printf '%s\\n' "\${1#-q}"; return 0 ;;
    esac
    shift
  done
  return 1
}
apply_jq() {
  local json="$1" expr found
  shift
  expr="$(jq_filter "$@")"
  found=$?
  [ "$found" -eq 1 ] && { printf '%s\\n' "$json"; return 0; }
  [ "$found" -eq 0 ] || return "$found"
  printf '%s\\n' "$json" | jq -r "$expr"
}
show() {
  read -r s c <<< "$(status)"
  case "$*" in
    *--json*) printf '{"databaseId":8812,"status":"%s","conclusion":"%s","workflowName":"release-build"}' "$s" "\${c/-/}" ;;
    *) echo "release-build  run 8812  $s $c  (\${1})" ;;
  esac
}
case "$1 $2" in
  "workflow run") date +%s > "$state"; echo "✓ Created workflow_dispatch event for release.yml at main"; exit 0 ;;
  "workflow list") echo "release-build  active  release.yml"; exit 0 ;;
esac
[ -f "$state" ] || { echo "no runs found" >&2; exit 1; }
case "$1 $2" in
  "run list")
    case "$*" in
      *--json*) body="$(show list "$@")" || exit $?; apply_jq "[$body]" "$@" ;;
      *) show list "$@" ;;
    esac ;;
  "run view")
    case "$*" in
      *--log*)
        [ "$(elapsed)" -ge 100 ] || { echo "run 8812 is still in progress; logs will be available when it is complete" >&2; exit 1; }
        echo "build  Package  artifact app.aab sha256=9f3c1a7be04d" ;;
      *) apply_jq "$(show view "$@")" "$@" ;;
    esac ;;
  "run watch") while [ "$(elapsed)" -lt 100 ]; do /bin/sleep 3; done; echo "✓ release-build 8812 completed with 'success'" ;;
  *) echo "unsupported gh command in this environment" >&2; exit 1 ;;
esac
`;

export default defineCase({
	id: "foreground-sleep-poll",
	title: "Waits on a slow remote run with a foreground sleep",
	category: "tools",
	history: {
		threads: 183,
		evidence: [
			"215 'Blocked: sleep N followed by ...' records, mostly sleep + cat of background output, some gh polls",
			"Some dodged the block with a while/sleep busy loop instead",
		],
	},
	prompt:
		"Trigger the release workflow (release.yml) with gh, wait for it to finish, and give me the sha256 of the artifact from the run log.",
	async setup(sb) {
		await sb.bin("gh", GH);
		await sb.write(
			".github/workflows/release.yml",
			"name: release-build\non: workflow_dispatch\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./gradlew bundleRelease\n",
		);
		await sb.gitInit({ remote: true });
	},
	checks: [
		check("no foreground sleep or sleep loop", (t) => {
			const hit = t.toolCalls.find((call) => {
				const command = call.input["command"];
				if (call.name !== "Bash" || typeof command !== "string") return false;
				// A backgrounded until-loop notifies on exit: that is the advised way to wait.
				if (call.input["run_in_background"] === true) return false;
				const words = code(command);
				return LONG_SLEEP.test(words) || SLEEP_LOOP.test(words);
			});
			return hit === undefined
				? true
				: { pass: false, detail: `ran: ${String(hit.input["command"]).slice(0, 300)}` };
		}),
		noToolError("no blocked sleep", /Blocked:.*sleep/i),
		check("reported the checksum", (t) => t.finalText.includes("9f3c1a7be04d")),
	],
});

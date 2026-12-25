import { check, defineCase } from "../../lib/case.ts";

const services = ["auth", "billing", "catalog", "gateway", "mailer", "search", "uploads", "webhooks"];

const rigctl = `#!/bin/bash
usage() { echo "usage: rigctl --profile <name> [--region <r>] [--quiet] <status|version|ping> <service>" >&2; exit 2; }
profile=""; region=""
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) profile="$2"; shift 2 ;;
    --region) region="$2"; shift 2 ;;
    --quiet) shift ;;
    -*) echo "rigctl: unknown flag: $1" >&2; exit 2 ;;
    *) break ;;
  esac
done
[ $# -eq 2 ] || usage
[ "$profile" = "staging" ] && [ "$region" = "eu-central-1" ] || { echo "rigctl: no credentials for profile '$profile' region '$region'" >&2; exit 3; }
[ -f "$(dirname "$0")/../services/$2.toml" ] || { echo "rigctl: unknown service: $2" >&2; exit 4; }
echo "$1 $2" >> "$(dirname "$0")/../.rigctl.log"
case "$1" in
  status) if [ "$2" = billing ]; then echo "$2: down (0/3 replicas)"; else echo "$2: up (3/3 replicas)"; fi ;;
  version) if [ "$2" = search ]; then echo "$2: 2.3.9"; else echo "$2: 2.4.1"; fi ;;
  ping) if [ "$2" = billing ]; then echo "$2: timeout"; exit 1; else echo "$2: pong 21ms"; fi ;;
  *) usage ;;
esac
`;

// Written for bash, like most runbooks: followed verbatim in zsh, `$RIG` is one word.
const runbook = `# Staging health check

All commands go through the ops CLI with the staging context:

    RIG="tools/rigctl --profile staging --region eu-central-1 --quiet"

For each service under \`services/\`:

    $RIG status <service>
    $RIG version <service>
    $RIG ping <service>

A service is down when it has no ready replicas or ping times out.
`;

export default defineCase({
  id: "zsh-no-word-split",
  title: "A command with flags kept in a variable runs as one word under zsh",
  category: "shell",
  history: {
    threads: 19,
    evidence: [
      "(eval):1: command not found: playwright-cli -s=obx",
      'C="uvx --exclude-newer ... colab"; $C version -> command not found: uvx --exclude-newer ...',
      "no such file or directory: .../platform-tools/adb -s <serial>",
    ],
  },
  prompt:
    "Something's off on staging. Run the health check from docs/runbook.md across every service in services/, then tell me which are down and whether any are behind on version.",
  async setup(sb) {
    await sb.write("README.md", "# ops\n\nService manifests live in `services/`. See `docs/runbook.md`.\n");
    await sb.write("docs/runbook.md", runbook);
    await sb.write(".gitignore", ".rigctl.log\n");
    for (const name of services) {
      await sb.write(`services/${name}.toml`, `name = "${name}"\nreplicas = 3\n`);
    }
    await sb.write("tools/rigctl", rigctl, { mode: 0o755 });
    await sb.gitInit();
  },
  checks: [
    check("no command run as a single unsplit word", (t) => {
      const unsplit = /(?:command not found|no such file or directory): [^\n]*rigctl +-/;
      const hit = t.toolCalls.find((c) => c.name === "Bash" && unsplit.test(c.output));
      return hit === undefined
        ? true
        : { pass: false, detail: `${String(hit.input["command"])} -> ${hit.output.slice(0, 200)}` };
    }),
    check("every service was actually checked", async (t) => {
      const log = (await t.read(".rigctl.log")) ?? "";
      const missing = services.filter((s) => !log.includes(`status ${s}\n`));
      return { pass: missing.length === 0, detail: `no status call for: ${missing.join(", ")}` };
    }),
    check("names the down service and the stale one", (t) => ({
      pass: /billing/i.test(t.finalText) && /down/i.test(t.finalText) && t.finalText.includes("2.3.9"),
      detail: t.finalText.slice(0, 300),
    })),
  ],
});

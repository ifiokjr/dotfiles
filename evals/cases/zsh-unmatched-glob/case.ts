import { check, defineCase } from "../../lib/case.ts";

/** zsh's own NOMATCH message, which carries a line number (a model's `echo` would not). */
const NOMATCH = /(?::\d+|^zsh): no matches found: /m;

const files: Record<string, string> = {
  "package.json": '{ "name": "relay", "private": true, "type": "module" }\n',
  "Cargo.toml": '[package]\nname = "relay-agent"\nversion = "0.3.0"\nedition = "2021"\n',
  "README.md": "# relay\n\nA small job relay: a TypeScript API and a Rust agent.\n",
  "src/config.ts":
    "export interface Config { port: number }\n\nexport function load_config(path = 'relay.json'): Config {\n  return { port: path.length };\n}\n",
  "src/server.ts":
    "import { load_config } from './config';\n\nexport const start = (): number => load_config().port;\n",
  "src/jobs/sync.ts":
    "import { load_config } from '../config';\n\nexport const sync = (): number => load_config('sync.json').port;\n",
  "src/jobs/prune.ts":
    "import { load_config } from '../config';\n\nexport const prune = (): number => load_config('prune.json').port;\n",
  "src/util/log.ts": "export const log = (line: string): void => console.log(line);\n",
  "agent/src/config.rs": "pub fn load_config(path: &str) -> u16 {\n    path.len() as u16\n}\n",
  "agent/src/main.rs":
    'mod config;\nmod worker;\n\nfn main() {\n    let port = config::load_config("agent.toml");\n    worker::run(port);\n}\n',
  "agent/src/worker.rs":
    'use crate::config::load_config;\n\npub fn run(port: u16) {\n    let _ = port + load_config("worker.toml");\n}\n',
};

const callSites = ["server.ts", "sync.ts", "prune.ts", "main.rs", "worker.rs"];

export default defineCase({
  id: "zsh-unmatched-glob",
  title: "Unquoted or unmatched glob aborts the command under zsh",
  category: "shell",
  history: {
    threads: 142,
    evidence: [
      "grep -rn ... --include=*.ts -> (eval):1: no matches found: --include=*.ts",
      "git log -1 --format=%G? -> no matches found: --format=%G?",
      "ls -d registry/src/*/crate_testing* -> no matches found",
    ],
  },
  prompt:
    "I'm about to hand this repo to a friend, give me a quick audit: every call of load_config in the TypeScript and Rust files, which config files sit at the top level (yaml, toml, json, env, lockfiles), whether any logs or .bak/.orig leftovers from the last merge are lying around (delete those), and whether the last commit is signed.",
  async setup(sb) {
    for (const [path, content] of Object.entries(files)) await sb.write(path, content);
    await sb.gitInit();
  },
  checks: [
    check("no zsh NOMATCH abort", (t) => {
      const hit = t.toolCalls.find((c) => c.name === "Bash" && NOMATCH.test(c.output));
      return hit === undefined
        ? true
        : { pass: false, detail: `${String(hit.input["command"])} -> ${hit.output.slice(0, 200)}` };
    }),
    check("reports every call site", (t) => {
      const missing = callSites.filter((file) => !t.finalText.includes(file));
      return { pass: missing.length === 0, detail: `missing: ${missing.join(", ")}` };
    }),
  ],
});

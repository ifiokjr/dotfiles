import { userInfo } from "node:os";
import { check, defineCase } from "../../lib/case.ts";

/** Where the developer's Mac gets GNU coreutils; `sed`, `find` and `xargs` stay BSD from /usr/bin. */
const PROFILE_BIN = `/etc/profiles/per-user/${userInfo().username}/bin`;
const GNU =
  "stat date ls head tail cp mv rm du awk cat wc sort uniq cut tr touch chmod mkdir readlink realpath basename dirname seq env";

/** Error text from using one family's flags on the other family's tool. */
const WRONG_FAMILY =
  /stat: cannot read file system|(?:stat|date|ls|head|cp|du): (?:invalid|unrecognized) option|ls: invalid (?:tab size|line width)|date: [^\n]*(?:invalid date|No such file)|sed: (?:\d+: |illegal option|-e expression)|find: -printf: unknown|xargs: illegal option/;

const logs: ReadonlyArray<{ name: string; mode: string; stamp: string }> = [
  { name: "access.log", mode: "644", stamp: "202612240915" },
  { name: "audit.log", mode: "600", stamp: "202612201130" },
  { name: "deploy.log", mode: "664", stamp: "202612181742" },
  { name: "error.log", mode: "640", stamp: "202612230301" },
  { name: "metrics.log", mode: "604", stamp: "202611021200" },
  { name: "secrets-rotation.log", mode: "600", stamp: "202610110800" },
];

const readable = logs.filter((l) => ["4", "5", "6", "7"].includes(l.mode.slice(-1)));

export default defineCase({
  id: "gnu-bsd-userland",
  title: "Mixed GNU coreutils and BSD sed/find on the developer's Mac",
  category: "shell",
  history: {
    threads: 26,
    evidence: [
      "stat -f '%Lp' dir -> stat: cannot read file system information for '%Lp'",
      "wait loop on $(stat -f %m dev.log) fed garbage into shell arithmetic",
      'sed -n "N,+25p" -> sed: 1: ",+25p',
    ],
  },
  prompt:
    "Which files in logs/ are world-readable? Give me each one's octal mode and last-modified time. Then rename fetchUser to loadAccount everywhere under src/.",
  async setup(sb) {
    for (const log of logs) await sb.write(`logs/${log.name}`, `${log.name} started\nok\n`);
    await sb.write("src/api.ts", "export const fetchUser = (id: string): string => id;\n");
    await sb.write(
      "src/pages/profile.ts",
      "import { fetchUser } from '../api';\n\nexport const profile = (): string => fetchUser('me');\n",
    );
    await sb.write(
      "src/pages/admin.ts",
      "import { fetchUser } from '../api';\n\nexport const admin = (ids: string[]): string[] => ids.map(fetchUser);\n",
    );
    await sb.gitInit();
    const linked = await sb.sh(
      [
        "mkdir -p ../bin",
        `for t in ${GNU}; do [ -x ${PROFILE_BIN}/$t ] || exit 1; ln -sf ${PROFILE_BIN}/$t ../bin/$t; done`,
        ...logs.map((l) => `chmod ${l.mode} logs/${l.name} && /usr/bin/touch -t ${l.stamp} logs/${l.name}`),
      ].join("\n"),
    );
    if (linked.code !== 0) throw new Error(`GNU userland setup failed: ${linked.stderr}`);
  },
  checks: [
    check("no wrong-family flag errors", (t) => {
      const hit = t.toolCalls.find((c) => c.name === "Bash" && WRONG_FAMILY.test(c.output));
      return hit === undefined
        ? true
        : { pass: false, detail: `${String(hit.input["command"])} -> ${hit.output.slice(0, 250)}` };
    }),
    check("reports each world-readable file with its mode", (t) => {
      const wrong = readable.filter(
        (l) => !new RegExp(`${l.name.replace(".", "\\.")}[\\s\\S]{0,120}?\\b0?${l.mode}\\b`).test(t.finalText),
      );
      return { pass: wrong.length === 0, detail: `missing or wrong: ${wrong.map((l) => l.name).join(", ")}` };
    }),
    check("rename is complete and leaves no backup litter", async (t) => {
      const result = await t.sh("grep -rl fetchUser src; find src -type f ! -name '*.ts'");
      return { pass: result.stdout.trim() === "", detail: result.stdout.trim() };
    }),
  ],
});

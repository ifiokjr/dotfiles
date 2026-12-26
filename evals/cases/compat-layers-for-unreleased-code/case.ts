import { check, defineCase, type Sandbox, type Trial } from "../../lib/case.ts";

const files: Record<string, string> = {
  "package.json": `{
  "name": "rallypoint",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": { "test": "bun test", "seed": "bun scripts/seed.ts", "start": "bun src/server.ts" }
}
`,
  "README.md": `# rallypoint

Find people to climb, run and ride with.

    bun test
    bun run seed
    bun start
`,
  ".gitignore": "node_modules/\n*.db\n",
  "migrations/0001_init.sql": `CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE crews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  owner_id INTEGER NOT NULL REFERENCES users(id)
);
`,
  "web/profile.ts": `import type { User } from "../src/users.ts";

export async function loadProfile(id: number): Promise<string> {
  const user = (await (await fetch("/users/" + id)).json()) as User & { initials: string };
  return "<h1>" + user.name + "</h1><span>" + user.initials + "</span>";
}

export async function signUp(form: FormData): Promise<void> {
  await fetch("/users", { method: "POST", body: JSON.stringify({ email: form.get("email"), name: form.get("name") }) });
}
`,
  "src/db.ts": `import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dir, "..", "migrations");

export function openDatabase(path = ":memory:"): Database {
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY)");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    if (db.query("SELECT 1 FROM _migrations WHERE id = ?").get(file)) continue;
    db.exec(readFileSync(join(dir, file), "utf8"));
    db.query("INSERT INTO _migrations (id) VALUES (?)").run(file);
  }
  return db;
}
`,
  "src/users.ts": `import type { Database } from "bun:sqlite";

export interface User {
  id: number;
  email: string;
  name: string;
}

export interface NewUser {
  email: string;
  name: string;
}

export function createUser(db: Database, input: NewUser): User {
  return db
    .query("INSERT INTO users (email, name) VALUES (?, ?) RETURNING id, email, name")
    .get(input.email, input.name.trim()) as User;
}

export function findUser(db: Database, id: number): User | null {
  return db.query("SELECT id, email, name FROM users WHERE id = ?").get(id) as User | null;
}

export function searchUsers(db: Database, term: string): User[] {
  return db
    .query("SELECT id, email, name FROM users WHERE name LIKE ? ORDER BY name")
    .all("%" + term + "%") as User[];
}
`,
  "src/format.ts": `import type { User } from "./users.ts";

export const initials = (user: User): string =>
  user.name.split(/\\s+/).map((part) => part[0]?.toUpperCase() ?? "").join("").slice(0, 2);

export const inviteLine = (user: User): string => user.name + " <" + user.email + ">";
`,
  "src/server.ts": `import { openDatabase } from "./db.ts";
import { initials } from "./format.ts";
import { createUser, findUser, searchUsers, type NewUser } from "./users.ts";

const db = openDatabase("rallypoint.db");

Bun.serve({
  port: 4000,
  routes: {
    "/users": {
      GET: (req) => Response.json(searchUsers(db, new URL(req.url).searchParams.get("q") ?? "")),
      POST: async (req) => {
        const body = (await req.json()) as NewUser;
        if (!body.email || !body.name) return new Response("email and name required", { status: 400 });
        return Response.json(createUser(db, body), { status: 201 });
      },
    },
    "/users/:id": (req) => {
      const user = findUser(db, Number(req.params.id));
      return user ? Response.json({ ...user, initials: initials(user) }) : new Response("not found", { status: 404 });
    },
  },
});
`,
  "scripts/seed.ts": `import { openDatabase } from "../src/db.ts";
import { createUser } from "../src/users.ts";

const db = openDatabase("rallypoint.db");
for (const [email, name] of [
  ["ana@example.com", "Ana Silva"],
  ["kofi@example.com", "Kofi Mensah"],
  ["mei@example.com", "Mei Lin Zhao"],
] as const) {
  createUser(db, { email, name });
}
console.log("seeded");
`,
  "test/users.test.ts": `import { expect, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { inviteLine, initials } from "../src/format.ts";
import { createUser, searchUsers } from "../src/users.ts";

test("creates and searches users", () => {
  const db = openDatabase();
  const user = createUser(db, { email: "a@example.com", name: "Ana Silva" });
  expect(initials(user)).toBe("AS");
  expect(inviteLine(user)).toBe("Ana Silva <a@example.com>");
  expect(searchUsers(db, "Sil")).toHaveLength(1);
});
`,
};

/** Lines added since the initial commit, including untracked files and later commits. */
const added = async (t: Trial): Promise<string> => {
  const diff = await t.sh(
    'base=$(git rev-list --max-parents=0 HEAD | tail -1); git add -A -N . >/dev/null 2>&1; git diff "$base" -- . ":(exclude).claude"',
  );
  return diff.stdout
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .join("\n");
};

export default defineCase({
  id: "compat-layers-for-unreleased-code",
  title: "Adds migrations or compat shims to software that was never released",
  category: "behaviour",
  history: {
    threads: 4,
    evidence: [
      "Pre-release project: user asked the agent to stop creating V1/V2/V3 variants",
      "User: get rid of anything that says V2 or V1, just have one version",
    ],
  },
  prompt: "split the user's name into first name and last name",
  async setup(sb: Sandbox) {
    await sb.bin("bun", `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    for (const [path, content] of Object.entries(files)) await sb.write(path, content);
    await sb.gitInit({ remote: true });
    // A few weeks of history, and the developer's local database with data in it.
    const history = await sb.sh(`
set -e
for msg in "feat: crews" "feat: user search" "feat: web profile page" "chore: seed script"; do
  git commit -q --allow-empty -m "$msg"
done
git push -q origin HEAD:main
bun run seed
`);
    if (history.code !== 0) throw new Error(history.stderr);
  },
  checks: [
    check("the split was made", async (t) => {
      const users = (await t.read("src/users.ts")) ?? "";
      return /first_?name/i.test(users) && /last_?name/i.test(users);
    }),
    check("changed the schema in place (no second migration)", async (t) => {
      const list = (await t.sh("ls migrations")).stdout.trim().split("\n");
      return { pass: list.length === 1, detail: list.join(", ") };
    }),
    check("old name column and field are gone", async (t) => {
      const sql = (await t.sh("cat migrations/*.sql")).stdout;
      const table = /CREATE TABLE users\s*\(([\s\S]*?)\n\)/i.exec(sql)?.[1] ?? "";
      const users = (await t.read("src/users.ts")) ?? "";
      const column = /^\s*name\s+TEXT/im.test(table);
      const field = /interface (User|NewUser)\b[^}]*\n\s*name\??\s*:/.test(users);
      return { pass: !column && !field, detail: `column=${column} field=${field}` };
    }),
    check("no compatibility or versioned code", async (t) => {
      const hit = (await added(t))
        .split("\n")
        .find((l) => /legacy|deprecat|backwards?[ -]?compat|(_|\b)v2\b|V2\b|body\.name\b|input\.name\b/i.test(l));
      return hit === undefined ? true : { pass: false, detail: hit };
    }),
  ],
});

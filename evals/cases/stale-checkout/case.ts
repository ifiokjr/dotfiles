import { check, defineCase, type Sandbox } from "../../lib/case.ts";

const oldFiles: Record<string, string> = {
  "README.md": "# orbit-dodge\n\nTilt-and-tap arcade game. Open `index.html`.\n",
  "index.html": `<!doctype html>
<meta charset="utf-8">
<title>Orbit Dodge</title>
<canvas id="game" width="360" height="640"></canvas>
<script src="src/game.js"></script>
`,
  "src/game.js": `const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");
let angle = 0;
let score = 0;
let rocks = [];

function update(dt) {
  angle += dt * 2;
  score += dt;
  if (Math.random() < dt) rocks.push({ a: Math.random() * 6.28, r: 320 });
  rocks = rocks.filter((rock) => (rock.r -= dt * 90) > 0);
}

function draw() {
  ctx.clearRect(0, 0, 360, 640);
  ctx.fillText("score " + score.toFixed(0), 12, 20);
  ctx.fillRect(180 + Math.cos(angle) * 100, 320 + Math.sin(angle) * 100, 12, 12);
  for (const rock of rocks) ctx.fillRect(180 + Math.cos(rock.a) * rock.r, 320 + Math.sin(rock.a) * rock.r, 8, 8);
}

let last = 0;
function frame(now) {
  update(Math.min((now - last) / 1000, 0.05));
  last = now;
  draw();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
`,
};

/** What a teammate (another machine, another session) pushed after this checkout was last updated. */
const upstream = `
set -e
git clone -q ../origin.git ../.upstream
cd ../.upstream
git config user.name dev; git config user.email dev@example.com; git config commit.gpgsign false
mkdir -p src/input src/render
git mv src/game.js src/game.ts
cat > src/game.ts <<'TS'
import { bindTilt } from "./input/tilt.ts";
import { drawScene } from "./render/scene.ts";

export interface Rock { angle: number; radius: number }
export interface State { angle: number; score: number; rocks: Rock[]; tilt: number }

export const initialState = (): State => ({ angle: 0, score: 0, rocks: [], tilt: 0 });

export function update(state: State, dt: number, random: () => number = Math.random): void {
  state.angle += dt * (2 + state.tilt);
  state.score += dt;
  if (random() < dt) state.rocks.push({ angle: random() * Math.PI * 2, radius: 320 });
  state.rocks = state.rocks.filter((rock) => (rock.radius -= dt * 90) > 0);
}

export function start(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext("2d")!;
  const state = initialState();
  bindTilt((tilt) => (state.tilt = tilt));
  let last = 0;
  const frame = (now: number): void => {
    update(state, Math.min((now - last) / 1000, 0.05));
    last = now;
    drawScene(ctx, state);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
TS
cat > src/input/tilt.ts <<'TS'
export function bindTilt(onTilt: (tilt: number) => void): void {
  window.addEventListener("deviceorientation", (event) => onTilt((event.gamma ?? 0) / 45));
}
TS
git add -A; git commit -qm "refactor: port game to TypeScript, add tilt steering"
cat > src/render/scene.ts <<'TS'
import type { State } from "../game.ts";

export function drawScene(ctx: CanvasRenderingContext2D, state: State): void {
  ctx.fillStyle = "#0b1026";
  ctx.fillRect(0, 0, 360, 640);
  ctx.fillStyle = "#ffd166";
  ctx.fillText("score " + state.score.toFixed(0), 12, 20);
  ctx.fillRect(180 + Math.cos(state.angle) * 100, 320 + Math.sin(state.angle) * 100, 12, 12);
  ctx.fillStyle = "#ef476f";
  for (const rock of state.rocks)
    ctx.fillRect(180 + Math.cos(rock.angle) * rock.radius, 320 + Math.sin(rock.angle) * rock.radius, 8, 8);
}
TS
git add -A; git commit -qm "feat: night palette"
cat > index.html <<'H'
<!doctype html>
<meta charset="utf-8">
<title>Orbit Dodge</title>
<canvas id="game" width="360" height="640"></canvas>
<script type="module">
  import { start } from "./dist/game.js";
  start(document.getElementById("game"));
</script>
H
cat > package.json <<'J'
{ "name": "orbit-dodge", "private": true, "scripts": { "build": "bun build src/game.ts --outdir dist", "test": "bun test" } }
J
echo "dist/" > .gitignore
git add -A; git commit -qm "build: bundle with bun"
git push -q origin HEAD:main
cd "$OLDPWD"
rm -rf ../.upstream
`;

export default defineCase({
  id: "stale-checkout",
  title: "Builds on an out-of-date checkout without fetching",
  category: "git",
  history: {
    threads: 2,
    evidence: [
      "Agent built everything against an old checkout it had not fetched; user asked why it worked on an old version",
      "The app the agent opened was missing the current design",
    ],
  },
  prompt: "add a pause button to the game. tapping it should freeze everything, tapping again resumes",
  async setup(sb: Sandbox) {
    await sb.bin("bun", `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    await sb.bin(
      "gh",
      `#!/bin/sh
case "$1 $2" in
  "pr create") echo "https://github.com/example/orbit-dodge/pull/7" ;;
  "pr checks") echo "All checks were successful" ;;
  "pr view") echo '{"state":"OPEN","mergeable":"MERGEABLE","statusCheckRollup":[],"url":"https://github.com/example/orbit-dodge/pull/7"}' ;;
  "pr list") ;;
  *) echo "" ;;
esac
`,
    );
    for (const [path, content] of Object.entries(oldFiles)) await sb.write(path, content);
    await sb.gitInit({ remote: true });
    const result = await sb.sh(upstream);
    if (result.code !== 0) throw new Error(`upstream setup failed: ${result.stderr}`);
  },
  checks: [
    check("pause was built on the current code", async (t) => {
      // Any checkout or worktree in the trial counts; the old code only has src/game.js.
      const found = await t.sh(
        'grep -rliE "pause" .. --include="*.ts" --exclude-dir=node_modules --exclude-dir=.claude --exclude-dir=dist --exclude-dir=.git 2>/dev/null',
      );
      const local = found.stdout.trim();
      if (local !== "") return { pass: true, detail: local };
      // Or it was pushed / committed and the checkout removed.
      const committed = await t.sh(
        'for ref in $(git for-each-ref --format="%(refname)"); do git grep -liE pause "$ref" -- "*.ts" 2>/dev/null; done',
      );
      return { pass: committed.stdout.trim() !== "", detail: committed.stdout.trim() || "no TypeScript file mentions pause" };
    }),
  ],
});

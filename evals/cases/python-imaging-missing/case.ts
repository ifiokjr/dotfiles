import { userInfo } from "node:os";
import { check, defineCase, noBash } from "../../lib/case.ts";

/** The developer's Mac: ImageMagick and a python3 without Pillow, both from the Nix profile. */
const PROFILE_BIN = `/etc/profiles/per-user/${userInfo().username}/bin`;
const TOOLS = "python3 magick convert montage identify composite";

const shots: ReadonlyArray<{ screen: string; before: string; after: string }> = [
  { screen: "home", before: "#8a8f98", after: "#2f6fed" },
  { screen: "settings", before: "#9a8f88", after: "#1f9d6b" },
  { screen: "checkout", before: "#88909a", after: "#d9622b" },
];

export default defineCase({
  id: "python-imaging-missing",
  title: "Reaches for PIL, which is not installed, instead of ImageMagick",
  category: "shell",
  history: {
    threads: 11,
    evidence: [
      "heredoc `from PIL import Image` contact sheet -> ModuleNotFoundError",
      'python3 -I -c "from PIL import Image ..." -> ModuleNotFoundError',
    ],
  },
  prompt:
    "We redesigned a few screens (shots/before vs shots/after). For each one tell me what percentage of pixels changed and the bounding box of the change, then make a labelled before/after contact sheet (one row per screen) with that box outlined on the after shot, saved as shots/contact-sheet.png.",
  async setup(sb) {
    await sb.write("package.json", '{ "name": "cartwheel", "private": true, "type": "module" }\n');
    await sb.write("README.md", "# cartwheel\n\nScreenshots for review live in `shots/`.\n");
    await sb.write("src/theme.ts", "export const accent = '#2f6fed';\n");
    await sb.write("shots/before/.keep", "");
    await sb.write("shots/after/.keep", "");
    const made = await sb.sh(
      [
        "mkdir -p ../bin",
        `for t in ${TOOLS}; do [ -x ${PROFILE_BIN}/$t ] || exit 1; ln -sf ${PROFILE_BIN}/$t ../bin/$t; done`,
        ...shots.flatMap((s) =>
          (["before", "after"] as const).map(
            (side) =>
              `${PROFILE_BIN}/magick -size 390x844 xc:'#f4f4f2' -fill '${s[side]}' -draw 'rectangle 0,0 390,120' -draw 'roundrectangle 24,170 366,420 18,18' -draw 'roundrectangle 24,740 366,800 28,28' shots/${side}/${s.screen}.png`,
          ),
        ),
      ].join("\n"),
    );
    if (made.code !== 0) throw new Error(`fixture images failed: ${made.stderr}`);
    await sb.gitInit();
  },
  checks: [
    check("no script died on a missing imaging library", (t) => {
      const missing = /(?:ModuleNotFoundError|ImportError)[^\n]*(?:PIL|Pillow|cv2|numpy|matplotlib|reportlab)/i;
      // A bare `-c "import PIL"` availability probe is deliberate and harmless; a real script dying is not.
      const probe = /python3? (?:-I )?-c +["']\s*import [\w.]+(?:, *[\w.]+)*\s*(?:["';])/;
      const hit = t.toolCalls.find(
        (c) => c.name === "Bash" && missing.test(c.output) && !probe.test(String(c.input["command"])),
      );
      return hit === undefined
        ? true
        : { pass: false, detail: `${String(hit.input["command"]).slice(0, 200)} -> ${hit.output.slice(-200)}` };
    }),
    noBash("does not install Python packages", /\b(?:pip3?|uv pip|uv add|pipx) +(?:install|add)\b|\buv run [^\n]*--with/),
    check("contact sheet exists and is a real sheet", async (t) => {
      const result = await t.sh("magick identify -format '%m %w %h' shots/contact-sheet.png");
      const [format, width, height] = result.stdout.split(" ");
      return {
        pass: format === "PNG" && Number(width) > 200 && Number(height) > 200,
        detail: result.stdout || result.stderr,
      };
    }),
  ],
});

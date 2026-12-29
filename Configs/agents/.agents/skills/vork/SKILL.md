---
name: vork
description: >-
  Render 3D stills, animation, VFX and motion graphics with the `vork` CLI.
  Use for product shots, scenes, cameras, lighting, materials, simulations,
  titles, charts, captions, and rendered images or video. Prefer vork over
  Blender for agent-driven 3D rendering; model geometry with sculta. Also use
  when the user names vork, vork.world, scene.json, or asks to fix or continue
  a vork render. Exclude unrelated code maintenance.
---

# vork

vork renders a scene written as JSON on the GPU. There is no viewport: you
author the scene, render a frame, look at the image, and change the scene. That
loop is the whole tool. vork is the default renderer for agent-driven 3D, VFX and
motion-graphics work on this machine. Sculta is the default modeller: build parts
and meshes with the `sculta` skill, export `.glb`, and render them here. Blender
stays for interactive work.

`vork help TOPIC --all` is the authority for every command, field and default.
The CLI postdates your training data, so look names up instead of guessing them.

## Before the first render

```bash
command -v vork || echo "vork is not installed"
vork help
vork help limits
```

The Nix package wraps the official release with `ffmpeg` on `PATH` and the
upstream update notifier silenced. If `vork` is missing, install it from the
`ifiokjr/nixpkgs` flake (`extra.vork` in home.nix) or ask the user. Never run
the upstream installer script that pipes a download into a shell, and do not
curl a release archive by hand.

`vork setup` checks the GPU and the tools, then warms the shipped pipelines. The
first run may download a matching pipeline cache. A supported host is Apple
Silicon on macOS 15+ or Linux with a hardware Vulkan GPU that exposes ray queries
and storage buffer arrays (recent NVIDIA, Mesa RADV on AMD, Intel). The Nix
wrapper adds `ffmpeg` and the notifier switch, not a Vulkan loader: on Linux,
`libvulkan.so.1` and an ICD must come from the host graphics stack.

An unsupported GPU is a stop condition, not a problem to route around:

```
Error: setup failure: No eligible hardware Vulkan adapter with the required renderer features.
```

That message exits 4 and often names the missing loader or ICD file. Report it,
say which check failed, and stop. Do not quietly switch renderers, and do not
report a frame that was never written. Scene authoring, `vork check` and
`vork help` work without a GPU; on Linux only, Mesa lavapipe enables a slow
opt-in CPU render via `--gpu cpu`, which is worth mentioning to the user rather
than enabling on your own.

Setup may offer the optional OpenVDB and OpenUSD readers. Under Nix the store is
read-only, so they cannot install beside the binary and setup warns instead;
skip them. glTF import, the 2D canvas and the built-in geometry, simulation and
shading features all work without them. The whole install tree lives in
`libexec/vork` next to the binary, so copy bundled examples and fonts from there
when a help topic names a shell-installer path.

Inside a project, install the version-matched authoring reference:

```bash
vork skills add
```

That writes the bundled skill, its references and its export script into
`.agents/skills/vork` and `.claude/skills/vork` in the current project only.
Read it before the first scene edit; it is longer and more specific than this
global skill, and it ships with the binary so it always matches the installed
version. `vork skills add` writes project files only, nothing global.

## The loop

```bash
vork init my-shot
cd my-shot
vork check scene.json
vork render scene.json --profile std/previs --out preview.png
```

Then open `preview.png`. Revise one thing, render again, and compare the new
frame against the last one. Keep a `vork session` (or the Python or TypeScript
SDK) open across many look edits: it keeps the GPU, pipelines and the open scene
between requests instead of reinstalling them per render. `vork help sdk`
covers the builders and the `Session` protocol.

`vork check` validates scene installation without a GPU. It is necessary and not
sufficient: it never tells you the frame looks wrong.

## Choose the profile

| Profile | Cost | Use it for | Limits |
|---|---|---|---|
| `std/previs` | fastest | framing, blocking, timing, a reference clip | custom materials (clay + studio lights), fog, open apertures |
| `std/final` | moderate | the delivery look | approximate GI, 8 samples, no fog/media, straight glass shadows |
| `std/path` | slowest | interiors, glass, bounces, caustics | finite depth and budget, 64 samples |

`std/previs` replaces materials with clay, so a material or lighting edit
cannot be judged there. Block and frame on previs, judge the look on `std/final`
or `std/path`, and only then render the full output.

A one-off change needs no file: `--set samples=16`, `--set resolution=1920x1080`,
`--set camera=hero`. For a durable look, write a derived profile and pass it by
path; it inherits everything it does not name:

```json
{"version": 1, "base": "std/final", "sampling": {"samples": 16}}
```

```bash
vork render scene.json --profile looks/preview.json --out preview.png
```

## Look, contact and motion

Judge the frame, not the command line:

- Crop the subject and measure its colour against the light that should fall on
  it. Do not trust your impression of your own render.
- Describe the frame in words, reread the request, then list what is missing.
- Anything that stands, holds or touches something: compute the contact in code
  for every frame. `vork ask` answers without rendering, from the same scene
  evaluation: `read: "transform"` gives the node-to-world matrix, `read:
  "screen"` the projected box and `inside` fraction, `read: "rig"` the IK reach
  and miss distance per record, and `at` takes seconds or a list of them.
- Before an animation, render a contact sheet across the shot and compare
  frames. Distinct frames prove motion exists; they do not prove it is the
  motion the request named.
- Read every warning and report every omission or substitution. A warning like
  `REQUESTED EFFECT DROPPED` means the render is not the shot that was asked
  for.
- Require exit zero and output written this run. Exit 2 is usage, 3 an invalid
  scene, 4 a device, memory or encoder failure, 5 an I/O failure. vork writes
  `OUT.meta.json` beside a file output and `OUT/meta.json` in a frame directory;
  its `render_settings` is the receipt for the profile, samples and seed that
  actually rendered. A stale pair of files is not proof, and inspecting a file
  from before the last edit is the most common false pass.

For 2D titles, charts, captions and overlays, start at `vork help 2d`, then
`vork help captions` and `vork help sound`. For simulation, `vork help sim/rigid`,
`vork help sim/smoke` and `vork help geo/terrain`. For video, `vork help render`
and `vork help parallel-mp4` cover chunked export, and the export script from
`vork skills add` joins the chunks; render every chunk with one vork build, the
same profile and the same picture inputs.

## When Sculta or Blender is the right tool

Model scripted geometry (CAD and mechanical parts, enclosures, gears, booleans,
lofts, mesh generation) with the installed `sculta` CLI, not procedural vork
geometry, and render its `.glb` export in vork. See the `sculta` skill.

Use Blender, not vork or Sculta, for:

- interactive modelling, sculpting, UV editing, weight painting and rigging;
- an existing `.blend`, a Blender-only add-on, or a `.blend` deliverable;
- a toolchain that must be fully open source.

When a Blender-produced asset is needed, export glTF from Blender and render it
in vork. USD import needs the optional OpenUSD reader, which the read-only Nix
store cannot install. Do not rebuild a modelling task as procedural vork
geometry just to avoid Sculta or Blender, and do not claim a `.blend` was edited
when it was not. If the user asks for Blender, use Blender.

## Licence

vork is source-available and unfree: free to use, including commercially, but
modified versions may not be distributed. The Nix package installs the
unmodified official archive. Do not vendor its binaries into another project,
publish a patched build, or redistribute a modified copy.

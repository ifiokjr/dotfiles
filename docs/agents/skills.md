# Skills Usage

Use skills when the user explicitly names one or when the task clearly matches a listed skill.

## Dotfiles-Managed Skills

Reusable global skills are tracked in `Configs/agents/.agents/skills/<skill-name>` and deployed to `~/.agents/skills/<skill-name>` by the `agents` Tuckr group. When installing a reusable skill, copy it into this directory and replace the local install with a symlink to the dotfiles-managed path so it can be reused across machines.

Current dotfiles-managed skills:

- `agent-desktop`: Path: `Configs/agents/.agents/skills/agent-desktop/SKILL.md`
- `browse`: Path: `Configs/agents/.agents/skills/browse/SKILL.md`
- `colab-finetune`: Path: `Configs/agents/.agents/skills/colab-finetune/SKILL.md`
- `computer-use`: Path: `Configs/agents/.agents/skills/computer-use/SKILL.md`
- `devenv`: Path: `Configs/agents/.agents/skills/devenv/SKILL.md`
- `dotfiles`: Path: `Configs/agents/.agents/skills/dotfiles/SKILL.md`
- `github`: Path: `Configs/agents/.agents/skills/github/SKILL.md`
- `git-workflow`: Path: `Configs/agents/.agents/skills/git-workflow/SKILL.md`
- `playwright-cli`: Path: `Configs/agents/.agents/skills/playwright-cli/SKILL.md`
- `solana-audit`: Path: `Configs/agents/.agents/skills/solana-audit/SKILL.md`
- `vork`: Path: `Configs/agents/.agents/skills/vork/SKILL.md`

Managed P-Stack mirror: every skill in [`cursor/plugins`](https://github.com/cursor/plugins/tree/main/pstack/skills)'s `pstack/skills` directory, one directory per skill under `Configs/agents/.agents/skills/<skill-name>`. The collection is a discovery source rather than a pinned list: each sync enumerates the upstream skills directory and installs everything that holds a `SKILL.md`, so skills Poteto adds arrive with the next update and skills she removes are dropped. The resolved source commit and the exact skill list each sync installed live in `Configs/agents/.agents/skills/.pstack-source.json`, which is the authoritative record of what the mirror tracks; a discovered name that would collide with a locally authored skill or another collection's directory stops the update instead of replacing it.

Managed Matt Pocock selection, in priority order:

1. `diagnosing-bugs`: Path: `Configs/agents/.agents/skills/diagnosing-bugs/SKILL.md`
2. `writing-for-agents`: Path: `Configs/agents/.agents/skills/writing-for-agents/SKILL.md`
3. `handoff`: Path: `Configs/agents/.agents/skills/handoff/SKILL.md`
4. `research`: Path: `Configs/agents/.agents/skills/research/SKILL.md`

This selection comes from [`mattpocock/skills`](https://github.com/mattpocock/skills). Its resolved source commit and exact directory list live in `Configs/agents/.agents/skills/.matt-pocock-source.json`.

Managed Patrol selection:

1. `patrol-setup`: Path: `Configs/agents/.agents/skills/patrol-setup/SKILL.md`
2. `patrol-write-test`: Path: `Configs/agents/.agents/skills/patrol-write-test/SKILL.md`

This selection comes from [`leancodepl/patrol`](https://github.com/leancodepl/patrol/tree/master/skills). Its resolved source commit and exact directory list live in `Configs/agents/.agents/skills/.patrol-source.json`.

Managed Cloudflare security-audit selection:

1. `security-audit`: Path: `Configs/agents/.agents/skills/security-audit/SKILL.md`

This selection comes from [`cloudflare/security-audit-skill`](https://github.com/cloudflare/security-audit-skill/tree/main/skills/security-audit). It is branch-tracked on `main`, the same way Patrol and Matt Pocock are: `dot rebuild --update` resolves the branch head, replaces the skill directory, and records the resolved commit in `Configs/agents/.agents/skills/.security-audit-source.json`. The skill is a defensive, source-first review workflow for codebases, APIs, services, CLI tools, libraries, and daemons. It stays in guidance mode unless the user explicitly asks for a full audit, and it requires an OS sandbox before any target-controlled execution.

Managed package skill selections, one skill per package. Unlike the branch-tracked selections above, each package selection tracks the repository's latest GitHub release rather than the branch head, so skill content always matches a released package version (and the version Nix installs, since the Nix packages build release artifacts). Their manifests record the resolved release tag:

1. `mdt`: Path: `Configs/agents/.agents/skills/mdt/SKILL.md`, from [`ifiokjr/mdt`](https://github.com/ifiokjr/mdt/tree/main/packages/m-d-t__skills/skills/mdt), tracked in `Configs/agents/.agents/skills/.mdt-source.json`
2. `monochange`: Path: `Configs/agents/.agents/skills/monochange/SKILL.md`, from [`monochange/monochange`](https://github.com/monochange/monochange/tree/main/packages/monochange__skill), tracked in `Configs/agents/.agents/skills/.monochange-source.json`
3. `pina`: Path: `Configs/agents/.agents/skills/pina/SKILL.md`, from [`pina-rs/pina`](https://github.com/pina-rs/pina/tree/main/packages/pina__skill), tracked in `Configs/agents/.agents/skills/.pina-source.json`
4. `sculta`: Path: `Configs/agents/.agents/skills/sculta/SKILL.md`, from [`wrong-nebula/sculta`](https://github.com/wrong-nebula/sculta/tree/main/skills/sculta), tracked in `Configs/agents/.agents/skills/.sculta-source.json`

Sculta is the default for agent-driven 3D modelling: scripted, watertight CAD parts and meshes, format conversion, and `.glb`, `.step` or `.stl` export with no GPU. The `sculta` and `sculta-mcp` binaries come from `ifiokjr/nixpkgs` (`extra.sculta` in `home.nix`), which installs the official release archives for `aarch64-darwin`, `aarch64-linux` and `x86_64-linux`. The package is two static binaries totalling about 15 MB, so every installation gets it, lite machines included. The skill manifest and the `ifiokjr-nixpkgs` flake input pin their versions separately, so the skill can describe a different release than the installed CLI; `sculta --version` reports the installed one. The global `AGENTS.md` routes modelling to Sculta, rendering to vork, and keeps Blender installed as the fallback for sculpting, UV, rigging, `.blend` files and explicit Blender requests.

The `slopper` skill (Path: `Configs/agents/.agents/skills/slopper/SKILL.md`) teaches agents to launch and maintain slops on [slopper.day](https://slopper.day) with the `slopper` CLI, which is what "deploy this to Slopper" means outside the Slopper repository. Its source, `ifiokjr/slopper`, is private, so it is read from the public npm package [`@slopperday/skill`](https://www.npmjs.com/package/@slopperday/skill) rather than GitHub: each update follows the package's `latest` dist-tag, checks the tarball against its published integrity, and pins the manifest (`Configs/agents/.agents/skills/.slopper-source.json`) to the version and the `gitHead` commit it was published from. The package releases together with `@slopperday/cli`, so the skill always documents a CLI version that exists. Releasing slopper.day itself is documented in that repository's `AGENTS.md`, not in this skill.

The local `ui-integration-testing` skill translates behavior-first testing principles into shared strategy for Flutter, Patrol, Playwright, and other UI frameworks. Path: `Configs/agents/.agents/skills/ui-integration-testing/SKILL.md`.

The locally authored `coding-style-guide` skill defines a code aesthetics and layout guide (whitespace placement, early returns, comment positioning, readability) with per-language guides for Rust, TypeScript, Python, and Dart. It is published standalone at [`ifiokjr/coding-style-guide`](https://github.com/ifiokjr/coding-style-guide); this copy is the canonical source. Path: `Configs/agents/.agents/skills/coding-style-guide/SKILL.md`.

The locally authored `rive` skill covers authoring Rive animations and interactive graphics as text with the `rive` CLI: RML scenes, Luau scripts, WGSL shaders, state machines, and view models. It includes the render-and-look verification loop and the silent-failure classes that pass a clean build. The binary comes from `ifiokjr/nixpkgs` (`extra.rive-cli` in `home.nix`), which publishes prebuilt artifacts only for `aarch64-darwin` and `x86_64-linux`, so it is gated to those two systems. Path: `Configs/agents/.agents/skills/rive/SKILL.md`.

The locally authored `vork` skill covers agent-driven 3D, VFX and motion-graphics work with the `vork` CLI: the scene-JSON render loop, the `std/previs` to `std/final` to `std/path` profile ladder, code-computed contact and motion checks, the metadata receipt that proves an output is fresh, and the unsupported-GPU stop condition. It keeps Blender for interactive modelling, sculpting, UV and rigging, existing `.blend` files, Blender-only add-ons and a fully open-source toolchain, and renders Blender's glTF exports in vork; USD import needs the optional OpenUSD reader, which the read-only Nix store cannot install. The binary comes from `ifiokjr/nixpkgs` (`extra.vork` in `home.nix`), which installs the pinned official release archive for `aarch64-darwin` and `x86_64-linux` only. It is unfree source-available, and the package is a ~600 MB prebuilt tree (about 2.3 GB with its runtime closure), so it rides the existing lite gate rather than installing on lite machines. The Nix wrapper puts `ffmpeg` on `PATH` for video and audio muxing and sets `VORK_NO_UPDATE_NOTIFIER`, because Nix owns updates and the upstream notifier only recommends its installer. Path: `Configs/agents/.agents/skills/vork/SKILL.md`.

The locally authored `solana-audit` skill is a deep security audit workflow for Solana codebases. It covers the sealevel-attacks vulnerability taxonomy with detection heuristics and a ripgrep pack, EVM and cross-ecosystem vulnerability classes with an EVM to Solana mapping, the exploit history of Solana and the wider blockchain ecosystem with root causes, release and deployment and operations security (upgrade authority, multisig timelocks, verified builds, supply chain, incident response), an index of audited open-source Solana programs with links to their public audit reports, and a phased methodology with a tooling matrix and report template. It triggers on any security audit or review request for anything Solana-related, even when the codebase contains no on-chain program code. Path: `Configs/agents/.agents/skills/solana-audit/SKILL.md`.

The locally authored `github` skill is an inventory of recent GitHub features, led by native stacked pull requests and file and video attachments through the `gh` CLI. It exists because model training data lags GitHub's release cadence, so the agent otherwise defaults to older workflows. Path: `Configs/agents/.agents/skills/github/SKILL.md`.

`dot rebuild --update` refreshes all externally managed selections from their configured branches (or, for the package selections, their latest GitHub releases), updates their source manifests, and runs the `agents` setup hooks once so new or removed skill files are reflected under `~/.agents/skills`. For the discovery-driven P-Stack mirror, an update also picks up skills upstream added since the last sync and drops skills upstream removed, then regenerates the derived disabled-skill list from the fresh manifests so the deploy hook strips the right names even for a disabled collection. `dot reload` runs the same hooks after a repository update. The Matt Pocock, Patrol, Cloudflare security-audit, mdt, monochange, pina, Sculta, and Slopper selections also have tracked compatibility links under `Configs/agents/.pi/agent/skills`, which expose the same files to Pi without duplicating them. Cursor, Gemini CLI, OpenCode, Zed, ZCode, and Pi consume the shared path directly. Two harnesses do not, and the `agents` post hook creates directory links for them: Codex skips symlinked `SKILL.md` files when scanning, so each managed skill directory is linked into `~/.codex/skills` pointing at the repo copy where the files are real, and Claude Code reads only `~/.claude/skills`, project `.claude/skills`, plugins, and `--add-dir` directories, so each managed skill directory is linked into `~/.claude/skills` pointing at the deployed copy under `~/.agents/skills`. Linking Claude at the deployed path rather than the repo covers externally synced selections, which are not committed here. Both link steps never replace an existing entry, so a locally installed skill of the same name wins.

The managed `computer-use` skill is a small bridge to the client under `~/.codex/computer-use`. Codex updates that app bundle with the installed Codex version, so every configured harness uses the current client without storing the signed macOS application in git. The first `agents` setup preserves an older Codex-exported copy as `~/.agents/computer-use-codex-export` before Tuckr installs the bridge. The first `agents` setup likewise preserves an older `skills add -g` copy of monochange as `~/.agents/monochange-skills-cli-export` before Tuckr installs the managed skill.

The locally authored `browse` skill bridges to the `browse` MCP server, which drives the user's real Chromium browser through the browse extension and a local relay: the tabs keep the user's cookies, sessions, and extensions, and the user can watch or take over. The `pnpm` group pins `@opencode/browse@0.0.16`, and both OpenCode configs register `browse mcp`. The skill covers named sessions and domain allowlists, Playwright `execute`, handoffs for logins and 2FA, site secrets, pairing, and the environment switches that must stay off. The extension is installed from the Chrome Web Store and pairs with a one-time code; `browse status` and `browse doctor` report the relay, extension, and protocol compatibility. Path: `Configs/agents/.agents/skills/browse/SKILL.md`.

The locally authored `colab-finetune` skill trains LoRA adapters for small open models on Colab GPUs, spending the compute units in a Google AI or Colab plan. It drives Google's official Colab CLI through the `colab` wrapper in the `scripts` group (`Configs/scripts/.local/bin/colab`), which runs `google-colab-cli` at a pinned version and dependency cut-off date through `uvx`. `scripts/finetune.sh` runs a whole job and always stops its session; `scripts/train_lora.py` refuses a model that cannot fit on one GPU with 80 GB of memory, and `scripts/test_train_lora.py` covers its data, scoring and sizing logic. The first sign-in needs the user in a browser. Path: `Configs/agents/.agents/skills/colab-finetune/SKILL.md`.

The locally authored `agent-desktop` skill is the computer-use path for OpenCode, ZCode, and Pi. It targets the `agent-desktop` CLI installed by the `pnpm` group, loads the binary's version-matched guides, and keeps the accessibility snapshot, ref, and verify loop. Codex and Claude Code keep their own computer-use implementations: the skill directory carries a `.harness-exclusions` file naming `codex` and `claude`, and `Hooks/agents/post.sh` honors it when creating or pruning those harness links. The exclusion is per skill rather than a collection toggle, so the files stay in the repository and every other harness reading `~/.agents/skills` still receives the skill.

Each source update is atomic: an incomplete download or missing `SKILL.md` leaves that installed selection unchanged. A sync failure stops the update instead of silently continuing with stale skills. Duplicate target names across the selections are rejected before any source is updated, and deployment verification checks every external source file through its configured shared and compatibility paths.

Tuckr's linker never replaces an existing link, so before it runs the deploy prunes dangling links that point into the checkout — otherwise a skill that moves inside the repository would leave its old per-file links broken and failing verification on every update. The deploy passes `--only-files` so tuckr also creates missing parent directories, which its default mode does not; without it a freshly synced skill's new subdirectories or a disabled skill's stripped directories would fail the link pass with per-file errors.

### Turning Collections Off

Any collection can be switched off without deleting it, so you can compare how your agents behave with and without it:

```bash
dot skills list                    # every collection and its state
dot skills disable poteto          # stop deploying the P-Stack skills
dot skills enable poteto           # deploy them again
dot skills status                  # list the skill names currently stripped
dot skills apply                   # re-read skills.toml after editing it by hand
```

Two files record this. `Configs/agents/.config/agents/skills.toml` holds the intent (which collections are off) and is the only file you should edit. `Configs/agents/.agents/skills/.disabled-skills` is derived from it and lists the resolved skill names, one per line, for the deploy hook to read.

The `matt-pocock` collection is currently disabled, which is why its skills do not appear in an agent's skill list even though the files are present in the repo.

Disabling leaves the files in the repository, so `dot rebuild --update` keeps refreshing them from upstream, and strips the skills out of every harness directory instead: `~/.agents/skills`, `~/.codex/skills`, `~/.claude/skills`, and `~/.pi/agent/skills`. Because nothing is deleted, re-enabling restores the same content offline and needs no network round trip. The tracked Pi compatibility links under `Configs/agents/.pi/agent/skills` are removed and recreated along with the toggle, so a disabled collection leaves no dead links behind.

The `agents` post hook does the stripping, and it runs on ordinary `tuckr` deploys as well as `dot rebuild`, so the setting survives a plain redeploy rather than only holding until the next one. Removal is driven only by the explicit disabled list: the hook never infers that a skill is unwanted from its link state, and it deletes an entry only after confirming the entry points into this repo's managed roots. A locally installed skill that happens to share a name with a disabled one is therefore left alone.

### Coexistence Boundaries

The selected collections have no skill-name collisions. Related skills are intentionally separated by workflow:

- `diagnosing-bugs` owns the end-to-end debugging workflow; P-Stack's `principle-fix-root-causes` and `principle-prove-it-works` are manually invoked guardrails.
- `writing-for-agents` is for agent-consumed instructions such as `AGENTS.md` and skills; `technical-writing` is for general technical prose.
- `handoff` writes forward-looking continuation state; `recall` reconstructs historical work from repository evidence.
- `research` investigates external topics and primary sources; `why` traces design rationale inside a repository and its connected history.
- `ui-integration-testing` chooses the valuable use case, test level, and integration boundary; `patrol-setup` and `patrol-write-test` own Patrol-specific setup and API mechanics.
- `solana-audit` owns Solana-specific audits, including Sealevel programs and Solana release operations. `security-audit` is Cloudflare's general multi-phase review and stays separate from that Solana workflow.
- `sculta` owns 3D modelling (geometry, CAD parts, mesh export); `vork` owns rendering, animation and VFX of that geometry. Blender is the fallback for work neither covers.

## Available Skills

- `dotfiles`: dotfiles-specific Monosecret + 1Password workflow. Path: `~/.agents/skills/dotfiles/SKILL.md`
- `backblaze-upload`: upload files to Backblaze B2 and generate links. Path: `/Users/ifiokjr/.codex/skills/backblaze-upload/SKILL.md`
- `figma`: use Figma MCP for node context/screenshots/variables/design-to-code. Path: `/Users/ifiokjr/.codex/skills/figma/SKILL.md`
- `gh-address-comments`: address PR comments via `gh`. Path: `/Users/ifiokjr/.codex/skills/gh-address-comments/SKILL.md`
- `gh-fix-ci`: inspect/fix failing GitHub Actions checks (with explicit approval before implementation). Path: `/Users/ifiokjr/.codex/skills/gh-fix-ci/SKILL.md`
- `playwright`: browser automation and UI flow checks. Path: `/Users/ifiokjr/.codex/skills/playwright/SKILL.md`
- `yeet`: stage, commit, push, and open PR in one flow when explicitly requested. Path: `/Users/ifiokjr/.codex/skills/yeet/SKILL.md`
- `skill-creator`: create/update skills. Path: `/Users/ifiokjr/.codex/skills/.system/skill-creator/SKILL.md`
- `skill-installer`: install curated or repo-hosted skills. Path: `/Users/ifiokjr/.codex/skills/.system/skill-installer/SKILL.md`

## How To Apply Skills

- Read the chosen `SKILL.md` first; only load what is needed.
- Resolve relative paths from the skill directory before searching elsewhere.
- Reuse bundled scripts/templates/assets when available.
- If multiple skills match, use the minimum set and state order.
- If a skill is missing/unreadable, state that and continue with fallback.
- Do not carry skills across turns unless re-mentioned.

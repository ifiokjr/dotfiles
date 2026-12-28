<p align="center">
  <a href="https://github.com/ifiokjr/dotfiles">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/branding/lockup-dark.svg" />
      <img width="360" src="./docs/branding/lockup-light.svg" alt="dotfiles" />
    </picture>
  </a>
</p>

<p align="center">
  <strong>My machine, versioned.</strong><br />
  Shell, editor, and macOS setup — deployed with Tuckr and Nix.
</p>

<br />

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="docs/getting-started.md"><strong>Getting started</strong></a> ·
  <a href="#available-groups"><strong>Groups</strong></a> ·
  <a href="#common-workflows"><strong>Workflows</strong></a> ·
  <a href="#troubleshooting"><strong>Troubleshooting</strong></a>
</p>

<br />

---

This repository uses [Tuckr](https://github.com/RaphGL/Tuckr), a modern dotfile manager that creates symlinks from this repository to your home directory.

## Quick Start

<br />

For the canonical onboarding flow, start with [docs/getting-started.md](docs/getting-started.md). It now includes opinionated starter workflows for common goals such as a core shell/editor setup, a full workstation install, CI mode, and incremental Nix + Nushell adoption.

### Locked-Down Mode

For a managed machine, [review the minimal installation](docs/locked-down.md) and confirm Nix and the selected tools are permitted. Desktop applications stay externally managed.

```bash
curl -fsSL https://raw.githubusercontent.com/ifiokjr/dotfiles/refs/heads/main/setup | bash -s -- --locked-down
```

### Automated Setup (Recommended)

<br />

Set up your environment with one command:

```bash
# Remote installation (safe default: core preset)
curl -fsSL https://raw.githubusercontent.com/ifiokjr/dotfiles/refs/heads/main/setup | bash

# Full workstation install
curl -fsSL https://raw.githubusercontent.com/ifiokjr/dotfiles/refs/heads/main/setup | bash -s -- --preset workstation

# Run a read-only preflight check first
curl -fsSL https://raw.githubusercontent.com/ifiokjr/dotfiles/refs/heads/main/setup | bash -s -- --doctor

# Or clone anywhere you like, then run locally
git clone https://github.com/ifiokjr/dotfiles.git ~/path/to/dotfiles
cd ~/path/to/dotfiles
./setup
```

The setup script handles everything: Nix installation, repository cloning, Tuckr configuration, and automatic deployment of selected configuration groups.

If you are setting up a new machine or want the human-oriented walkthrough first, use the canonical guide: [docs/getting-started.md](docs/getting-started.md).

**Setup Script Options:**

- `--locked-down` - Use only the standalone Nix group and portable settings
- `--preset <name>` - Choose `core`, `dev`, `workstation`, or `ci`
- `--groups <groups>` - Deploy specific groups (comma-separated; overrides preset selection)
- `--cwd <path>` - Clone to custom location (default: `~/Developer/.dotfiles`)
- `--skip-nix` - Skip Nix installation
- `--lite` - Enable CLI-focused install and skip GUI-heavy applications
- `--desktop` - Mark `machine.nix` `isDesktop = true` (podman/launchd desktop bits)
- `--always-on` - Mark `machine.nix` `alwaysOn = true` (never sleeps, screensaver lock)
- `--android-sdk` - Provision the Android SDK and emulator AVD (desktop macOS only)
- `--no-android-sdk` - Skip Android SDK provisioning
- `--doctor` - Run preflight checks without changing the machine
- `--validate-metadata` - Validate `Configs/*.group.toml` files and exit
- `--dry-run` - Print the setup execution plan and exit
- `--list-groups` - List available configuration groups
- `--explain-group <name>` - Show details for one configuration group
- `--resume` - Resume from the last failed phase or group
- `--from <target>` - Resume from a specific phase or deployment group
- `--only <groups>` - Retry only the specified comma-separated groups
- `--no-confirm` - Run headlessly without interactive prompts
- `--help` - Show help

### Presets

<br />

- `core` - shell, editor, and foundational CLI tooling; this is now the default setup path
- `dev` - `core` plus development tools and managed CLIs
- `workstation` - `dev` plus GUI-heavy personal-machine configuration
- `ci` - minimal non-interactive setup for CI and containers

Examples:

```bash
./setup --preset core
./setup --preset dev
./setup --preset workstation
./setup --preset ci --no-confirm
./setup --dry-run
./setup --list-groups
./setup --explain-group pnpm
./setup --resume
./setup --from nix
./setup --only pnpm,nushell
```

The setup script now prints an execution plan before meaningful deployment work begins so you can see the platform, repository action, bootstrap tools, groups, and hook-bearing groups ahead of time. After a successful run, it also prints a short verification summary for key tools, symlinks, and the Tuckr link state, and writes a machine-readable report to `~/.local/state/dotfiles/setup-report.json`. On failure, it records the last phase so `./setup --resume` and targeted retries are easier to use.

### Manual Tuckr Commands

<br />

```bash
# Add a group (deploy dotfiles)
tuckr add <group>

# Add with force (overwrite existing files)
tuckr add --force <group>

# Remove a group (remove symlinks)
tuckr rm <group>

# Deploy and run hooks
tuckr set <group>

# Check status of all groups
tuckr status
```

## Directory Structure

<br />

```
<dotfiles-repo>/
├── Configs/          # Dotfiles organized by program/group
├── Hooks/            # Pre/post deployment scripts
├── tests/            # Docker integration tests
├── setup             # Automated setup script
└── Dockerfile        # Linux integration test container
```

The repo can be cloned anywhere. The `setup-tuckr-symlink.sh` script creates a platform-specific symlink from Tuckr's expected location to your actual repo path.

The setup flow layers metadata on top of Tuckr conventions:

- `Configs/<group>/` still defines the deployable Tuckr group
- `Hooks/<group>/pre.sh|post.sh|rm.sh` still define actual Tuckr hooks
- `Configs/<group>.group.toml` adds setup-only metadata such as descriptions and dependency ordering

## Available Groups

<br />

### Shell & Terminal

<br />

#### `nushell`

**Location:** `Configs/nushell/.config/nushell/` **Deploys:** `~/.config/nushell/` **Description:** Nushell shell configuration including env.nu, config.nu, login.nu, and custom modules (secrets, direnv).

**Hook:** `post_nushell` - Generates vendor autoload scripts (starship, carapace, atuin, zoxide) via the shared `refresh-nu-vendor-autoloads` script (also run by `dotfiles rebuild` and `dotfiles reload`), sets nushell as default shell via chsh, creates macOS config symlink

#### `zellij`

**Location:** `Configs/zellij/.config/zellij/` **Deploys:** `~/.config/zellij/` **Description:** Zellij terminal multiplexer configuration and layouts.

#### `ghostty`

**Location:** `Configs/ghostty/.config/ghostty/` **Deploys:** `~/.config/ghostty/` **Description:** Ghostty terminal emulator configuration.

### Editors

<br />

#### `helix`

**Location:** `Configs/helix/.config/helix/` **Deploys:** `~/.config/helix/` **Description:** Helix editor configuration including config.toml, languages.toml, languages/ directory, and Steel plugin scripts (helix.scm, init.scm).

#### `scripts`

**Location:** `Configs/scripts/.local/bin/` **Deploys:** `~/.local/bin/` **Description:** Custom utility scripts including:

- `dot rebuild` - Cross-platform system rebuild (`nh darwin switch` on macOS, `nh home switch` on Linux); successful runs also sync managed global pnpm packages. `dot rebuild --latest` updates the checkout and installs the Determinate Nix version pinned in `Configs/nix/.config/nix/determinate-nix-version`, while `dot rebuild --update` refreshes `flake.lock` plus managed external agent skills, advances that pin to the newest advertised Determinate release and installs it, and can commit the changed files with `--commit`; an updated lock that fails to build is rolled back to the previous `flake.lock` so the rebuild continues on the existing inputs. `--approve` answers the update prompts automatically (pending pnpm package permissions and the Determinate Nix version change)
- `dot fleet rebuild` - Discover online macOS and Linux Tailscale peers via `tailscale status --json`, probe each over SSH via `/bin/sh -s` for `dot` and unattended `sudo -n` (excluding hosts without `dot` and skipping hosts that need sudo auth), and run `dot rebuild --latest` in parallel with a live TTY dashboard (`--dry-run`, `--host`, `--include-self`, `--concurrency`, `--timeout`, `--plain`, `--json`). Writes merged per-host logs to `~/.local/state/dotfiles/fleet/<YYYYMMDD-HHMMSS>/<host>.log`; pressing Ctrl-C kills the local SSH processes and exits `130`, though remote rebuilds already underway may continue on the remote host
- `dot projects` - Keep every machine on the checked-in canonical project layout (`cli/lib/projects_manifest.ts`): `status` reports present, missing, conflicting, and occupied projects, `sync` clones only missing ones (dry-run unless `--apply`), `capture` prints a candidate manifest for review, and `--fleet` runs the same check or sync across online Tailscale peers via `/bin/sh -s`
- `dot clean` - Reclaim disk space: AI session transcripts older than 365 days by default (`--days` to change, minimum 183 days; Pi session worktrees remain on a 30-day sweep), regenerable caches, git-ignored build artifacts in projects under `~/Developer` untouched for 30 days (`node_modules`, `build`, `Pods`, `.dart_tool`, `.gradle`, `.next`, `coverage`, …; gated by `--projects-keep-days`), Rust `target/` directories (`cargo-clean-all`), the mbx shared Rust build cache (`mbx gc`), nix garbage (`nh clean user`), old rustup toolchains. Dependency download caches (Nix fetch, cargo registry, npm, uv, deno, gradle, flutter pub) are kept when their filesystem has at least 25% free or their tool is running; `--all-caches` skips only the free-space check and never deletes a cache whose tool is running. Dry-run by default, `--apply` deletes. Only git-ignored directories are removed, so committed `build/` dirs and `dist` output survive. A cache that holds root-owned files (left by a stray `sudo npm install`) is cleared with `sudo rm -rf`, prompting once for a password. Scheduled fleet cleanup jobs run `dot clean --apply`; dependency download caches are protected by the free-space and running-tool checks because deleting `~/.gradle/caches` or `~/.pub-cache` under running builds and globally activated tools breaks them. On macOS, the opt-in `--only devices` target (never in the default set and never scheduled) lists booted iOS simulators and running Android emulators with age and RSS memory, previews read-only by default, and on `--apply` shuts down only devices booted more than 6 hours ago (`--device-hours` to override) with no live client process detected right now naming their UDID, AVD name, or port; eligibility is boot age plus no detected client right now, not elapsed idle time, so paused sessions may qualify; ambiguous or in-use devices are kept. On macOS `dot clean` also warns without acting when `fseventsd` uses more than 4 GB RSS (restarting it needs sudo)
- `dot worktrees` - Remove stale git worktrees under `~/Developer` with no commits and no file changes in the last 30 days (`--days` to change). Staleness is judged by the newer of the last commit and the last source-file change, so a fresh checkout of an old branch or recent uncommitted edits keep a worktree alive. Dry-run by default, `--apply` deletes via `git worktree remove`, so registrations are pruned with the directories; `--force` also deletes worktrees holding uncommitted changes. Branches are left alone, and the current directory, main checkouts, locked worktrees, and `~/.pi/agent/worktrees` (owned by `dot clean --only sessions`) are never removed
- `generate-machine-config` - Auto-detect and generate machine.nix for Nix configuration
- `update:node` - Update Node.js to latest version using pnpm env
- `pnpm:global:sync` - Install the managed pnpm global project packages
- `pnpm:global:add/remove/update/list` - Manage packages in the pnpm global project
- `install:helix:custom` - Build Helix with Steel plugin support
- `setup:env` - Manage the optional `.env.dotfiles` fallback for `OP_SERVICE_ACCOUNT_TOKEN`
- `apple-distribution-rotate` - Propagate a canonical certificate-only 1Password Secure Note and fresh App Store provisioning profiles to mapped `ios-store` items using an operator-local JSON config, Monosecret reads, desktop `op` JSON-stdin writes, and metadata-only launchd ticks; see [docs/apple-distribution-rotation.md](docs/apple-distribution-rotation.md)
- `ci_check` - Run local CI checks before pushing (formatting, shellcheck, nushell, nix)
- `tuckr:redeploy` - Full forced redeploy of all tuckr groups in consistent order (nix first, then alphabetical, then late groups)
- `commands` - List all custom scripts with descriptions
- `test_scripts` - Run the test suite for nushell scripts

### Development Tools

<br />

#### `nix`

**Location:** `Configs/nix/.config/nix/` **Deploys:** `~/.config/nix/` **Description:** Nix system configuration including flake.nix, darwin.nix, and home.nix. Uses nix-darwin on macOS, standalone home-manager on Linux.

**Hook:** `post_nix` - Automatically rebuilds system configuration after deployment

#### `direnv`

**Location:** `Configs/direnv/.config/direnv/` **Deploys:** `~/.config/direnv/` **Description:** Directory-specific environment variable management.

#### `pnpm`

**Location:** `Configs/pnpm/.config/pnpm-global/` **Deploys:** `~/.config/pnpm-global/` **Description:** Managed pnpm project (`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`) for deterministic CLI tool installs on macOS and Linux.

**Hook:** `post_pnpm` - Runs `pnpm:global:sync`, which links the managed manifests into `~/.local/share/pnpm-global` and installs there with normal `pnpm install` semantics. Shell startup adds `~/.local/share/pnpm-global/node_modules/.bin` to PATH.

Pi remains installed through the managed pnpm packages, but `~/.pi/` is intentionally user-managed instead of synced by Tuckr.

#### `dprint`

**Location:** `Configs/dprint/` **Deploys:** `~/dprint.json` **Description:** Code formatter configuration for multiple languages.

#### `kdl`

**Location:** `Configs/kdl/.config/kdl/` **Deploys:** `~/.config/kdl/` **Description:** KDL document formatter configuration.

### Git Tools

<br />

#### `git`

**Location:** `Configs/git/.config/git/` **Deploys:** `~/.config/git/` **Description:** Portable Git main and aliases config files. The `Hooks/git/post.sh` hook ensures `~/.gitconfig` starts with a managed autogenerated include block for these shared files while keeping `~/.gitconfig` itself untracked and undeployed by Tuckr.

#### `lazygit`

**Location:** `Configs/lazygit/.config/lazygit/` **Deploys:** `~/.config/lazygit/` **Description:** Terminal UI for git commands configuration.

## Hooks System

<br />

Tuckr supports hooks that run at different stages of deployment:

### Active Hooks

<br />

- **`Hooks/agents/pre.sh`**: Preserves the previous Codex-exported Computer Use skill before the managed bridge is deployed
- **`Hooks/agents/post.sh`**: Verifies agent tooling and exposes dotfiles-managed skills to Codex
- **`Hooks/git/post.sh`**: Ensures `~/.gitconfig` starts with a managed autogenerated block that includes the shared `~/.config/git/main` and `~/.config/git/aliases` files
- **`Hooks/nix/post.sh`**: Rebuilds system after nix config changes (`nh darwin switch` on macOS, `nh home switch` on Linux), auto-generates machine.nix if missing
- **`Hooks/nushell/post.sh`**: Generates vendor autoload scripts, sets nushell as default shell, creates macOS config symlink
- **`Hooks/pnpm/post.sh`**: Syncs managed pnpm global manifests and installs global packages with lockfile enforcement

### Hook Naming Convention

<br />

Hooks are organized as `Hooks/<group>/<type>.sh`:

- `pre.sh`: Runs before symlinking
- `post.sh`: Runs after symlinking
- `rm.sh`: Runs during removal

Only executable hook scripts need `chmod +x`. Setup metadata lives in sidecar TOML files such as `Configs/nix.group.toml` and is not executed by Tuckr directly.

## Common Workflows

<br />

### Initial Setup (New Machine)

<br />

**Using the automated setup script (recommended):**

```bash
curl -fsSL https://raw.githubusercontent.com/ifiokjr/dotfiles/refs/heads/main/setup | bash

# Lite mode (skip GUI-heavy applications)
curl -fsSL https://raw.githubusercontent.com/ifiokjr/dotfiles/refs/heads/main/setup | bash -s -- --lite
```

**Or manually with Tuckr:**

```bash
# First, ensure the repository is cloned and Tuckr symlink is set up
# (The setup script handles this automatically)

# Deploy core groups
tuckr set nushell
tuckr add --only-files nix

# Deploy development tools
tuckr add dprint direnv git kdl lazygit

# Ensure shared Git config includes are installed
# The git hook updates ~/.gitconfig and keeps the tracked files in ~/.config/git/
tuckr set git

# Deploy terminal environment
tuckr add zellij

# Verify everything
tuckr status
```

### Adding a New Dotfile

<br />

```bash
# Create group directory structure (from your dotfiles repo root)
mkdir -p Configs/newtool/.config/newtool

# Add your config files to Configs/newtool/
# Files should mirror your home directory structure

# Deploy the group
tuckr add newtool
```

### Updating Existing Configuration

<br />

Dotfiles are symlinked, so changes are immediate:

```bash
# Edit file directly in your dotfiles repo
vim Configs/nushell/.config/nushell/config.nu

# Or edit via symlink in home directory
vim ~/.config/nushell/config.nu

# Changes are automatically reflected (same file via symlink)
```

### Environment Variables Setup

<br />

Dotfiles secrets are declared in `~/monosecret.toml` and resolved lazily from Monosecret + 1Password.

```bash
ms check          # verify declared secrets
msr --reason "<why>" <command> # inject secrets into one command
msload --reason "<why>"        # load secrets into the current shell session
```

`~/.env.dotfiles` is no longer the primary secret store. It is only an optional fallback for `OP_SERVICE_ACCOUNT_TOKEN` when keyring/keychain is unavailable or being reset.

```bash
setup:env             # create/verify the optional fallback file
setup:env --set-token # store OP_SERVICE_ACCOUNT_TOKEN in that fallback file
```

**Note:** The `.env.dotfiles` fallback file is created from `Configs/monosecret/.env.dotfiles.example` when you deploy the `monosecret` group.

### Removing a Configuration

<br />

```bash
# Remove symlinks for a group
tuckr rm groupname

# To delete the group entirely (from your dotfiles repo root)
rm -rf Configs/groupname
```

## Platform-Specific Groups

<br />

The `nix` group deploys on all platforms, using nix-darwin on macOS and standalone home-manager on Linux.

Other groups with `_macos`, `_linux`, or `_windows` suffixes only deploy on matching platforms.

## Tuckr vs Stow

<br />

This repository was migrated from GNU Stow. Key differences:

| Feature          | Stow               | Tuckr                     |
| ---------------- | ------------------ | ------------------------- |
| Structure        | Package root       | Configs/ subdirectory     |
| Ignore files     | `.stow-*-ignore`   | None (keep repo clean)    |
| Hooks            | Not supported      | Pre/post/rm hooks         |
| Platform support | Manual scripting   | Built-in suffix detection |
| Configuration    | Command-line flags | Convention-based          |

## Access Location

<br />

Tuckr expects dotfiles at a platform-specific path. The `setup-tuckr-symlink.sh` script creates a symlink:

```
~/Library/Application Support/dotfiles → <your-dotfiles-repo>  (macOS)
~/.config/dotfiles → <your-dotfiles-repo>                      (Linux/BSD)
```

You can edit files from either location (they're the same directory via symlink).

## Troubleshooting

<br />

### Symlink Conflicts

<br />

If you see errors about existing files:

```bash
# Use force to overwrite
tuckr add --force <group>
```

### Hook Not Running

<br />

Ensure hooks are executable (from your dotfiles repo root):

```bash
chmod +x Hooks/*
```

### Group Not Found

<br />

Tuckr looks for groups in `Configs/` directory. Verify (from your dotfiles repo root):

```bash
ls Configs/
```

### Nix Flake Update Issues

<br />

**Problem: "Too many open files" error**

This error occurs when Nix hits the system's file descriptor limit during builds.

```
error: ... could not open '.../.cache/nix/tarball-cache/...': Too many open files
```

**Solution (Automatic):** The dotfiles already handle this! Just use the aliases:

```bash
# Update flake inputs
update

# Rebuild system (automatically increases ulimit before building on macOS)
dot rebuild

# Persist CLI-focused lite mode (skip GUI-heavy apps)
dot rebuild --lite

# Persist full mode (include GUI-heavy apps)
dot rebuild --no-lite

# Validate setup metadata files
./setup --validate-metadata
```

The `dot rebuild` script increases the file descriptor limit to 10,240 before running on macOS, and successful runs explicitly sync managed global pnpm packages.

**Solution (Manual rebuild on macOS):**

```bash
# Increase limit, then rebuild
ulimit -n 10240 && sudo NIX_USER_CONFIG_DIR="$HOME/.config/nix" nh darwin switch ~/.config/nix -H default --impure
```

**Why this happens:**

- Nix builds can open thousands of files simultaneously (downloading, extracting, building)
- macOS default limit is 256 open files (too low for large Nix builds)
- The limit affects both user context and sudo context

**Check your current limit:**

```bash
ulimit -n  # Should show 10240 if using this dotfiles config
```

**Problem: "$HOME is not owned by you" error**

This happens when running `nix flake update` with sudo.

**Solution:** Run `update` without sudo (the alias already does this correctly):

```bash
# Correct (no sudo)
update

# Wrong (don't do this)
sudo update
```

**Why this happens:**

- `nix flake update` needs access to YOUR user's Nix cache at ~/.cache/nix
- Running with sudo changes context to root user ($HOME becomes /var/root)
- Root can't access your user's cache, and builds may fail or use wrong paths

**Problem: `Password:` prompts during the rebuild**

`dot rebuild` asks for your password once up front (`sudo -v`) and refreshes the cached credentials in the background for the duration of the rebuild, so the nix build and the nix-darwin activation share one authentication.

If you are asked for a password _again_ during the activation step, Homebrew is the cause: brew runs `sudo --reset-timestamp` on every invocation, and any privileged brew operation (cask install/uninstall hooks) after that reset has to prompt again. This only happens when the Caskroom has drifted from the Brewfile — e.g. a cask was installed manually that the Brewfile does not list, so `brew bundle --zap --force-cleanup` wants to remove it.

**Solution:** remove the stale cask once, interactively (one password), then rebuilds return to a single prompt:

```bash
brew uninstall --cask --force --zap <cask>
dot rebuild
```

Or let the `post_nix` hook handle rebuilds:

```bash
tuckr set nix
```

## Nix Package Updates

<br />

Custom package definitions are maintained in the external `ifiokjr/nixpkgs` input.

Use:

```bash
dot rebuild --update
```

to update flake inputs (including `ifiokjr-nixpkgs`), refresh `flake.lock`, advance the Determinate Nix pin in `Configs/nix/.config/nix/determinate-nix-version` to the newest advertised release and install it, and sync the selected agent skills from [`cursor/plugins`](https://github.com/cursor/plugins/tree/main/pstack/skills), [`mattpocock/skills`](https://github.com/mattpocock/skills), [`leancodepl/patrol`](https://github.com/leancodepl/patrol/tree/master/skills), and [`cloudflare/security-audit-skill`](https://github.com/cloudflare/security-audit-skill/tree/main/skills/security-audit) before rebuilding. Updated inputs are validated by building the target system closure; if the updated lock fails flake check or to build (for example a package removed from nixpkgs or a broken upstream build), the previous `flake.lock` is restored so the rebuild continues with the existing inputs instead of failing. Other rebuilds leave the installed Determinate Nix untouched unless you pass `--latest`, which installs exactly the pinned version. Resolved source commits are recorded beside the managed skills in source-specific JSON manifests; selections and coexistence boundaries are documented in [`docs/agents/skills.md`](docs/agents/skills.md).

### Node.js Version Management

<br />

Use:

```bash
update:node
```

to install/activate the latest Node.js version via `pnpm env use --global latest`.

### Global pnpm Packages

<br />

Use:

```bash
tuckr set pnpm
```

pnpm v11's special global mode is intentionally not used here: every `pnpm add -g` argument gets a generated isolated project and `pnpm install -g` cannot restore packages from a declarative manifest. Instead, this group installs the Tuckr-managed `package.json` and `pnpm-lock.yaml` as a normal pnpm project at `~/.local/share/pnpm-global`. Shell startup adds that project's `node_modules/.bin` to PATH, making its CLIs globally available while retaining one reviewable source of truth.

Sync always uses `pnpm install --frozen-lockfile --prod`; it never falls back to unlocked resolution. Direct dependencies are exact-pinned, transitive dependencies and integrity hashes come from the committed lockfile, approved lifecycle scripts are declared in `pnpm-workspace.yaml#allowBuilds`, and pnpm itself is pinned by the Nix flake.

pnpm 12 also holds back package-provided agent skills until they are approved. `dot rebuild --update` lists anything awaiting approval and asks once before granting it; pass `--approve` to answer automatically. Approvals are written to the tracked `pnpm-workspace.yaml` (`allowBuilds` and `permissions`) so `--commit` includes them and every machine starts clean.

Use `pnpm:global:add <pkg>`, `pnpm:global:remove <pkg>`, `pnpm:global:update [pkg]`, and `pnpm:global:list` to manage this project intentionally, then commit the resulting `Configs/pnpm/.config/pnpm-global/package.json` and `pnpm-lock.yaml` changes.

Successful `dot rebuild` runs invoke the same managed sync explicitly, so global CLI packages like Pi stay installed after Nix/home-manager updates.

## Testing

<br />

### Docker Integration Test

<br />

A Docker-based integration test validates the full setup + rebuild flow on Linux:

```bash
docker build -t dotfiles-test . && docker run --rm dotfiles-test
```

This builds an Ubuntu 24.04 container, runs the setup script, triggers `nh home switch` via `dot rebuild`, and verifies the result.

### Script Tests

<br />

```bash
nu Configs/scripts/.local/bin/test_scripts
```

## Resources

<br />

- [Tuckr Documentation](https://raphgl.github.io/Tuckr/)
- [Tuckr GitHub](https://github.com/RaphGL/Tuckr)

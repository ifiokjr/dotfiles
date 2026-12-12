# Setup And Deployment

For the human-oriented onboarding path, see [../getting-started.md](../getting-started.md).

## Automated Setup (Preferred)

```bash
# Remote install (safe default core preset)
curl -fsSL https://raw.githubusercontent.com/ifiokjr/dotfiles/refs/heads/main/setup | bash

# Remote install (full workstation setup)
curl -fsSL https://raw.githubusercontent.com/ifiokjr/dotfiles/refs/heads/main/setup | bash -s -- --preset workstation

# Read-only preflight check
curl -fsSL https://raw.githubusercontent.com/ifiokjr/dotfiles/refs/heads/main/setup | bash -s -- --doctor

# Local clone and setup
git clone https://github.com/ifiokjr/dotfiles.git ~/path/to/dotfiles
cd ~/path/to/dotfiles
./setup
```

## Setup Script Options

- `--cwd PATH`: clone to custom path.
- `--preset NAME`: choose `core`, `dev`, `workstation`, or `ci`.
- `--groups GROUPS`: deploy specific comma-separated groups.
- `--skip-nix`: skip Nix install.
- `--lite`: enable CLI-focused install and skip GUI-heavy applications.
- `--desktop`: mark `machine.nix` `isDesktop = true` (podman/launchd desktop bits).
- `--always-on`: mark `machine.nix` `alwaysOn = true` (never sleeps, screensaver lock).
- `--android-sdk`: provision the Android SDK and emulator AVD on desktop macOS machines.
- `--no-android-sdk`: skip Android SDK provisioning.
- `--doctor`: run preflight checks without changing the machine.
- `--validate-metadata`: validate `Configs/*.group.toml` files and exit.
- `--dry-run`: print the setup execution plan and exit.
- `--list-groups`: list available configuration groups.
- `--explain-group NAME`: show details for one configuration group.
- `--resume`: resume from the last failed phase or group.
- `--from TARGET`: resume from a specific phase or deployment group.
- `--only GROUPS`: retry only the specified comma-separated groups.
- `--no-confirm`: non-interactive mode.
- `--help`: show help.

## Presets

- `core`: shell, editor, and foundational CLI tooling; now the default setup path.
- `dev`: `core` plus development tools and managed CLIs.
- `workstation`: `dev` plus GUI-heavy personal-machine configuration.
- `ci`: minimal non-interactive setup for CI and containers.

The setup script prints a human-readable execution plan before deployment so users can see the target repo path, Nix/bootstrap expectations, group order, and hook-bearing groups ahead of time. It also supports discovery commands such as `./setup --list-groups` and `./setup --explain-group pnpm`. After a successful run, setup prints a short verification summary covering key tools, representative symlinks, and the Tuckr path, and writes `~/.local/state/dotfiles/setup-report.json`. If a run fails, setup records the last phase in `~/.local/state/dotfiles/setup-phase` so `--resume`, `--from`, and `--only` can be used intentionally.

## Machine Presets

Machine presets are per-machine feature sets stored in `machine.nix`. They are separate from the setup presets above and independent of `lite`, so a CLI-focused machine can opt into exactly the tools its job needs.

- `agent-apps`: installs the AI coding agent suite — Antigravity (desktop app plus the `agy` CLI), Claude (desktop app; the `claude` CLI comes from the pnpm group), Cursor (desktop app; the cask also links its `cursor` CLI), OpenCode (desktop app; the `opencode` CLI comes from the pnpm group), T3 Code (desktop app; the `t3` CLI comes from Nix), and ZCode (desktop app plus its bundled CLI). Intended for fleet machines that run agents, where `lite` still keeps the GUI-heavy personal apps off.

```bash
dot machine add-preset agent-apps
dot rebuild --add-preset agent-apps   # set the preset and rebuild in one pass
```

The Nix side reads the preset list on every evaluation; removing it with `dot machine remove-preset agent-apps` makes the next rebuild drop the preset-specific casks.

xAI's official Grok Build CLI (`grok`) is installed through the managed pnpm global project as `@xai-official/grok`, so every machine gets it alongside Codex and OpenCode and it is not gated by `agent-apps`. It authenticates through `grok login` on first launch or `XAI_API_KEY` for headless runs; `dot rebuild --update` advances the pinned version through `pnpm:global:update`.

Claude Code's `claude` CLI is managed the same way, as `@anthropic-ai/claude-code`, so `agent-apps` installs only the Claude desktop app and the CLI is never a Homebrew cask.

## Android SDK

On macOS, `./setup` provisions the Android SDK under `~/Library/Android/sdk` when `machine.nix` marks the machine as a desktop (`isDesktop = true` or `alwaysOn = true`), which is the fleet's connected-device host configuration. The phase is idempotent: it reuses an existing SDK and command-line tools, accepts licenses, installs `platform-tools`, `emulator`, the pinned platform/build-tools/NDK, and the arm64 (or x86_64) `google_apis` system image, then creates an AVD only when none exists.

The command-line tools archive is pinned to a Google build and verified by SHA-256. Override the automatic decision with `--android-sdk` or `--no-android-sdk`; CI runners and non-desktop machines skip the phase. T3 Code's Device panel still needs **Agent device access** enabled under Settings > Integrations > Devices before an agent can open the emulator.

## Manual Setup

```bash
./setup-tuckr-symlink.sh
# Then deploy groups using tuckr commands from the architecture/deployment guidance.
```

## Common Commands

```bash
tuckr add <group>
tuckr add --force <group>
tuckr rm <group>
tuckr set <group>
tuckr status

dot rebuild
dot rebuild --lite
dot rebuild --no-lite
./setup --validate-metadata
tuckr set nix
```

## Live Update Model

Configs are symlinked, so editing either the repo file or the deployed path updates the same file immediately.

## Rebuild Safety

`dot rebuild` treats the nightly run as a change to a live machine, not as a best-effort script:

- **Read-only `--dry-run`.** `--dry-run` returns before locking, logging, checkout updates, `machine.nix` generation/edits, or report writes. It builds the configuration plan from existing files or in-memory defaults and prints what would be written with zero filesystem or Git mutations.
- **One rebuild at a time.** Every live run holds `~/.local/state/dotfiles/rebuild.lock` (resolved from the account's canonical passwd home directory, independent of caller `HOME` overrides) through checkout update, build, activation, self-install, and cleanup. On macOS, always invoke `dot rebuild` as the single primary user account (never under `sudo dot rebuild`); the CLI refuses to run as root on Darwin so the machine-wide lock and user profile stay bound to one account. macOS uses `/usr/bin/lockf -k -t 0`; Linux uses `/usr/bin/flock -n -E 75`. A second invocation exits `75` with the lock path instead of waiting or racing (while distinguishing a worker that ran and legitimately exited `75`). The file is created once and never unlinked, so all runs lock the same inode. Workers verify a per-run ownership token against the lock inode and live OS lock state (stale or forged env vars never bypass the lock), and scrub the token before launching build/activation tools. On `SIGINT`/`SIGTERM`, the outer CLI signals the worker — never `lockf` itself — and the worker terminates and awaits every detached child process group before exiting so the OS lock is never released while work is still running. If the wrapper binary is missing or not executable, the rebuild fails closed rather than running unlocked.
- **`--latest` preserves local work and fails closed.** The ordinary path fails closed on any Git inspection error (`git status --porcelain --untracked-files=all` distinguishes a failed command from a clean tree) and only fast-forwards a clean `main` whose HEAD is an ancestor of the fetched `origin/main`. A dirty tree (including all untracked files), another branch, a detached HEAD, local commits ahead of origin, or diverged history prints `update skipped (<reason>); preserving local work` and continues the rebuild on the current checkout. Branch, HEAD, and cleanliness are revalidated immediately before merging with `git merge --ff-only --no-autostash --no-overwrite-ignore`. Nothing is stashed, reset, or cleaned. `--force` still performs the destructive `checkout main` + `reset --hard origin/main` + `clean -fd`, and is the only path that may discard local changes.
- **Build, then activate one verified store output.** Each build attempt writes to a fresh per-attempt GC-rooted out-link and verifies that the canonical target exists as a top-level `/nix/store/<hash>-<name>` directory containing an executable `activate` script inside the store before updating `~/.local/state/dotfiles/last-build` and activating. A stale `last-build` combined with a zero-exit command can never activate. On macOS and ordinary Linux, builds use `nh darwin build` / `nh home build`; on root-only Linux containers without systemd or `nix-daemon`, builds run elevated `nix build <flake>#homeConfigurations.<user>@<system>.activationPackage` via trusted root-owned binaries (`sudo`, `env`, `nix`) with explicit `HOME`, `USER`, `NIX_USER_CONFIG_DIR`, and `DOT_DISABLE_CHECKS_PKGS`. Activation runs once without timeout or retries: macOS sets `/nix/var/nix/profiles/system` with trusted `nix-env` and runs `<store-path>/activate`, requiring both `/nix/var/nix/profiles/system` and `/run/current-system` to resolve to the built store path before reporting success; if activation fails or diverges, it restores the previous profile generation (only while the profile still points at the failed attempt) and attempts to re-activate the previous `/run/current-system` target if it moved. Ordinary Linux runs `<store-path>/activate` unprivileged; root-only Linux preserves the target-user `HOME`/`USER`/`LOGNAME`/`NIX_USER_CONFIG_DIR` contract under `sudo /usr/bin/env`. `nh ... switch <store-path>` is not used because `nh` rejects store-path installables. Check-phase build failures retry up to 3 attempts (each with its own 4h budget) using `DOT_DISABLE_CHECKS_PKGS` only when the check-phase diagnostic belongs to the failing derivation; fixed-output hash mismatches are never retried.
- **Bounded subprocesses.** Wall-clock deadlines bound every non-activation subprocess and kill the entire process group (SIGTERM, probing `kill(-pgid, 0)` until the group clears or escalating to SIGKILL after 5s, with bounded pipe draining): git fetch/local checks 120s, `nix flake update`/`check` 600s, Determinate Nix version 30s / upgrade 900s, managed-skill metadata & `git ls-remote` 30s / `gh auth token` 10s / archive download & extraction 120s, pnpm globals 600s, Homebrew casks 1800s, CLI install 600s, completions 30s, shell integration refresh 60s, and `build` 4h per attempt (up to 3 attempts). There is no idle-output timeout — a cold build may be silent for a long time. Activation and interactive prompts deliberately have no timeout.
- **Explicit outcome on every live run.** Every live rebuild — including early failures, unexpected exceptions, and signal interruptions — routes through one report finalizer after sudo keepalive cleanup, prints a per-step summary (`update`, `flake-update`, `check`, `build`, `activate`, `self-install`, `shell-integrations`), and atomically writes `~/.local/state/dotfiles/last-rebuild.json` via a same-directory rename so yesterday's green JSON is never left behind. Checkout revision/ref, profile target, live system target, recovery result, and top-level failure reason are recorded separately because Tuckr symlinks can expose checkout changes before activation and a failed activation may leave partial state.

## Remote Rebuilds

Headless fleet machines can opt in to passwordless sudo with `unattendedSudo = true` in `machine.nix` (a per-machine flag, intentionally independent of `lite`). With the flag set, machines can be rebuilt unattended without a TTY for the sudo password.

`dot rebuild --latest` also installs exactly the Determinate Nix version tracked in `Configs/nix/.config/nix/determinate-nix-version`, so every fleet machine converges on the same Nix even when upstream advertises a newer release. Advance the pin deliberately with `dot rebuild --update --commit` (then push), or edit the version file and commit it before the machines rebuild. `--update` asks before changing the installed Nix; add `--approve` to skip that prompt in unattended runs.

On macOS, submit the rebuild to launchd when connecting through Tailscale SSH. Activation restarts Tailscale and can terminate the SSH session and its descendants, including `nohup` jobs, before activation finishes. A launchd job survives that restart. Keep the machine's user logged in:

```bash
ssh <host> /bin/sh <<'REMOTE'
set -eu
umask 077
mkdir -p "$HOME/.local/state/dotfiles"
job="$HOME/.local/state/dotfiles/rebuild.plist"
plutil -create xml1 "$job"
plutil -insert Label -string org.dotfiles.rebuild "$job"
plutil -insert ProgramArguments -json '["/bin/sh","-lc","exec \"$HOME/.local/bin/dot\" rebuild --latest"]' "$job"
plutil -insert RunAtLoad -bool YES "$job"
plutil -insert KeepAlive -bool NO "$job"
plutil -insert WorkingDirectory -string "$HOME" "$job"
plutil -insert StandardOutPath -string "$HOME/.local/state/dotfiles/rebuild.log" "$job"
plutil -insert StandardErrorPath -string "$HOME/.local/state/dotfiles/rebuild.log" "$job"
launchctl bootstrap "gui/$(id -u)" "$job"
REMOTE
```

Reconnect and inspect `launchctl print gui/$(id -u)/org.dotfiles.rebuild` and `~/.local/state/dotfiles/rebuild.log`. A finished job has no `pid`; check its `last exit code` and log. Unload the finished job with `launchctl bootout gui/$(id -u)/org.dotfiles.rebuild` before submitting another rebuild under that label. The launchd redirect points at the same file `dot rebuild` logs to on every interactive run (see the rebuild log section in troubleshooting-and-migration), so unattended and interactive rebuilds share one history; `dot rebuild` detects the redirect and appends each line once.

On Linux, a direct SSH rebuild remains available:

```bash
ssh <host> 'dot rebuild --latest'
```

- **macOS**: the flag appends a `NOPASSWD` rule for the primary user to `/etc/sudoers.d/10-nix-darwin-extra-config` (`security.sudo.extraConfig` in `Configs/nix/.config/nix/darwin.nix`).
- **Linux**: the home-manager activation installs and keeps `/etc/sudoers.d/10-home-manager-unattended` in sync (validated with `visudo` before install).
- **Bootstrap**: the rebuild that first enables the flag still needs one interactive authentication. Run it with a TTY (`ssh -t <host> 'dot rebuild --unattended-sudo'`) or at the machine; every later rebuild is fully unattended.
- **Security**: the flag lets any code running as the primary user escalate to root without a password. Only enable it on machines you administer unattended; leave interactive workstations off (default). Toggle with `dot machine set-unattended-sudo on|off` or `dot rebuild --unattended-sudo` / `--no-unattended-sudo`.

### Nightly fleet rebuild

Every machine except the hosts listed in `autoRebuildExcludedHosts` (`Configs/nix/.config/nix/flake.nix`, currently just `bring-the-heat-yo`) rebuilds itself from `origin/main` at 04:30 local time. The exclusion is data: add a hostname there to stop that machine rebuilding unattended, which is what keeps the interactive workstation from racing the user and their agents.

The schedule is declared in Nix, not in per-machine crontabs. macOS uses the `launchd.user.agents.dotfiles-daily-rebuild` agent in `darwin.nix`, which installs into `~/Library/LaunchAgents` so activation loads it through `launchctl asuser` instead of the root-context load that silently skips agents in `/Library/LaunchAgents`. Linux uses the `systemd.user.timers.dotfiles-daily-rebuild` timer in `home.nix`, which requires `loginctl enable-linger <user>` so the user manager runs without an active login.

Inspect a Mac with `launchctl print gui/$(id -u)/org.nixos.dotfiles-daily-rebuild` and `~/.local/state/dotfiles/rebuild.log`. Inspect Linux with `systemctl --user list-timers dotfiles-daily-rebuild` and `journalctl --user -u dotfiles-daily-rebuild`.

A failed or timed-out **build** never reaches activation, so the active Nix generation stays untouched and the next night retries. A failed **activation**, however, is not atomic: even though `dot rebuild` restores the system profile generation (when it still points at the failed attempt) and attempts to re-activate the previous `/run/current-system` target if it moved, partial activation side effects may remain — inspect `~/.local/state/dotfiles/last-rebuild.json` (which records `profileTarget`, `liveTarget`, and `recovery` separately) rather than assuming nothing changed. In addition, Tuckr-deployed config symlinks and files changed in the checkout can still go live before activation (the checkout and the deployed paths are the same files), and a failed `dotfiles` CLI self-install after activation is reported as `DEGRADED` rather than rolling the generation back. A missed 04:30 run is not lost either: `StartCalendarInterval` fires after the Mac wakes, and the Linux timer sets `Persistent = true` so it catches up after power loss too. Unattended runs never approve pnpm permissions: when the log reports approvals pending, run `dot rebuild --approve` on one machine and commit the workspace change it writes.

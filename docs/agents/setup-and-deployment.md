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

- `--locked-down` selects [Locked-Down Mode](../locked-down.md). Only `nix` is allowed, including retries and explicit group selection. It requires Nix and excludes all other presets and workstation flags.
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

Claude Code's `claude` CLI is managed the same way, as `@anthropic-ai/claude-code`, so `agent-apps` installs only the Claude desktop app and the CLI is never a Homebrew cask. `pnpm:global:sync` also exposes Codex, Claude, and OpenCode at `~/.local/bin/<cli>` as wrappers around the pnpm global shims: T3's provider probes and non-interactive shells do not see `~/.local/share/pnpm-global`, and the wrappers reclaim those paths from older Bun-global installs that would otherwise answer with a stale version.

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

### Live fleet rebuild (`dot fleet rebuild`)

Run `dot fleet rebuild` from any machine on the tailnet to rebuild every online fleet host in parallel with a live per-host dashboard:

```bash
dot fleet rebuild --dry-run                 # discover + probe only, print plan
dot fleet rebuild                           # rebuild all ready online peers (concurrency 4)
dot fleet rebuild --host mini01 --host agy01
dot fleet rebuild --include-self            # also rebuild the local machine (locally, not over SSH)
dot fleet rebuild --plain                   # disable dashboard; prefix streamed lines with [host]
dot fleet rebuild --json                    # machine-readable JSON result, no dashboard
```

- **Discovery**: runs `tailscale status --json` and selects online `macOS` and `linux` peers (excluding the local machine unless `--include-self` is passed). No machine names are hardcoded; `--host <name>` (repeatable) filters within the discovered set and errors if a named host is not discovered.
- **Probe & sudo check**: probes candidates in parallel over SSH (`BatchMode=yes`, `ConnectTimeout=5`) using `/bin/sh -s` on stdin so remote login shells such as Nushell work uniformly (self is probed locally). Each probe checks for an executable `dot` (`$HOME/.local/bin/dot` or `command -v dot`, validated as an absolute path) and `sudo -n true`. Peers without `dot` are excluded; peers with `dot` that fail `sudo -n true` are reported as `needs sudo auth` and skipped (enable `unattendedSudo = true` on those hosts first).
- **Execution & options**: ready remote hosts run `exec "$1" rebuild --latest` via `/bin/sh -s <dotPath>` over SSH (`ServerAliveInterval=15`, `ServerAliveCountMax=8`), while `--include-self` runs locally. Control parallelism with `--concurrency <n>` (default `4`) and per-host timeout with `--timeout <duration>` (default `4h`). Exit code is `0` only if every ready host succeeded, `1` if any host failed or was skipped, and `130` on interrupt.
- **Logs**: merged stdout/stderr for every rebuilt host is appended to `~/.local/state/dotfiles/fleet/<YYYYMMDD-HHMMSS>/<host>.log` (alongside each machine's own `~/.local/state/dotfiles/rebuild.log`).
- **Interrupts (Ctrl-C)**: pressing Ctrl-C (`SIGINT`/`SIGTERM`) stops the local `ssh` child processes (`SIGTERM`, escalating to `SIGKILL` after 5s), restores the terminal cursor, prints the summary, and exits `130`. Because `ssh` does not allocate a PTY, killing the local SSH client **does not necessarily stop a remote rebuild** that is already in progress on the target host — inspect that host's `~/.local/state/dotfiles/rebuild.log` before re-running.

### Nightly fleet rebuild

Every machine except the hosts listed in `autoRebuildExcludedHosts` (`Configs/nix/.config/nix/flake.nix`, currently just `bring-the-heat-yo`) rebuilds itself from `origin/main` at 04:30 local time. The exclusion is data: add a hostname there to stop that machine rebuilding unattended, which is what keeps the interactive workstation from racing the user and their agents.

The schedule is declared in Nix, not in per-machine crontabs. macOS uses the `launchd.user.agents.dotfiles-daily-rebuild` agent in `darwin.nix`, which installs into `~/Library/LaunchAgents` so activation loads it through `launchctl asuser` instead of the root-context load that silently skips agents in `/Library/LaunchAgents`. Linux uses the `systemd.user.timers.dotfiles-daily-rebuild` timer in `home.nix`, which requires `loginctl enable-linger <user>` so the user manager runs without an active login.

Inspect a Mac with `launchctl print gui/$(id -u)/org.nixos.dotfiles-daily-rebuild` and `~/.local/state/dotfiles/rebuild.log`. Inspect Linux with `systemctl --user list-timers dotfiles-daily-rebuild` and `journalctl --user -u dotfiles-daily-rebuild`.

A failed rebuild leaves the previous generation active and the next night retries. A missed 04:30 run is not lost either: `StartCalendarInterval` fires after the Mac wakes, and the Linux timer sets `Persistent = true` so it catches up after power loss too. Unattended runs never approve pnpm permissions: when the log reports approvals pending, run `dot rebuild --approve` on one machine and commit the workspace change it writes.

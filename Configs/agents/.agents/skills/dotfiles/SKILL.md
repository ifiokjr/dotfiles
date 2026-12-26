---
name: dotfiles
description: Use for every task in ifiokjr/dotfiles, or whenever work uses its secrets, aliases, Nix setup, Tuckr deployment, or dot CLI.
---

# Dotfiles ecosystem

These dotfiles manage a cross-platform (macOS/Linux) Nix-based development environment. The default shell is Nushell (not Bash). Configuration is deployed via [tuckr](https://github.com/RuktDaGmmer/tuckr) symlinks from `Configs/` groups and rebuilt with Nix/nix-darwin.

## Core rules

1. The shell is Nushell. All interactive terminals use Nushell. Write commands in Nushell syntax, not Bash.
2. Secrets are not ambient. Never assume `GITHUB_TOKEN`, `OPENAI_API_KEY`, etc. exist in the environment. Use the Monosecret workflow below.
3. Prefer aliases. Use the short aliases instead of full commands. They exist for speed and correctness.

## Secrets (Monosecret + 1Password)

Secrets are declared in `~/monosecret.toml` and resolved at runtime via [Monosecret](https://github.com/ifiokjr/monosecret). The profile default is the `op-cached` route: fresh entries are served from a 24h plaintext cache (`~/.env.dotfiles.cache`, mode 600) before 1Password is contacted. A declaration that names its own `providers` route replaces that default, and every 1Password-backed secret in the managed manifest currently names `op-token`, so those reads go straight to 1Password and never touch the cache. Secret values must never be committed to a repository.

The dotfiles provide three Monosecret shortcuts. Each pins the managed `~/monosecret.toml` file. `ms` uses a general management reason, while `msr` and `msload` require a caller-supplied `--reason` that is recorded in Monosecret's audit log:

| Mode | Command | When to use |
|------|---------|-------------|
| Manage | `ms <command>` | Run Monosecret commands such as `check`, `get`, `set`, and `audit` |
| Preferred | `msr --reason "<why>" <command>` | Inject all resolved secrets into one child command, then discard them |
| Session | `msload --reason "<why>"` | Load all declared secrets into the current shell for repeated interactive use |

### Common workflows

```nu
# Verify required secrets can be resolved. Missing values may prompt for input.
ms check

# Run one command with secrets scoped to that child process.
msr --reason "list GitHub pull requests" gh pr list
msr --reason "publish the current crate" cargo publish

# Resolve one value only when an API requires the raw value.
let github_token = (ms get GITHUB_TOKEN)

# Set a value interactively so it does not appear in shell history.
ms set GITHUB_TOKEN

# Review local secret-access records without resolving values.
ms audit

# Intentionally load every declared secret into this interactive shell.
msload --reason "interactive release session"
```

Both secret-loading commands reject missing or blank reasons. Use a concise, specific explanation of the operation; never put a secret value in the reason. `msr` should receive a real executable, not a shell-only alias. For example, use `msr --reason "test with project secrets" devenv shell cargo test` rather than passing the `ds` alias.

### Provider bootstrap

`OP_SERVICE_ACCOUNT_TOKEN` bootstraps automated 1Password access. Monosecret can resolve it from the system keyring, interactive 1Password access, or the mode-600 `~/.env.dotfiles` fallback. Prefer the keyring. Use `setup:env --set-token` only when the keyring is unavailable or being reset; no other secrets belong in that fallback file.

### Local development cache

The `op-cached` route serves secrets from the plaintext `~/.env.dotfiles.cache` while entries are fresh (24h); on a miss or expiry it reads 1Password and writes the values back. It is the profile default for declarations that do not name a route; the current 1Password-backed declarations all name `op-token`, so they bypass it. When a secret does use `op-cached`, `ms check` never fills the cache — the first `msr`/`msload` run after a miss does. For a cached secret, `ms set <NAME>` refreshes the cache automatically; to force a re-read (or wipe plaintext copies from disk) run:

```nu
ms cache clear <NAME>   # one secret
ms cache clear          # every cached secret in the profile
```

### npm trusted publishers

`NPM_OTP` is declared alongside `NPM_TOKEN` in the `registries` section of the shared `Dotfiles` item in the `Development` vault, with `type = "otp"` and `ephemeral = true` (Monosecret 0.5.3+). Monosecret fetches the current six-digit code from the 1Password `OTP` field, using the live `?attribute=otp` value (or the batched `totp` field) instead of the stored `otpauth://` seed. The code rotates about every 30 seconds, so request it immediately before the npm command that needs it. The same code satisfies `npm publish` and other npm operations that challenge for an OTP. For example, to list trusted publishers for a package, run:

```nu
ms run --include "NPM_TOKEN,NPM_OTP" -- sh -c 'NPM_CONFIG_OTP="$NPM_OTP" exec npm trust list "$1"' sh @scope/package
```

Replace `@scope/package` with the package name. The child receives both named factors; `NPM_CONFIG_OTP` keeps the code out of the npm argv. The provider-independent `ephemeral = true` setting keeps `NPM_OTP` out of default resolution and all Monosecret caches, so ordinary `msr` and `msload` calls skip it and the code is never persisted.

### Security rules

- Prefer `msr --reason "<why>"` because secrets exist only in the child process.
- Every reason must describe why access is needed without containing credentials or other secret values.
- Use `msload --reason "<why>"` only for an intentional interactive session; it leaves secrets resident in that shell.
- `ms get <NAME>` writes the raw value to stdout. Never print, log, or paste its output into chat.
- Run `ms set <NAME>` without a value so Monosecret prompts securely instead of recording the value in shell history.
- Never assume secrets are ambient, and never copy resolved values into repository files.
- `~/.env.dotfiles.cache` holds plaintext secret values for 24h. It stays in `$HOME` at mode 600 and is never committed, moved, or printed.

### Troubleshooting

If a command fails with authentication, permission, or rate-limit errors:

1. Retry it with `msr --reason "<why>" <command>`.
2. Run `ms check` to identify unresolved required secrets.
3. If 1Password bootstrap fails, restore keyring access or use `setup:env --set-token` for the service-account-token fallback.
4. Use `msload --reason "<why>"` only when several interactive commands genuinely need the same environment.
5. If 1Password reports rate limiting, stop retrying until the limit resets. Warm-cache runs keep working offline; run `ms cache clear` only when values must be re-read.

Example: if `gh pr list` reports an authentication error, retry with `msr --reason "list GitHub pull requests" gh pr list`.

## Devenv (development environment)

Projects using [devenv](https://devenv.sh) get a managed shell with all dependencies. Always enter the devenv shell before running project commands.

| Alias | Command | Purpose |
|-------|---------|---------|
| `ds` | `devenv shell` | Enter the project's development shell |
| `de` | `devenv up` | Start the project's development services |

Always prefix commands with `ds` when you need devenv: `ds cargo test`, `ds pnpm build`, etc.
When commands need secrets and devenv, use `msr --reason "test with project secrets" devenv shell cargo test`, or run `msload --reason "interactive project test session"` before an interactive `ds cargo test` session.

## Dotfiles CLI (`dot` / `dotfiles`)

The `dotfiles` CLI (aliased as `dot`) manages the dotfiles installation.

| Command | Purpose |
|---------|---------|
| `dot setup` | Install Nix, clone the repo, and deploy groups |
| `dot rebuild` | Rebuild system config (nix-darwin switch or home-manager switch) |
| `dot reload` | Re-deploy Tuckr symlinks without rebuilding Nix or changing the tracked `flake.lock` |
| `dot clean` | Reclaim disk space by deleting stale AI session history, regenerable caches, and git-ignored build artifacts (`node_modules`, `build`, `Pods`, `.dart_tool`, …) in projects under `~/Developer` untouched for 30 days (dry-run by default, `--apply` to delete; dependency download caches are kept when their filesystem has ≥25% free or their tool is running, and `--all-caches` skips only the free-space check) |
| `dot worktrees` | Remove stale git worktrees under `~/Developer` with no commits and no file changes in the last 30 days (dry-run by default, `--apply` to delete, `--force` for uncommitted changes; branches are left alone) |
| `dot doctor` | Run preflight checks without changing the machine |
| `dot groups` | List, deploy, and undeploy config groups |
| `dot machine` | Inspect/modify `machine.nix` (hostname, lite mode, presets) |
| `dot env` | Manage environment config and secrets |
| `dot pnpm` | Manage pnpm global packages |
| `dot version` | Print CLI version and environment info |

Rebuild flags: `--latest` (update the checkout, then install exactly the Determinate Nix version pinned in `Configs/nix/.config/nix/determinate-nix-version`), `--update` (update flake inputs, advance that Determinate Nix pin to the newest advertised release and install it), `--commit` (with --update, commits the changed files: flake.lock, the Determinate Nix pin, managed skills, and pnpm globals, so only a git push remains), `--lite` / `--no-lite`, `--desktop` / `--no-desktop`, `--always-on`, `--add-preset`, `--rebuild-os`, `--dry-run`.

### Rebuild log

Every `dot rebuild` appends its full stdout and stderr to `~/.local/state/dotfiles/rebuild.log`, whether it succeeds or fails. Sessions are delimited by `=== dot rebuild … ===` / `=== exit … ===` markers, and the file is capped at 10 MB by dropping its oldest lines (it keeps the last 8 MB when a trim fires). The launchd fleet flow (see `docs/agents/setup-and-deployment.md`) appends to the same file, so unattended and interactive rebuilds share one history.

When diagnosing a rebuild problem, read the log: the last session starts at the final `=== dot rebuild` marker, and its `=== exit N` footer shows how it ended.

## Essential aliases

### Monosecret

| Alias | Command |
|-------|---------|
| `ms` | `monosecret -f ~/monosecret.toml --reason "dotfiles secret management"` |
| `msr` | Require `--reason "<why>"`, then run one child command through `monosecret run --` |
| `msload` | Require `--reason "<why>"`, then load all declared secrets into the current shell session |

### Shell / editor

| Alias | Command |
|-------|---------|
| `n` / `vim` | `nvim` |
| `hx` | Helix editor (`$EDITOR`) |
| `lg` | `lazygit` |
| `zj` | `zellij` (terminal multiplexer) |
| `cl` | `clear` |

### Dev tools

| Alias | Command |
|-------|---------|
| `ds` | `devenv shell` |
| `de` | `devenv up` |
| `g` | `git` |
| `p` | `pnpm` |
| `co` | `codex --sandbox workspace-write --ask-for-approval on-request` |
| `oc` | `opencode` |

### Docker (Podman)

| Alias | Command |
|-------|---------|
| `dk` | `docker` (podman compat) |
| `dkc` | `docker compose` |
| `dkcu` | `docker compose up -d` |
| `dkcd` | `docker compose down` |
| `dkcl` | `docker compose logs -f` |
| `dkce` | `docker compose exec` |
| `dkps` | `docker ps` |

### Nix

| Alias | Command |
|-------|---------|
| `nr` | `dot rebuild` |
| `nfc` | `nix flake check --impure ~/.config/nix` |
| `nfu` | `nix flake update --flake ~/.config/nix` |
| `ns` | `nix search nixpkgs` |
| `update` | `nix flake update --flake ~/.config/nix` |

### Rust / Cargo

| Alias | Command |
|-------|---------|
| `cr` | `cargo run` |
| `cb` | `cargo build` |
| `ct` | `cargo test` |
| `cch` | `cargo check` |
| `ccl` | `cargo clippy` |
| `cf` | `cargo fmt` |
| `cw` | `cargo watch -x run` |

### File listing (lsd)

| Alias | Command |
|-------|---------|
| `l` | `lsd -lah` |
| `la` | `lsd -lAh` |
| `ll` | `lsd -lh` |
| `lls` | `lsd -G` |
| `lsa` | `lsd -lah` |

### Git (200+ aliases, key ones below)

See `Configs/nushell/.config/nushell/config.nu` for the full list. Most follow the [oh-my-zsh git plugin](https://github.com/ohmyzsh/ohmyzsh/tree/master/plugins/git) conventions.

| Alias | Command | When |
|-------|---------|------|
| `g` | `git` | Any git command |
| `gs` / `gst` | `git status` | Check repo state |
| `ga` | `git add` | Stage files |
| `gaa` | `git add --all` | Stage everything |
| `gc` | `git commit --verbose` | Commit with editor |
| `gca` | `git commit --verbose --all` | Commit all staged |
| `gcam` | `git commit --all --message` | Commit all with message |
| `gco` | `git checkout` | Switch branches |
| `gcb` | `git checkout -b` | Create new branch |
| `gp` | `git push` | Push |
| `gpf` | `git push --force-with-lease` | Force push safely |
| `gl` | `git pull` | Pull |
| `gpr` | `git pull --rebase` | Pull with rebase |
| `gd` | `git diff` | Diff |
| `glog` | `git log --oneline --decorate --graph` | Pretty log |
| `gb` | `git branch` | List branches |
| `gsta` | `git stash push` | Stash changes |
| `gstp` | `git stash pop` | Pop stash |
| `grb` | `git rebase` | Rebase |
| `grh` | `git reset` | Reset |
| `gw` | `git worktree` | Worktree management |

## Project architecture

- `Configs/` holds Tuckr config groups. Each group maps to `~/.config/<group>/` via symlinks.
- `Configs/nix/` holds the Nix flake, `darwin.nix` (macOS), `home.nix` (packages), and `machine.nix` (per-machine).
- `Configs/monosecret/` holds `monosecret.toml`, declaring all secrets and their 1Password paths. Tuckr symlinks the file to `~/monosecret.toml`, so an edit in the deployed checkout is live without a rebuild. A feature worktree is a different checkout; its edit reaches the home symlink after the branch lands and the deployed checkout pulls it (or that group is re-deployed from the worktree).
- `Configs/nushell/` holds the Nushell config, aliases, env, and modules (including `secrets.nu`).
- `Configs/shell/` holds POSIX shell env (bash/zsh) and aliases.
- `Hooks/` holds post-deploy scripts per config group (e.g. `Hooks/nix/post.sh` rebuilds).
- `cli/` holds the `dotfiles`/`dot` Bun-compiled CLI binary.

## Key conventions

- Package manager: Nix (`nix profile add`; never `nix profile install`)
- Shell: Nushell is default; `$env.VAR` syntax, `^cmd` for externals, no `&&` (use `;` or `and`/`or`)
- Git: Conventional commits, feature branches (`feat/`, `fix/`, `ci/`), squash merges
- Formatting: dprint (`dprint check --config Configs/dprint/dprint.json`)
- Rebuild: `dot rebuild` or `nr` after any Nix config change
- Verification: `dot doctor` for preflight checks, `nfc` for flake check

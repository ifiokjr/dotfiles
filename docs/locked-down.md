# Locked-Down Mode

Use this minimal installation on a managed machine or in a restricted environment. It runs standalone Home Manager on macOS and Linux. It leaves the login shell, system defaults, application bundles and existing Home Manager profile alone.

**Confirm that Nix, the selected tools and their downloads are permitted first.** Setup cannot determine what a machine allows. It installs Determinate Nix if absent, which can require administrator access and a system daemon. If unavailable, stop here. There is no fallback package manager.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/ifiokjr/dotfiles/refs/heads/main/setup | bash -s -- --locked-down
```

For a review before installation, use a clean checkout with Bash and curl. A local preview with Nix shows the selection without downloading packages. Without Nix it reports the prerequisite. To exclude tools, create the local application file below **before** installing.

```bash
./setup --locked-down --doctor
./setup --locked-down --dry-run
./setup --locked-down
```

The installer reuses Nix or checks the pinned Determinate installer, clones the public repository if needed and builds `dot` with Bun and frozen dependencies. Only the `nix` Tuckr group runs. Its hook builds a separate generation under `~/.local/state/dotfiles/locked-down`. Setup skips the workstation modules, personal groups, global pnpm packages, agent skills, background jobs, macOS defaults and login shell changes. It does not undo a previous workstation installation.

## Choose software

| Selection                                                                  | Behaviour                                                                                                                           |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Core                                                                       | Home Manager supplies Git, ripgrep, fzf, bat, jq, zoxide, Starship, tmux, ShellCheck, Nushell and Tuckr.                            |
| Helix, Neovim and Codex CLI                                                | Enabled by default. Reuse an executable first, then try the pinned Nix package. Failure leaves the core usable.                     |
| Ghostty, Visual Studio Code, ChatGPT, Slack, Zoom and Yubico Authenticator | Check for existing applications without launching them. Install manually through a permitted source if available for your platform. |
| GitHub CLI, Claude Code, Node.js and pnpm                                  | Opt in individually to reuse or provision with Nix. Runtime dependencies may include Node.js.                                       |
| Zed stable and Homebrew                                                    | Opt in to detection and manual installation only. No casks, formulae or package upgrades run.                                       |

Create `~/.config/dotfiles-local/applications.nix` as a flat Nix attribute set. Omitted keys keep the defaults above. Only known boolean keys are accepted. For example, to keep the editors, omit Codex and skip desktop checks, use the following settings.

```nix
{
  codex = false;
  helix = true;
  neovim = true;
  ghostty = false;
  vscode = false;
  chatgpt = false;
  slack = false;
  zoom = false;
  yubicoAuthenticator = false;
  zed = false;
  githubCli = false;
  claudeCode = false;
  pnpm = false;
  nodejs = false;
  homebrew = false;
}
```

Run `dot rebuild --dry-run` after editing. Disabling an item drops its managed command on rebuild. Existing applications, settings, authentication and external commands remain available. A detected application can still be blocked by the system. If access is denied, leave it disabled.

## Configuration and privacy

The installer writes `{ lockedDown = true; }` to `~/.config/dotfiles-local/machine.nix`. This takes priority over the generated workstation identity, including after regeneration. The separate directory matters because `~/.config/dotfiles` can point into Git on Linux. Keep both Nix files free of secrets. They are evaluated during builds.

- The shell templates load optional `env.nu` and `env.zsh` from that same local directory last. Use them for runtime preferences such as `$env.EDITOR = "hx"` or `export EDITOR=hx`. Keep secrets in your approved runtime secret manager. No automatic sign-in or secret loading runs.
- Git uses portable aliases, colours, diff and merge settings. A new XDG Git config includes `~/.config/dotfiles-local/gitconfig` last. Git reads an existing `~/.gitconfig` afterwards. If you already have an XDG config, add the include there yourself if wanted. No identity or signing defaults are supplied.
- Codex resolves a standalone CLI, then the ChatGPT bundle in `/Applications` or `~/Applications`, then the managed Nix package. The wrapper rechecks each invocation. A blocked executable stops the lookup. Configure private integrations in your existing `~/.codex` files. Setup never writes there.
- Setup copies missing settings once. Existing shell, Git and editor settings take precedence, including any plugins they already start. To integrate with an existing shell, review and source [env.zsh](../lib/locked-down/env.zsh) or [config.nu](../lib/locked-down/config.nu) from your checkout. Start Nushell with `nu`. The default Linux shell may require adding `~/.local/bin` and `~/.local/state/dotfiles/locked-down/generation/home-path/bin` to PATH first.
- Use stable Ghostty 1.1.0 or newer. The shared configuration keeps the keybindings and uses the terminal's default font. Verify the version manually if it cannot be read from the bundle.
- [Neovim](../lib/locked-down/init.lua) and [Helix](../lib/locked-down/helix.toml) use built-in settings. The [VS Code template](../lib/locked-down/vscode.json) is seeded only before first installation. Add any permitted plugins, extensions, formatters, language servers, debug adapters or AI tools individually in local settings. Setup installs none.
- Enable `zed` only for stable Zed. The [template](../lib/locked-down/zed.json) disables AI, telemetry, updates, automatic HTML extension installation, language servers and SSH configuration discovery. It configures no connections or accounts and starts with an empty tab. Review an existing settings file yourself. [Zed settings](https://zed.dev/docs/reference/all-settings) cannot enforce a ban on manual [remote connections](https://zed.dev/docs/remote-development) or sign-in. Leave Zed disabled if you require that guarantee.

## Verify, update and recover

`dot status`, `dot doctor` and `dot packages` show the group, package selection, missing commands and manual actions. Counts cover selected tools and applications, excluding transitive dependencies. A preview reports missing commands, not version or dependency changes. The last installation summary is in `~/.local/state/dotfiles/setup-report.json`.

```bash
dot rebuild --dry-run
dot rebuild
dot rebuild --update
tuckr set nix
```

The update refreshes the nixpkgs and Home Manager inputs in the checkout's flake lock. Review repository changes before pulling them. Rebuilds never run the system switch or workstation update hooks.

- Use `--no-confirm` for unattended setup only when installation is permitted. Use `--list-groups` to see the selection and `--validate-metadata` with Nushell to check metadata.
- The dedicated flag rejects `--preset`, `--skip-nix`, `--lite`, `--desktop`, `--always-on`, `--android-sdk` and `--with-runner`. Only `nix` is accepted with `--groups` or `--only`.
- After interruption, run `./setup --locked-down --resume`. Alternatively use `--from nix`, `deploy:nix`, `deploy`, `install-nix`, `install-tuckr`, `install-nushell`, `install-dot-cli` or `setup-tuckr-symlink`. Retries recheck temporary bootstrap tools. Do not combine `--from` and `--resume`.
- For conflicts, inspect the existing Tuckr link, Nix files and local `dot` commands. Back up conflicting files yourself before moving them. For a missing marker, rerun `./setup --locked-down`. Invalid settings stop the rebuild.

### Switch modes explicitly

Back up local customisations first. Move **both** `~/.config/dotfiles-local/machine.nix` and `~/.local/state/dotfiles/locked-down` to a private backup outside the checkout. Either location keeps the restricted commands active. Move the `~/.local/bin/dot` and `dotfiles` symlinks only if they point to that generation's CLI. Review the seeded shell and application files and run `./setup --preset core --dry-run` before choosing a normal installation. Other presets can install services and change system settings.

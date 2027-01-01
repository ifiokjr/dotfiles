# Repository Architecture

## Structure

- `Configs/`: configuration groups plus sidecar `*.group.toml` metadata files.
- `Hooks/`: `pre.sh`, `post.sh`, and `rm.sh` scripts per group.
- `lib/setup/`: reusable setup helpers for metadata resolution, deployment orchestration, and doctor checks.
- `setup`: automated bootstrap/deploy script.
- `setup-tuckr-symlink.sh`: creates platform-specific Tuckr symlink.
- `readme.md`: primary human documentation.

## Group Deployment Model

- Group files map to home paths through symlinks.
- `Configs/<group>/.config/<tool>/...` maps to `~/.config/<tool>/...`.
- `Configs/<group>/...` root files map to `~/...`.

## Locked-Down Mode

The dedicated flag selects internal preset `locked-down`. Only `nix` qualifies and its `locked_down_depends_on` replaces the usual scripts dependency. The hook dispatches before workstation setup. The local machine file and separate state directory also gate the CLI and impure flake evaluation.

`locked-down.nix` supplies the allowlist for inventory and Home Manager. The standalone generation has no workstation imports, file management, services or profile migration. `lib/locked-down/run.sh` roots the generation, checks optional tools separately and seeds only missing portable settings. See [installation and recovery](../locked-down.md). Run `tests/locked-down.sh` on Linux with Nix, Git, Bun and Nushell to exercise a temporary home using the Git index.

## Ordering And Dependencies

- Tuckr remains the deployment engine:
  - `Configs/<group>/` defines the deployable group contents.
  - `Hooks/<group>/pre.sh|post.sh|rm.sh` define actual Tuckr hooks.
- `setup` now derives orchestration from per-group metadata in `Configs/<group>.group.toml`:
  - human-readable descriptions
  - preset membership (`core`, `dev`, `workstation`, `ci`)
  - dependency ordering (for example `nix` depends on `scripts`, `helix` depends on `nushell`)
- Platform-suffixed groups (for example `_macos`, `_linux`) still deploy only on matching platforms, and metadata can further narrow platforms if needed.

## Active Hooks

- `Hooks/agents/pre.sh`: Preserve a previous Codex-exported Computer Use skill before the managed bridge is deployed, and remove superseded config symlinks.
- `Hooks/agents/post.sh`: Verify agent tooling and expose dotfiles-managed skills to Codex.
- `Hooks/nix/post.sh`: rebuild system config after Nix deployment.
- `Hooks/nushell/post.sh`: generate vendor autoload and configure shell behavior.
- `Hooks/pnpm/post.sh`: sync managed pnpm global manifests and install global packages.
- `Configs/*.group.toml`: setup-only metadata files parsed by Nushell during preset selection and dependency resolution.

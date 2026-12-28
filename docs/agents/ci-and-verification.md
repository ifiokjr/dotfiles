# CI And Verification

## CI Workflows

- `.github/workflows/ci.yml`: fast checks, plus the `security-audit` job.
- `.github/workflows/ci-nix.yml`: Nix setup/build validation for Nix-related changes.
- `.github/workflows/update-nix.yml`: daily flake lock updates via PR, validated by evaluating the target Darwin system closure in addition to `nix flake check` (which alone does not force `home.packages`). `dot rebuild --update` validates the same way at runtime by building the target closure and restores the previous `flake.lock` if it fails to build.
- `.github/dependabot.yml`: weekly bumps for the SHA-pinned actions.

## Security Regression Suite

`tests/security-audit.sh` encodes every attack vector fixed in the 2026-10
security audit (plus invariants like "the firewall stays enabled" and "actions
stay SHA-pinned") as grep-able regression checks. It runs in CI and locally:

```bash
tests/security-audit.sh              # audit this checkout
tests/security-audit.sh --self-test  # inject each violation into a scratch
                                     # copy and prove the checks catch it
tests/security-audit.sh --list       # list check names
```

When you intentionally change one of the guarded behaviors (for example
re-enabling a bypassed permission mode on an expendable machine), update the
matching check and its `mutate_*` counterpart in the same PR so the self-test
stays green — a check that cannot fail is noise. Add new checks by following
the `reg`/`check_<name>`/optional `mutate_<name>` conventions in the script.

## Docker Integration Test

CI builds the Docker image with `DOTFILES_CI_FAST=1` and GitHub Actions layer caching. That path deploys the full configuration and generates `machine.nix`, but skips the home-manager rebuild: without a working FlakeHub cache the rebuild spends 1-2 hours compiling Nix from source. A plain `docker build -t dotfiles-test .` keeps the full rebuild for local Linux confidence.

## Pre-Push Verification

Run before pushing relevant changes:

```bash
dprint check --config Configs/dprint/dprint.json
shellcheck setup setup-tuckr-symlink.sh Hooks/*/pre.sh Hooks/*/post.sh
tests/check-docs-consistency.sh
tests/security-audit.sh

# If nix files changed
nix flake check ./Configs/nix/.config/nix --impure --no-build
# Builds the target closure; catches packages removed from nixpkgs and
# build failures (requires machine.nix via NIX_USER_CONFIG_DIR or ~/.config/nix).
NIX_USER_CONFIG_DIR="$HOME/.config/nix" nix build --no-link --impure --no-write-lock-file \
  ./Configs/nix/.config/nix#darwinConfigurations.default.config.system.build.toplevel

# If nix packages/config changed
dot rebuild
docker build -t dotfiles-test .

# Optional local workflow runs
act -j lint
act -j test
```

Convenience script:

```bash
nu Configs/scripts/.local/bin/ci_check
```

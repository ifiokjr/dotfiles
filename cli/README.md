# Dotfiles CLI

Unified CLI for managing dotfiles — setup, rebuild, reload, doctor, and more.

After a rebuild, the binary is auto-compiled atomically with Bun (`bun build --compile`) and installed to `~/.local/bin/dotfiles` with a `dot` symlink alias for quick access.

Every `dot rebuild` appends its full stdout and stderr to `~/.local/state/dotfiles/rebuild.log` — success or failure. Sessions are delimited by `=== dot rebuild … ===` and `=== exit … ===` markers, and the file is capped at 10 MB by dropping its oldest lines, so failed or warned rebuilds can be diagnosed after the fact.

```bash
dot --help          # show all commands
dot help groups     # detailed help for a subcommand
dot groups list     # via the shorter alias
dot reload --force  # force overwrite existing symlinks
```

## Quick Start

```bash
# Install dependencies (pinned in cli/bun.lock)
cd cli && bun install --frozen-lockfile

# Run directly with Bun
cd cli && bun run run -- --help

# Or compile to a standalone binary
cd cli && bun run compile:dev
./dotfiles --help
```

## Development

```bash
cd cli

# Install pinned dependencies
bun install --frozen-lockfile

# Run in dev mode (auto-reloads on changes)
bun run dev -- --help

# Type checking (tsc --noEmit)
bun run check

# Linting (oxlint)
bun run lint

# Auto-format (uses dprint for all files including cli/)
# Run from repo root — dprint is the single formatter for the entire repo
dprint fmt

# Run all checks (typecheck + oxlint)
bun run check:all

# Run tests / coverage (90% lib line-coverage threshold)
bun run test
bun run coverage

# Compile the binary (atomic production install into Configs/scripts/.local/bin/dotfiles)
bun run compile
```

## Alias

The `dotfiles` binary also installs a `dot` symlink alias:

- `dotfiles` — full command name
- `dot` — short alias (~3 chars, doesn't conflict with existing Unix commands like `df`)

Both point to the same compiled binary.

## Atomic Compilation & Migration Bridge

All build entry points (`bun run compile`, `dot self install`, `./setup`, and `Hooks/nix/post.sh`) share `cli/scripts/compile.ts` (`cli/lib/compile.ts`):

- Resolves symlinks on the output path so `~/.local/bin/dotfiles` stays a symlink and the real checkout binary is updated in place.
- Compiles to a unique sibling temp file on the same filesystem with `--no-compile-autoload-dotenv`, `--no-compile-autoload-bunfig`, `--no-compile-autoload-tsconfig`, and `--no-compile-autoload-package-json` so cwd files never affect `dot`.
- Smoke-tests `<temp> version` before atomically renaming over the target; any failure leaves the existing binary untouched and removes the temp file.

`cli/main.ts` and `cli/deno.json` (`{"nodeModulesDir":"none"}`) form a temporary Deno-to-Bun migration bridge so machines upgrading from an older Deno-compiled `dot` via `dot rebuild --latest` automatically recompile themselves to Bun on first run. Both files can be removed once every machine has upgraded.

## Tooling

| Tool           | Purpose                                                            | Command             |
| -------------- | ------------------------------------------------------------------ | ------------------- |
| **Bun**        | Runtime, test runner (`bun:test`), standalone compiler             | `bun run test`      |
| **TypeScript** | Strict type checking (`tsc --noEmit`)                              | `bun run check`     |
| **oxlint**     | Fast JavaScript/TypeScript linting                                 | `bun run lint`      |
| **dprint**     | Formatting for the entire repo (including `cli/` TypeScript files) | `dprint fmt`        |

> **Note:** Formatting is handled exclusively by dprint (runs from repo root). The `cli/` directory uses tabs and the same dprint typescript plugin as the rest of the repo.

### Full verification pipeline

```bash
# From repo root:
dprint check --config Configs/dprint/dprint.json   # format check (all files)
cd cli && bun install --frozen-lockfile && bun run check:all && bun run coverage
```

## Architecture

- **Phase 1:** CLI wrapper around existing bash/nushell scripts
- **Phase 2 (current):** Port low-risk command logic natively when it improves readability and testability
- **Phase 3 (future):** Interactive mode, TUI dashboard, completions

`dot setup` intentionally remains a thin wrapper around the existing setup script. Setup is a system-level bootstrapper that installs Nix, creates symlinks, and applies host configuration, so keeping the battle-tested shell script avoids bloating the CLI with risky duplicate orchestration.

See `docs/proposals/dotfiles-cli.md` for the original proposal and migration context.

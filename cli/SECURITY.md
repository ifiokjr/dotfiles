# CLI Dependency Security Analysis

## Dependencies

All dependencies are pinned to exact versions in `cli/package.json` with SHA-512 integrity hashes locked in `cli/bun.lock`, and installed with `bun install --frozen-lockfile`. The JSR-published Cliffy package is fetched via the scoped registry `@jsr = "https://npm.jsr.io"` in `cli/bunfig.toml`.

### Runtime Dependencies

| Package                | Version | Source            | Risk                                                            |
| ---------------------- | ------- | ----------------- | --------------------------------------------------------------- |
| `@jsr/cliffy__command` | 1.3.1   | JSR (`npm.jsr.io`) | Low — mature CLI framework, MIT licensed, maintained by @c4spar |

Standard filesystem, path, TOML parsing, and process APIs come directly from Bun (`Bun.spawn`, `Bun.TOML`, `Bun.which`) and Node built-ins (`node:fs/promises`, `node:path`, `node:os`, `node:url`) with no additional runtime packages.

### Dev Dependencies

| Package      | Version | Source | Risk                                          |
| ------------ | ------- | ------ | --------------------------------------------- |
| `@types/bun` | 1.4.5   | npm    | Low — type definitions only, not in binary    |
| `oxlint`     | 1.67.0  | npm    | Low — linter only, not in compiled binary     |
| `typescript` | 6.0.3   | npm    | Low — type checker only, not in compiled binary |

### Key Security Points

1. **Runtime network access is limited and pinned to known hosts.** The
   compiled binary itself embeds only local TypeScript files and Cliffy, while
   `lib/managed_skills.ts` fetches from `api.github.com`, `codeload.github.com`,
   and `registry.npmjs.org` (with SHA-512 SRI verification on npm tarballs)
   during the explicit `dot rebuild --update` flow, and `lib/zaiUsage.ts`
   queries `api.z.ai` for Z.AI coding-plan quota inspection. Everything else is
   local.

2. **Integrity pins.** `cli/bun.lock` pins every package (direct and
   transitive) to an exact URL and SHA-512 integrity hash. Tampering with any
   dependency fails `bun install --frozen-lockfile`.

3. **Isolated standalone compilation.** `cli/lib/compile.ts` passes
   `--no-compile-autoload-dotenv`, `--no-compile-autoload-bunfig`,
   `--no-compile-autoload-tsconfig`, and `--no-compile-autoload-package-json` to
   `bun build --compile`, so a hostile `.env`, `bunfig.toml` preload,
   `tsconfig.json`, or `package.json` in the caller's working directory cannot
   inject code or environment variables into `dot`.

4. **Atomic binary replacement.** Compilation always targets a unique sibling
   temp file on the same filesystem, smoke-tests `version`, and swaps into place
   with `rename()` (resolving symlinks rather than replacing them), so an
   interrupted or failing build cannot leave a broken or missing CLI binary.

5. **Small attack surface.** The CLI invokes external tools (`tuckr`, `nushell`,
   `monosecret`, `git`, `nix`) using array-form `Bun.spawn` (no shell string
   interpolation of external input). It does not accept arbitrary input over the
   network.

6. **Privileged execution.** Commands that run under `sudo` resolve their
   target binary from root-owned directories only (`privilegedPathEnv()` in
   `lib/config.ts`, plus `secure_path` in `darwin.nix`), so a shim planted in a
   user-writable bin directory cannot execute as root via `dot rebuild`.

7. **Dev tools are build/check-only.** `oxlint`, `typescript`, and `@types/bun`
   run during `bun run check:all` and CI and are not bundled into the compiled
   binary.

# secscan

Hourly, read-only security scan for this Mac and the three Mac Minis.
Installed 2026-11-05. Nothing here modifies system state.

## How it runs

An hourly T3 scheduled task runs `fleet-scan.sh`. That scans all four machines
in parallel — this Mac directly, the Minis over SSH (Tailscale) — and prints one
JSON document. It notifies by itself: modal alert for critical, sound for high.

No agent or delegate sits in the hourly path, so a run costs one shell command.

## Files

| File | Runs on | Purpose |
|---|---|---|
| `secscan.sh` | all four | The scanner. Read-only. JSON on stdout, report in `reports/`. |
| `remote-scan.sh` | all four | One scan, compact envelope on stdout, no notification. |
| `notify.sh` | laptop | macOS notification. Critical raises a modal alert. |
| `fleet-scan.sh` | laptop | Runs all four in parallel, aggregates, notifies. |
| `latest.json` / `latest.md` | each | Most recent report. |
| `reports/` | each | Timestamped history, pruned to the newest 200. |
| `cache/` | each | OSV advisory cache. Deleting it only costs one slower run. |

## What it checks

1. **Shell init** — every file that executes at login (`zshenv`, `zshrc`, `zprofile`,
   `profile.d`, fish `conf.d`, nushell `config.nu`/`env.nu`, …): world-writable modes,
   foreign ownership, symlinks escaping trusted roots, and 18 injection patterns
   (curl-pipe-shell, base64-pipe-shell, `eval "$(curl …)"`, DYLD/LD injection, history
   tampering, keychain dumps, pastebin hosts, raw-IP URLs, TLS-verify-off, setuid,
   quarantine stripping, key exfiltration), plus functions and aliases that shadow
   `sudo`, `ssh`, `git`, `curl`, `security`.
2. **PATH hygiene** — volatile or group/world-writable directories in `PATH`.
3. **Persistence** — launch agents and daemons outside SIP-protected roots: binaries in
   `/tmp` or caches, unsigned autostart binaries, inline script payloads; cron, `at`,
   `periodic`; `authorized_keys`; `gitconfig` `insteadOf` and `hooksPath`.
4. **Node ecosystem** — global install scripts that download or execute code, registry
   overrides, `script-shell` overrides, `NODE_OPTIONS`/`NODE_PATH` set from a startup
   file, and npm-worm IOCs (`bun_environment.js`, `setup_bun.js`, `shai-hulud` markers).
5. **MCP servers** — each server is parsed as a unit (command plus args, whether they
   sit on one line or the next). Flags package runners that do not pin an exact
   version, commands in volatile paths, and `deno run -A`. These processes start on
   every agent session, so an unpinned one runs whatever was published last.
6. **macOS posture** — SIP, FileVault, application firewall, Gatekeeper, pending
   updates, XProtect version.
7. **Disk space** — 90% is high, 97% is critical. A full disk blocks security updates
   and breaks the scanner itself.
8. **Network** — services listening on all interfaces.
9. **CVEs** — every package version from global node installs, up to 200
   `package-lock.json` / `yarn.lock` / `Cargo.lock` files, and `pip freeze`, queried
   against OSV in batches. Only package name and version leave the machine. Advisories
   are cached locally; CVSS 3.1/4.0 base scores are computed for severity, and `MAL-*`
   advisories (known-malicious packages) are reported as critical.
10. **Filesystem** — permissions on credential files, recent dotfile writes.

## Hourly diffing

Every finding gets a stable key (`category|title|path`). Each run marks findings
`isNew` by comparing against `latest.json`, so the hourly report surfaces changes
instead of repeating 160 findings. The scanned lockfile set is sorted by path and
capped, so it does not churn between runs.

## Running it by hand

```
~/.local/share/secscan/fleet-scan.sh              # all four machines, notifies
~/.local/share/secscan/fleet-scan.sh --no-notify  # all four, silent
~/.local/share/secscan/secscan.sh                 # this machine only, JSON
~/.local/share/secscan/secscan.sh --no-network    # skip OSV and update checks
SECSCAN_DEBUG=1 ~/.local/share/secscan/secscan.sh # per-stage timings

jq -r '.findings[] | select(.severity=="critical") | .title' ~/.local/share/secscan/latest.json
```

Full run: ~90s per machine, ~2 min for the fleet in parallel.

## Notes

- The Minis' login shell is **nushell**, so remote invocation is
  `ssh <host> zsh -lc <script>` — the nix profile PATH (`jq`, `curl`) only exists
  for a login zsh.
- `secscan.sh` uses `/usr/bin/stat` explicitly: nix's GNU coreutils shadow the BSD
  tools here, and `stat -f` means something different in each.
- Updating the scanner means re-copying `secscan.sh` to each Mini with `scp`.

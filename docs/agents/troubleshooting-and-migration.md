# Troubleshooting And Migration

## Troubleshooting

```bash
# Overwrite conflicting files during deploy
tuckr add --force <group>

# Ensure hooks are executable
chmod +x Hooks/*/pre.sh Hooks/*/post.sh

# Rebuild Nix config
dot rebuild
# or
tuckr set nix
```

If a platform-specific group does not deploy, confirm the group suffix matches the current OS.

## Rebuild log

Every `dot rebuild` appends its full stdout and stderr to `~/.local/state/dotfiles/rebuild.log`, success or failure. Each run is delimited by a `=== dot rebuild … ===` header and an `=== exit N … (duration) ===` footer, so the latest session is the text between the last header and the last footer. The file is capped at 10 MB: once it grows past the cap, the oldest lines are dropped and roughly the newest 8 MB are kept.

Inspect it when a rebuild failed or printed warnings after the terminal is gone (for example after an unattended SSH rebuild):

```bash
# Show the most recent session
awk '/^=== dot rebuild /{buf=""} {buf = buf $0 ORS} END{printf "%s", buf}' ~/.local/state/dotfiles/rebuild.log
```

The launchd fleet flow writes the same file, so unattended and interactive rebuilds share one history.

## Booted Simulators, Emulators, And fseventsd

Abandoned booted iOS simulators and running Android emulators can leave tens of GB resident and push a machine into sustained swap. On macOS, `dot clean` has an opt-in `devices` target (never part of the default categories and never scheduled) that previews read-only first:

```bash
dot clean --only devices                # list devices, age, and RSS; shut down nothing
dot clean --only devices --apply        # shut down devices booted > 6h with no detected client
dot clean --only devices --device-hours 2
```

Only devices booted more than `--device-hours` ago (default 6) AND with no live client process detected right now naming their UDID, AVD name, or port are shut down. Eligibility is boot age plus no detected client right now, not elapsed idle time; paused sessions may qualify. Simulator-internal app processes and Claude's passive `simctl spawn <UDID> notifyutil … -w` watcher are not treated as clients; simulator memory is summed across its process tree. In-use or ambiguous devices are kept; missing `xcrun`, `adb`, or `ps` skips or keeps instead of guessing. On macOS every `dot clean` also warns, without acting, when the `fseventsd` resident set exceeds 4 GB; restarting it requires sudo (`sudo killall fseventsd`).

## Migration Notes

This repo migrated from GNU Stow to Tuckr.

- Package layout moved to `Configs/`.
- Hook support is now native (`pre`/`post`/`rm`).
- Platform-aware group suffixes are built in.
- Historical migration artifacts are in `.migration/` and are not deployed.

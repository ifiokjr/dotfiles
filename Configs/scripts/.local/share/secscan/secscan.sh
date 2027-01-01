#!/bin/zsh
# secscan.sh — hourly macOS security posture scan.
#
# Read-only: never modifies system state. Emits JSON + Markdown.
# Every finding carries a stable `key` so hourly runs can report only what is new.
#
# usage: secscan.sh [--no-network] [--deep] [--out DIR]

emulate -L zsh
setopt no_nomatch null_glob

VERSION="1.1.0"
SECSCAN_DIR="${SECSCAN_DIR:-$HOME/.local/share/secscan}"
NETWORK=1
DEEP=0
OUT_DIR=""

while (( $# )); do
  case "$1" in
    --no-network) NETWORK=0 ;;
    --deep) DEEP=1 ;;
    --out) shift; OUT_DIR="$1" ;;
    -h|--help) print -r -- "usage: secscan.sh [--no-network] [--deep] [--out DIR]"; exit 0 ;;
    *) print -ru2 -- "secscan: unknown arg: $1"; exit 2 ;;
  esac
  shift
done

HOST="$(scutil --get ComputerName 2>/dev/null || hostname -s)"
TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/secscan.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FINDINGS="$TMP/findings.jsonl"
: > "$FINDINGS"

zmodload zsh/datetime 2>/dev/null
T0=${EPOCHREALTIME:-0}
step() {
  [[ -n "${SECSCAN_DEBUG:-}" ]] || return 0
  print -ru2 -- "[$(printf '%.2f' $(( EPOCHREALTIME - T0 )))s] $1"
}

# ---------------------------------------------------------------- portability
# GNU coreutils from nix shadow the BSD tools on some of these machines, so
# every stat call goes through a wrapper that tries BSD first and GNU second.
s_mode()  { /usr/bin/stat -f '%Lp' "$1" 2>/dev/null || stat -c '%a' "$1" 2>/dev/null; }
s_owner() { /usr/bin/stat -f '%Su' "$1" 2>/dev/null || stat -c '%U' "$1" 2>/dev/null; }
s_size()  { /usr/bin/stat -f '%z' "$1" 2>/dev/null || stat -c '%s' "$1" 2>/dev/null; }
s_perms() { /usr/bin/stat -f '%Sp %Su:%Sg' "$1" 2>/dev/null || stat -c '%A %U:%G' "$1" 2>/dev/null; }

# `timeout` is coreutils-only; run without it when absent.
bounded() {
  local secs="$1"; shift
  if command -v timeout >/dev/null 2>&1; then timeout "$secs" "$@"; else "$@"; fi
}

# ---------------------------------------------------------------- emit

# NOTE: never name a local `path` or `fpath` — both are tied to zsh's PATH array
# and assigning them silently rewrites the command search path.
emit() {
  local sev="$1" cat="$2" title="$3" detail="$4" loc="${5:-}" fix="${6:-}"
  jq -cn \
    --arg sev "$sev" --arg cat "$cat" --arg title "$title" \
    --arg detail "$detail" --arg loc "$loc" --arg fix "$fix" \
    --arg host "$HOST" \
    '{severity:$sev, category:$cat, title:$title, detail:$detail,
      path:$loc, fix:$fix, host:$host}' >> "$FINDINGS"
}

crit() { emit critical "$@" }
high() { emit high "$@" }
med()  { emit medium "$@" }
low()  { emit low "$@" }
info() { emit info "$@" }

# Truncate a blob of text for inclusion in a detail field.
clip() { print -r -- "${1//$'\n'/ | }" | cut -c1-500 }

# ================================================================ 1. shell init
# Everything that runs when a shell starts is an execution surface.

SHELL_FILES=(
  "$HOME/.zshenv" "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.zlogin" "$HOME/.zlogout"
  "$HOME/.profile" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.bash_logout"
  "$HOME/.config/zsh/.zshenv" "$HOME/.config/zsh/.zprofile" "$HOME/.config/zsh/.zshrc"
  "$HOME/.config/zsh/.zlogin"
  "$HOME/.config/fish/config.fish"
  "$HOME/.config/nushell/config.nu" "$HOME/.config/nushell/env.nu"
  "$HOME/.kshrc" "$HOME/.tcshrc" "$HOME/.cshrc"
  "/etc/zshenv" "/etc/zprofile" "/etc/zshrc" "/etc/zlogin" "/etc/zlogout"
  "/etc/profile" "/etc/bashrc" "/etc/bash.bashrc" "/etc/csh.cshrc" "/etc/csh.login"
)
# ZDOTDIR can relocate the whole zsh startup set.
if [[ -n "${ZDOTDIR:-}" ]]; then
  SHELL_FILES+=( "$ZDOTDIR/.zshenv" "$ZDOTDIR/.zprofile" "$ZDOTDIR/.zshrc" "$ZDOTDIR/.zlogin" )
fi
# Anything in /etc/profile.d runs for login shells.
SHELL_FILES+=( /etc/profile.d/*(N) )
# Fish conf.d snippets.
SHELL_FILES+=( "$HOME/.config/fish/conf.d"/*.fish(N) )

# High-signal injection patterns. Each is (label, regex).
INJECT_PATTERNS=(
  'curl-pipe-shell|(curl|wget)[^|]*\|[[:space:]]*(sudo[[:space:]]+)?(ba|z|k|da)?sh'
  'download-and-eval|eval[[:space:]]+["'"'"']?\$\((curl|wget)'
  'base64-pipe-shell|base64[[:space:]]+(-d|--decode|-D)[^|]*\|[[:space:]]*(ba|z)?sh'
  'python-inline-exec|python[0-9.]*[[:space:]]+-c[[:space:]]+.*(urlopen|urlretrieve|exec\(|subprocess)'
  'node-inline-exec|node[[:space:]]+(-e|--eval)[[:space:]]+.*(child_process|require\(.https?.)'
  'reverse-shell|(bash|sh)[[:space:]]+-i[[:space:]]*>&[[:space:]]*/dev/tcp|nc[[:space:]]+(-e|--exec)[[:space:]]'
  'dyld-injection|DYLD_(INSERT_LIBRARIES|FRAMEWORK_PATH|LIBRARY_PATH)[[:space:]]*='
  'ld-preload|LD_PRELOAD[[:space:]]*='
  'obfuscated-blob|["'"'"'][A-Za-z0-9+/]{160,}={0,2}["'"'"']'
  'history-tamper|(unset[[:space:]]+HISTFILE|HISTFILE=/dev/null|history[[:space:]]+-c|set[[:space:]]+\\+o[[:space:]]+history)'
  'launchctl-in-init|launchctl[[:space:]]+(load|bootstrap|submit)'
  'keychain-dump|security[[:space:]]+(dump-keychain|find-generic-password[[:space:]]+-g)'
  'pastebin-host|(pastebin\.com|transfer\.sh|0x0\.st|termbin\.com|ngrok\.io|trycloudflare\.com|\.onion)'
  'raw-ip-url|https?://[0-9]{1,3}(\.[0-9]{1,3}){3}'
  'tls-verify-off|curl[^|]*[[:space:]](-k|--insecure)'
  'chmod-setuid|chmod[[:space:]]+([ugo]*\+s|4[0-7]{3})'
  'xattr-quarantine-strip|xattr[[:space:]]+-d[[:space:]]+com\.apple\.quarantine'
  'ssh-key-exfil|(id_rsa|id_ed25519|\.ssh)[^|]*\|[[:space:]]*(curl|nc|base64)'
)

for f in "${SHELL_FILES[@]}"; do
  [[ -e "$f" || -L "$f" ]] || continue

  # Ownership / permission problems on a file that executes at login.
  if [[ -L "$f" ]]; then
    target="$(readlink "$f")"
    case "$target" in
      "$HOME"/*|/nix/*|/etc/static/*|/etc/profiles/*|/run/current-system/*) ;;
      *) med "shell" "Shell init symlink escapes trusted roots" "$f -> $target" "$f" \
              "Confirm the symlink target; dotfile managers should only point into your dotfiles tree." ;;
    esac
  fi
  if [[ -f "$f" ]]; then
    perms="$(s_perms "$f")"
    mode="$(s_mode "$f")"
    owner="$(s_owner "$f")"
    if [[ "$mode" == *[2367] ]]; then
      high "shell" "World-writable shell init file" "$f ($perms) — any local process can inject into every shell you open." "$f" \
           "chmod go-w $f"
    fi
    if [[ "$owner" != "$(id -un)" && "$f" == "$HOME"/* ]]; then
      high "shell" "Shell init not owned by you" "$f owned by $owner ($perms)" "$f" \
           "chown $(id -un) $f after verifying its contents."
    fi
  fi

  [[ -r "$f" ]] || continue
  # Skip enormous files; init files should be small.
  fsize="$(s_size "$f")"
  [[ "$fsize" == <-> ]] || fsize=0
  if (( fsize > 2000000 )); then
    med "shell" "Unusually large shell init file" "$f is ${fsize} bytes; large init files hide payloads." "$f" \
        "Inspect the tail of the file for appended blocks."
    continue
  fi

  for entry in "${INJECT_PATTERNS[@]}"; do
    label="${entry%%|*}"
    rx="${entry#*|}"
    hits="$(grep -nEI -- "$rx" "$f" 2>/dev/null | head -3)"
    [[ -z "$hits" ]] && continue
    sev=high
    case "$label" in
      raw-ip-url|pastebin-host|tls-verify-off) sev=medium ;;
      obfuscated-blob) sev=medium ;;
      history-tamper) sev=medium ;;
    esac
    emit "$sev" "shell" "Suspicious shell init pattern: $label" \
      "$(clip "$hits")" "$f" \
      "Read the matched lines. If you did not add them, remove them and rotate any credentials that shell could reach."
  done

  # Functions/aliases that shadow security-relevant commands.
  shadow="$(grep -nE '(^|[[:space:]])(alias[[:space:]]+)?(sudo|ssh|git|curl|brew|npm|security|launchctl|osascript)\(\)[[:space:]]*\{' "$f" 2>/dev/null | head -3)"
  if [[ -n "$shadow" ]]; then
    high "shell" "Shell function shadows a security-relevant command" "$(clip "$shadow")" "$f" \
         "Inspect the function body; wrappers around sudo/ssh/git are a classic credential-theft pattern."
  fi
  aliased="$(grep -nE "^[[:space:]]*alias[[:space:]]+(sudo|ssh|git|curl|brew|npm|security|launchctl)=" "$f" 2>/dev/null | head -3)"
  if [[ -n "$aliased" ]]; then
    med "shell" "Alias overrides a security-relevant command" "$(clip "$aliased")" "$f" \
        "Confirm the alias points where you expect."
  fi
  # Sourcing from volatile locations.
  src="$(grep -nE '^[[:space:]]*(source|\.)[[:space:]]+["'"'"']?(/tmp|/var/folders|/private/tmp|/dev/shm)' "$f" 2>/dev/null | head -3)"
  if [[ -n "$src" ]]; then
    high "shell" "Shell init sources code from a volatile path" "$(clip "$src")" "$f" \
         "Code in /tmp or /var/folders is world-writable and disposable. Remove the source line."
  fi
done

step "shell init done"

# ================================================================ 2. PATH hygiene
# A writable directory early in PATH lets any local process hijack every command.

seen_path=()
for p in "${(s.:.)PATH}"; do
  [[ -z "$p" ]] && continue
  (( ${seen_path[(Ie)$p]} )) && continue
  seen_path+=( "$p" )
  [[ -d "$p" ]] || continue
  owner="$(s_owner "$p")"; mode="$(s_mode "$p")"
  [[ -z "$owner" ]] && continue
  case "$p" in
    /tmp/*|/var/folders/*|/private/tmp/*)
      high "path" "PATH contains a volatile directory" "$p ($owner $mode)" "$p" \
           "Remove it from PATH; anything running locally can drop a binary there." ;;
    *)
      if [[ "$mode" == *[2367] && "$owner" != "root" ]]; then
        high "path" "PATH directory is group/world-writable" "$p ($owner $mode)" "$p" \
             "chmod go-w $p, or drop it from PATH."
      elif [[ "$owner" != "root" && "$owner" != "$(id -un)" ]]; then
        med "path" "PATH directory owned by another user" "$p ($owner $mode)" "$p" \
            "Only root or you should own a PATH entry."
      fi ;;
  esac
done

step "path hygiene done"

# ================================================================ 3. persistence

PLIST_DIRS=(
  "$HOME/Library/LaunchAgents"
  "/Library/LaunchAgents"
  "/Library/LaunchDaemons"
  "/Library/StartupItems"
  "/System/Library/LaunchDaemons"
)
# Apple's own labels plus the well-known vendors on these machines.
TRUSTED_LABEL_PREFIXES=(
  com.apple. com.1password. com.google. com.microsoft. com.docker. com.github.
  org.gpgtools. org.cups. org.apache. org.net-snmp. org.openssh. com.openssh.
  org.postfix. org.samba. org.amavis. org.pf. com.bdash. org.wireshark.
  actions.runner. com.ifiokjr.
  com.cloudflare. com.trycua. io.tailscale. com.tailscale. org.nixos. com.nixos.
  homebrew.mxcl. com.raycast. com.karabiner. com.lwouis. com.caldis. com.if.Amphetamine.
  com.objective-see. com.pock. com.macpaw. com.spotify. com.valvesoftware. com.steampowered.
  com.jetbrains. com.postmanlabs. com.figma. com.linear. com.superhuman. com.zoom.
  us.zoom. com.slack. com.discord. com.notion. com.obsidian. md.obsidian. com.electron.
  com.nvidia. com.logi. com.logitech. org.hermit. com.mitchellh. dev.orbstack. com.orbstack.
  com.utmapp. com.qemu. io.github. com.user. local. com.anthropic. com.openai. ai.opencode.
  com.brave. org.mozilla. com.vivaldi. company.thebrowser. com.perplexity.
)

for d in "${PLIST_DIRS[@]}"; do
  [[ -d "$d" ]] || continue
  # Apple's own daemons live on the SSV and cannot be modified; counting them is enough.
  case "$d" in
    /System/Library/*)
      n="$(ls "$d"/*.plist(N) 2>/dev/null | wc -l | tr -d ' ')"
      info "persistence" "Apple launch daemons present" "$n plists in $d (SIP-protected, not analysed)" "" ""
      continue ;;
  esac
  for p in "$d"/*.plist(N); do
    label="$(basename "$p" .plist)"
    trusted=0
    for pre in "${TRUSTED_LABEL_PREFIXES[@]}"; do
      [[ "$label" == ${pre}* ]] && { trusted=1; break }
    done

    json="$(plutil -convert json -o - "$p" 2>/dev/null)" || json=""
    prog=""
    if [[ -n "$json" ]]; then
      prog="$(print -r -- "$json" | jq -r '(.Program // (.ProgramArguments[0] // empty))' 2>/dev/null)"
    fi

    # Executable resolved from a user-writable or volatile location is a strong signal.
    suspicious_prog=0
    case "$prog" in
      /tmp/*|/var/folders/*|/private/tmp/*|"$HOME"/Library/Caches/*|"$HOME"/.cache/*)
        suspicious_prog=1 ;;
    esac

    if (( suspicious_prog )); then
      crit "persistence" "Launch agent runs a binary from a volatile path" \
        "$label -> $prog" "$p" \
        "Unload it (launchctl bootout gui/\$(id -u)/$label), delete the plist, and treat the machine as possibly compromised."
      continue
    fi

    # Unsigned or ad-hoc binaries that autostart and are not a known vendor.
    # System locations are SIP/SSV protected, so only check what a local process could replace.
    case "$p" in
      /System/Library/*|/Library/Apple/*) user_writable=0 ;;
      *) user_writable=1 ;;
    esac
    case "$prog" in
      /usr/bin/*|/usr/sbin/*|/bin/*|/sbin/*|/System/*) user_writable=0 ;;
    esac
    if [[ -n "$prog" && -f "$prog" ]] && (( ! trusted && user_writable )); then
      if ! codesign --verify --no-strict "$prog" >/dev/null 2>&1; then
        sig="$(codesign -dv "$prog" 2>&1 | grep -E '^(Authority|Signature)' | head -2 | tr '\n' ' ')"
        high "persistence" "Unsigned launch agent" "$label -> $prog ${sig:+(sig: $sig)}" "$p" \
             "Verify the vendor. Unsigned autostart binaries should be removed."
      fi
    fi

    # Payload patterns inside the plist itself (inline shell, downloads).
    body="$(grep -aEio '(curl|wget|base64[[:space:]]+-d|osascript|python[0-9.]*[[:space:]]+-c|/bin/(ba)?sh[[:space:]]+-c)' "$p" 2>/dev/null | sort -u | tr '\n' ' ')"
    if [[ -n "$body" ]]; then
      high "persistence" "Launch agent embeds a script/download payload" "$label: $body" "$p" \
           "Read the plist. Legitimate agents usually exec a signed binary, not an inline shell pipeline."
    fi

    (( trusted )) || info "persistence" "Third-party launch agent present" "$label -> ${prog:-unknown}" "$p" \
      "Only actionable if you did not install this vendor."
  done
done

# Login items registered with the system.
if (( DEEP )); then
  li="$(osascript -e 'tell application "System Events" to get the name of every login item' 2>/dev/null)"
  [[ -n "$li" ]] && info "persistence" "Login items registered" "$(clip "$li")" "" \
    "Review in System Settings > General > Login Items."
fi

# cron / at
cron="$(crontab -l 2>/dev/null | grep -vE '^[[:space:]]*(#|$)')"
if [[ -n "$cron" ]]; then
  med "persistence" "User crontab is not empty" "$(clip "$cron")" "" \
      "Confirm every entry; cron survives reboots and is easy to forget."
fi
for f in /etc/crontab /usr/lib/cron/tabs/*(N) /var/at/tabs/*(N) /etc/periodic/*/*(N); do
  [[ -f "$f" ]] || continue
  if grep -qE '^[^#]' "$f" 2>/dev/null; then
    med "persistence" "System scheduled job present" "$f" "$f" "Review the entry."
  fi
done

# SSH backdoors.
for f in "$HOME/.ssh/authorized_keys" "$HOME/.ssh/authorized_keys2" /etc/ssh/sshrc "$HOME/.ssh/rc"; do
  [[ -f "$f" ]] || continue
  keys="$(grep -cvE '^[[:space:]]*(#|$)' "$f" 2>/dev/null)"
  if (( keys > 0 )); then
    fingerprints="$(ssh-keygen -lf "$f" 2>/dev/null | awk '{print $2" "$3}' | head -5 | tr '\n' ';')"
    med "ssh" "Authorized SSH key(s) allow inbound login" \
      "$f has $keys key(s): $fingerprints" "$f" \
      "Confirm each fingerprint is yours. Remove any you do not recognise and rotate."
  fi
done

# Git config can rewrite remote URLs or point hooks at an arbitrary directory.
if [[ -f "$HOME/.gitconfig" ]]; then
  gc="$(grep -nE '^[[:space:]]*[^#[:space:]].*(hooksPath|insteadOf|credential.*helper|fsmonitor)' "$HOME/.gitconfig" 2>/dev/null | head -5)"
  if [[ -n "$gc" ]]; then
    med "git" "Git config rewrites URLs or hooks" "$(clip "$gc")" "$HOME/.gitconfig" \
        "insteadOf can silently redirect pushes to an attacker remote; hooksPath can execute arbitrary code on every git command."
  fi
fi

step "persistence done"

# ================================================================ 4. node ecosystem

GLOBAL_ROOTS=()
[[ -d "$HOME/.bun/install/global/node_modules" ]] && GLOBAL_ROOTS+=( "$HOME/.bun/install/global/node_modules" )
if command -v npm >/dev/null 2>&1; then
  r="$(npm root -g 2>/dev/null)"; [[ -d "$r" ]] && GLOBAL_ROOTS+=( "$r" )
fi
if command -v pnpm >/dev/null 2>&1; then
  r="$(pnpm root -g 2>/dev/null)"; [[ -d "$r" ]] && GLOBAL_ROOTS+=( "$r" )
fi
[[ -d /opt/homebrew/lib/node_modules ]] && GLOBAL_ROOTS+=( /opt/homebrew/lib/node_modules )
GLOBAL_ROOTS=( "${(u)GLOBAL_ROOTS[@]}" )

for root in "${GLOBAL_ROOTS[@]}"; do
  for pkg in "$root"/*(N/); do
    name="$(basename "$pkg")"
    [[ "$name" == .* ]] && continue
    pj="$pkg/package.json"
    [[ -f "$pj" ]] || continue
    ver="$(jq -r '.version // "?"' "$pj" 2>/dev/null)"
    scripts="$(jq -r '(.scripts // {}) | to_entries[] | select(.key|test("install|prepare|preinstall|postinstall")) | "\(.key)=\(.value)"' "$pj" 2>/dev/null | tr '\n' ';')"
    if [[ -n "$scripts" ]] && print -r -- "$scripts" | grep -qE '(curl|wget|base64|/dev/tcp|node -e|python -c|eval)'; then
      high "node" "Global package install script downloads/executes code" "$name@$ver: $(clip "$scripts")" "$pj" \
           "Reinstall from a pinned version after confirming the publisher; inspect the tarball first."
    fi
    # Install scripts that reach outside their own directory.
    if [[ -n "$scripts" ]] && print -r -- "$scripts" | grep -qE '(\.\./\.\.|\$HOME|~/\.|/Library/Launch|/etc/)'; then
      med "node" "Global package install script writes outside its package" "$name@$ver: $(clip "$scripts")" "$pj" \
          "Unexpected for a CLI tool. Inspect before the next upgrade."
    fi
  done
done

# npm registry / script config.
for rc in "$HOME/.npmrc" "$HOME/.bunfig.toml" "$HOME/.yarnrc" "$HOME/.yarnrc.yml" "$HOME/.config/pnpm/rc" "$HOME/.pnpmfile.cjs"; do
  [[ -f "$rc" ]] || continue
  reg="$(grep -nE '^(registry|@[^:]+:registry)=' "$rc" 2>/dev/null | grep -v 'registry.npmjs.org' | head -3)"
  if [[ -n "$reg" ]]; then
    high "node" "npm registry overridden" "$(clip "$reg")" "$rc" \
         "A non-npmjs registry can serve tampered packages. Remove unless intentional (corporate mirror)."
  fi
  sh="$(grep -nE '^(script-shell|node-options|NODE_OPTIONS)=' "$rc" 2>/dev/null | head -3)"
  if [[ -n "$sh" ]]; then
    high "node" "npm script interpreter overridden" "$(clip "$sh")" "$rc" \
         "script-shell makes every npm lifecycle script run through an arbitrary binary."
  fi
done

# Malware IOCs from the 2025-2026 npm worm waves.
# The worm drops bun_environment.js / setup_bun.js at the root of each infected
# package, so checking one level inside every node_modules directory is enough.
IOC_FILES=( bun_environment.js setup_bun.js shai-hulud.js cloud.json contents.json )
ioc_hits=""
for base in "$HOME/Developer" "$HOME/Projects" "$HOME/code" "$HOME/src" "$HOME/work" "$HOME/.npm-global"; do
  [[ -d "$base" ]] || continue
  # Standalone payloads that landed outside node_modules.
  found="$(find "$base" -maxdepth 6 -type f \( -name 'bun_environment.js' -o -name 'setup_bun.js' \) \
             -print 2>/dev/null | head -5)"
  [[ -n "$found" ]] && ioc_hits+="$found"$'\n'

  while IFS= read -r d; do
    [[ -z "$d" ]] && continue
    for f in "${IOC_FILES[@]}"; do
      [[ -f "$d/$f" ]] && ioc_hits+="$d/$f"$'\n'
      for hit in "$d"/*/"$f"(N); do
        [[ -f "$hit" ]] && ioc_hits+="$hit"$'\n'
      done
    done
    [[ -f "$d/../package.json" ]] && grep -q 'shai-hulud' "$d/../package.json" 2>/dev/null \
      && ioc_hits+="$d/../package.json"$'\n'
  done < <(find "$base" -maxdepth 5 -type d -name node_modules -print 2>/dev/null | sort | head -100)
done
if [[ -n "$ioc_hits" ]]; then
  crit "node" "Known npm worm indicators on disk" "$(clip "$ioc_hits")" "" \
    "Shai-Hulud-class worm artifacts. Disconnect from the network, revoke npm/GitHub/cloud tokens, then clean the tree."
fi
for f in "$HOME/.dev-env" "$HOME/.config/shai-hulud" ; do
  [[ -e "$f" ]] && crit "node" "Known npm worm artifact present" "$f" "" \
    "Delete it, then rotate every credential the worm exfiltrates (npm, GitHub, AWS, GCP, Azure)."
done

# Environment variables that hijack the node runtime, set from a startup file.
for f in "${SHELL_FILES[@]}"; do
  [[ -r "$f" ]] || continue
  ne="$(grep -nE '^[[:space:]]*(export[[:space:]]+)?(NODE_OPTIONS|NODE_PATH|NODE_TLS_REJECT_UNAUTHORIZED|npm_config_script_shell)=' "$f" 2>/dev/null | head -3)"
  [[ -n "$ne" ]] && high "node" "Shell init overrides the node runtime" "$(clip "$ne")" "$f" \
    "NODE_OPTIONS/NODE_PATH make every node process load attacker-chosen code. Remove the export."
done

step "node ecosystem done"

# ================================================================ 5. MCP / agent config
# MCP servers are arbitrary local processes started by every agent session.

mcp_files=(
  "$HOME/.claude.json"
  "$HOME/Library/Application Support/Claude/claude_desktop_config.json"
  "$HOME/.config/opencode/opencode.json"
  "$HOME/.config/opencode/opencode.jsonc"
  "$HOME/.codex/config.toml"
  "$HOME/.cursor/mcp.json"
  "$HOME/.config/zed/settings.json"
)
mcp_files+=( "$HOME"/*/.mcp.json(N) )

# Emit one row per server: name \t command \t args \t url.
# `command` is a string in some formats and an array in others, and TOML puts
# `args` on the following line, so the whole server has to be read as a unit.
mcp_servers() {
  local f="$1"
  case "$f" in
    *.toml)
      awk '
        /^\[/ {
          if (name != "") { print name "\t" cmd "\t" args "\t" url; name = "" }
          if ($0 ~ /^\[mcp_servers\.[^]]+\]$/) {
            name = $0; sub(/^\[mcp_servers\./, "", name); sub(/\]$/, "", name)
            cmd = ""; args = ""; url = ""
          }
          next
        }
        name != "" && /^[[:space:]]*command[[:space:]]*=/ { v = $0; sub(/^[^=]*=[[:space:]]*/, "", v); gsub(/"/, "", v); cmd = v }
        name != "" && /^[[:space:]]*args[[:space:]]*=/    { v = $0; sub(/^[^=]*=[[:space:]]*/, "", v); gsub(/[][",]/, "", v); args = v }
        name != "" && /^[[:space:]]*url[[:space:]]*=/     { v = $0; sub(/^[^=]*=[[:space:]]*/, "", v); gsub(/"/, "", v); url = v }
        END { if (name != "") print name "\t" cmd "\t" args "\t" url }
      ' "$f" 2>/dev/null
      ;;
    *)
      jq -r '
        def flat(x): if (x | type) == "array" then (x | map(tostring) | join(" "))
                     elif x == null then "" else (x | tostring) end;
        [.. | objects | select((type == "object") and (has("command") or has("url")))
         | select(has("command") or has("url"))
         | {n: (.name // .label // ""), c: flat(.command), a: flat(.args), u: flat(.url)}]
        | unique
        | .[] | "\(.n)\t\(.c)\t\(.a)\t\(.u)"
      ' "$f" 2>/dev/null
      ;;
  esac
}

for f in "${mcp_files[@]}"; do
  [[ -f "$f" ]] || continue
  while IFS=$'\t' read -r sname scmd sargs surl; do
    [[ -z "$scmd" ]] && continue          # remote server, no local process to audit
    spec="$scmd $sargs"

    # A package runner fetches whatever is newest at session start unless the
    # spec pins an exact version.
    if print -r -- "$spec" | grep -qE '(^|[[:space:]/])(npx|pnpx|bunx|uvx|dlx)([[:space:]]|$)'; then
      if ! print -r -- "$spec" | grep -qE '@[0-9]+\.[0-9]+\.[0-9]+'; then
        sev=medium
        print -r -- "$spec" | grep -qE '(-y|--yes|@latest|@next)' && sev=high
        emit "$sev" "mcp" "MCP server runs an unpinned package" \
          "${sname:+$sname: }$(clip "$spec")" "$f" \
          "Pin an exact version, for example pkg@1.2.3. A package runner resolves @latest on every session start, so a compromised publish runs on this machine without you doing anything."
      fi
    fi

    case "$scmd" in
      /tmp/*|/var/folders/*|"$HOME"/Library/Caches/*)
        high "mcp" "MCP server command runs from a volatile path" \
          "${sname:+$sname: }$(clip "$spec")" "$f" \
          "Executes on every agent start. Replace with a pinned, signed binary." ;;
    esac

    if print -r -- "$spec" | grep -qE '(deno[[:space:]]+run[[:space:]]+-A|node[[:space:]]+--allow-all)'; then
      info "mcp" "MCP server runs with unrestricted permissions" \
        "${sname:+$sname: }$(clip "$spec")" "$f" \
        "Fine for a script you control; risky for anything fetched."
    fi
  done < <(mcp_servers "$f")
done

step "mcp config done"

# ================================================================ 6. macOS posture

if command -v csrutil >/dev/null 2>&1; then
  sip="$(csrutil status 2>/dev/null)"
  [[ "$sip" == *disabled* ]] && high "macos" "System Integrity Protection is disabled" "$sip" "" \
    "Re-enable in Recovery (csrutil enable). Without SIP, root-level tampering is trivial."
fi
fv="$(fdesetup status 2>/dev/null)"
case "$fv" in
  *"FileVault is Off"*) high "macos" "FileVault is off" "$fv" "" "Enable FileVault; otherwise a stolen machine yields all your data." ;;
esac
fw="$(/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate 2>/dev/null)"
case "$fw" in
  *disabled*) med "macos" "Application firewall is off" "$fw" "" "Enable in System Settings > Network > Firewall." ;;
esac
gk="$(spctl --status 2>/dev/null)"
[[ "$gk" == *disabled* ]] && med "macos" "Gatekeeper is disabled" "$gk" "" "spctl --master-enable"
xp="$(defaults read /Library/Apple/System/Library/CoreServices/XProtect.bundle/Contents/Info.plist CFBundleShortVersionString 2>/dev/null)"
[[ -n "$xp" ]] && info "macos" "XProtect signature version" "$xp" "" ""

if (( NETWORK )); then
  su="$(bounded 120 softwareupdate -l 2>/dev/null | grep -E '(Label:|Title:)' | head -12)"
  if print -r -- "$su" | grep -qE 'Label:'; then
    med "macos" "macOS updates pending" "$(clip "$su")" "" \
        "Install security responses promptly: softwareupdate -ia --restart"
  fi
fi

# Third-party package managers.
if command -v brew >/dev/null 2>&1; then
  bo="$(bounded 90 brew outdated --quiet 2>/dev/null | head -40)"
  if [[ -n "$bo" ]]; then
    n="$(print -r -- "$bo" | wc -l | tr -d ' ')"
    low "packages" "Homebrew formulae outdated ($n)" "$(clip "$bo")" "" "brew upgrade"
  fi
fi

# ================================================================ 5b. disk space
# A full disk blocks security updates and breaks the scanner itself, so it is
# part of the posture, not a separate concern.

DF_TARGET="/System/Volumes/Data"
[[ -d "$DF_TARGET" ]] || DF_TARGET="/"
pct="$(df -P "$DF_TARGET" 2>/dev/null | awk 'NR==2 {gsub(/%/,"",$5); print $5}')"
avail="$(df -h "$DF_TARGET" 2>/dev/null | awk 'NR==2 {print $4}')"
if [[ "$pct" == <-> ]]; then
  if (( pct >= 97 )); then
    crit "health" "Disk almost full" "$DF_TARGET is ${pct}% used (${avail} free)" "$DF_TARGET" \
      "Free space now. A full disk blocks security updates, breaks builds, and stalls any process that writes. Start with: nix-collect-garbage -d; docker system prune -af; rm -rf ~/Library/Caches/*"
  elif (( pct >= 90 )); then
    high "health" "Disk usage is high" "$DF_TARGET is ${pct}% used (${avail} free)" "$DF_TARGET" \
      "Reclaim space before it blocks updates. nix-collect-garbage -d is usually the biggest win on these machines."
  fi
fi

step "macos posture done"

# ================================================================ 7. network exposure

listen="$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1 {print $1" "$2" "$9}' | sort -u)"
if [[ -n "$listen" ]]; then
  wide="$(print -r -- "$listen" | grep -E '\*:[0-9]+|0\.0\.0\.0:[0-9]+' | grep -vE '^(rapportd|ControlCe|sharingd) ' | head -15)"
  if [[ -n "$wide" ]]; then
    info "network" "Services listening on all interfaces" "$(clip "$wide")" "" \
      "Every one is reachable from your LAN. Bind to 127.0.0.1 unless you need remote access."
  fi
fi

step "network exposure done"

# ================================================================ 8. CVE lookup (OSV)
# Only package names and versions leave the machine, never paths or file contents.
# Known-malicious packages (MAL-*) surface through the same channel as CVEs.

PKGS="$TMP/pkgs.tsv"   # ecosystem \t name \t version \t source
: > "$PKGS"

# Global node packages.
for root in "${GLOBAL_ROOTS[@]}"; do
  for pkg in "$root"/*(N/); do
    [[ -f "$pkg/package.json" ]] || continue
    jq -r --arg src "global:${root/#$HOME/~}" 'select(.name and .version) | "npm\t\(.name)\t\(.version)\t\($src)"' \
      "$pkg/package.json" 2>/dev/null >> "$PKGS"
  done
done

# Lockfiles from projects touched in the last 120 days.
LOCK_BASES=( "$HOME/Developer" "$HOME/Projects" "$HOME/code" "$HOME/src" "$HOME/work" )
lock_count=0
for base in "${LOCK_BASES[@]}"; do
  [[ -d "$base" ]] || continue
  while IFS= read -r lf; do
    [[ -z "$lf" ]] && continue
    (( lock_count >= 200 )) && break
    lock_count=$(( lock_count + 1 ))
    src="${lf/#$HOME/~}"
    case "$lf" in
      */package-lock.json)
        jq -r --arg src "$src" '(.packages // {}) | to_entries[]
               | select(.key | test("node_modules/"))
               | select(.value.version != null)
               | "npm\t\(.key | sub(".*node_modules/"; ""))\t\(.value.version)\t\($src)"' "$lf" 2>/dev/null >> "$PKGS" ;;
      */yarn.lock)
        awk -v src="$src" '/^[^[:space:]#].*:$/ {gsub(/"/,""); spec=$0; sub(/:$/,"",spec);
                 n=split(spec, parts, "@"); name=parts[1];
                 if (n>2) { name=""; for(i=1;i<n;i++) name=name (i>1?"@":"") parts[i] }
                 getline; if ($1=="version") {gsub(/"/,"",$2); print "npm\t" name "\t" $2 "\t" src}}' "$lf" 2>/dev/null >> "$PKGS" ;;
      */Cargo.lock)
        awk -v src="$src" '/^name = /{gsub(/"/,"",$3); n=$3} /^version = /{gsub(/"/,"",$3); if(n!="") {print "crates.io\t" n "\t" $3 "\t" src; n=""}}' "$lf" 2>/dev/null >> "$PKGS" ;;
    esac
  # Sorted by path, not by mtime: the scanned set has to be identical between
  # runs or findings appear and disappear and the hourly diff becomes noise.
  done < <(find "$base" -maxdepth 5 -type f \( -name package-lock.json -o -name yarn.lock -o -name Cargo.lock \) \
             -mtime -120 -not -path '*/node_modules/*' -print 2>/dev/null \
           | LC_ALL=C sort | head -200)
done

if command -v pip3 >/dev/null 2>&1; then
  pip3 freeze 2>/dev/null | awk -F'==' 'NF==2 {print "PyPI\t"$1"\t"$2"\tpython3 -m pip"}' >> "$PKGS"
fi

if [[ -s "$PKGS" ]]; then
  sort -u "$PKGS" -o "$PKGS"
  total="$(wc -l < "$PKGS" | tr -d ' ')"
  info "packages" "Packages inventoried for CVE lookup" \
    "$total package versions across global installs, lockfiles and pip" "" ""

  if (( NETWORK )); then
    CACHE="$SECSCAN_DIR/cache"
    mkdir -p "$CACHE/vulns" 2>/dev/null
    META="$CACHE/meta.v2.tsv"
    [[ -f "$META" ]] || : > "$META"

    MAP="$TMP/vuln_map.tsv"
    : > "$MAP"

    # 1. Ask OSV about each package. Results line up with the queries by index,
    #    so each batch is zipped in its own subshell; batches run concurrently.
    split -l 900 "$PKGS" "$TMP/batch."
    n=0
    for b in "$TMP"/batch.*; do
      [[ -s "$b" ]] || continue
      n=$(( n + 1 ))
      (
        jq -Rn '[inputs | split("\t") | {eco: .[0], name: .[1], ver: .[2]}]' < "$b" > "$TMP/q.$n.json"
        jq -c '{queries: map({package: {name: .name, ecosystem: .eco}, version: .ver})}' \
          "$TMP/q.$n.json" > "$TMP/payload.$n.json"
        curl -sS --max-time 90 -X POST -H 'Content-Type: application/json' \
          --data-binary "@$TMP/payload.$n.json" https://api.osv.dev/v1/querybatch > "$TMP/r.$n.json" 2>/dev/null
        [[ -s "$TMP/r.$n.json" ]] || exit 0
        jq -rn --slurpfile q "$TMP/q.$n.json" --slurpfile r "$TMP/r.$n.json" '
          [range(0; ($q[0] | length)) as $i
           | {name: $q[0][$i].name, ver: $q[0][$i].ver, eco: $q[0][$i].eco,
              ids: [($r[0].results[$i].vulns // [])[].id]}]
          | .[] | select(.ids | length > 0)
          | [.eco, .name, .ver, (.ids | join(","))] | @tsv
        ' > "$TMP/map.$n.tsv" 2>/dev/null
      ) &
    done
    wait
    cat "$TMP"/map.*.tsv(N) >> "$MAP" 2>/dev/null

    if [[ -s "$MAP" ]]; then
      awk -F'\t' '!seen[$1 FS $2 FS $3]++' "$MAP" > "$TMP/map.dedup" 2>/dev/null && mv "$TMP/map.dedup" "$MAP"
      # 2. Fetch advisory details once, then reuse from cache on later runs.
      cut -f4 "$MAP" | tr ',' '\n' | sort -u > "$TMP/ids.txt"
      cut -f1 "$META" 2>/dev/null | sort -u > "$TMP/have.txt"
      comm -23 "$TMP/ids.txt" "$TMP/have.txt" > "$TMP/missing.txt"
      if [[ -s "$TMP/missing.txt" ]]; then
        head -120 "$TMP/missing.txt" | xargs -P 8 -I{} \
          curl -sS --max-time 25 "https://api.osv.dev/v1/vulns/{}" -o "$CACHE/vulns/{}" 2>/dev/null
        for f in "$CACHE"/vulns/*(N); do
          id="${f##*/}"
          [[ -s "$f" ]] || continue
          jq -r --arg id "$id" '
            def rank($v): ({CRITICAL:4, HIGH:3, MODERATE:2, MEDIUM:2, LOW:1}[($v|ascii_upcase)]) // 0;
            def cvss($vec):
              ($vec | split("/")) as $p
              | (reduce ($p[1:][]) as $kv ({}; ($kv | split(":")) as $x | .[$x[0]] = $x[1])) as $m
              | if ($m.AV == null) then null else
                ({N:0.85,A:0.62,L:0.55,P:0.2}[$m.AV] // 0) as $av
                | ({L:0.77,H:0.44}[$m.AC] // 0) as $ac
                | ({N:0.85,R:0.62}[$m.UI] // 0) as $ui
                | ($m.S == "C") as $chg
                | (if $chg then ({N:0.85,L:0.68,H:0.50}[$m.PR] // 0)
                   else ({N:0.85,L:0.62,H:0.27}[$m.PR] // 0) end) as $pr
                | ({H:0.56,L:0.22,N:0}[$m.C] // 0) as $c
                | ({H:0.56,L:0.22,N:0}[$m.I] // 0) as $i
                | ({H:0.56,L:0.22,N:0}[$m.A] // 0) as $a
                | (1 - (1-$c)*(1-$i)*(1-$a)) as $iss
                | (if $chg then 7.52*($iss-0.029) - 3.25*pow($iss-0.02;15) else 6.42*$iss end) as $impact
                | if $impact <= 0 then 0 else
                    (8.22*$av*$ac*$pr*$ui) as $expl
                    | ((if $chg then 1.08*($impact+$expl) else $impact+$expl end) * 10 | ceil) / 10
                  end
              end;
            . as $v
            | ([($v.severity // [])[] | select(.type | test("CVSS_V3|CVSS_V4")) | .score][0] // "") as $vec
            | (if ($vec | startswith("CVSS")) then cvss($vec) else null end) as $score
            | ([($v.database_specific.severity // "") | rank(.)] | max // 0) as $dr
            | (if $dr >= 4 then "critical"
               elif $dr == 3 then "high"
               elif $score != null and $score >= 9 then "critical"
               elif $score != null and $score >= 7 then "high"
               elif $dr == 2 or ($score != null and $score >= 4) then "medium"
               elif $dr == 1 or $score != null then "low"
               else "medium" end) as $sev
            | ([$v.affected[]?.ranges[]?.events[]?.fixed] | map(select(. != null)) | unique | .[0] // "") as $fixed
            | [$id, $sev, $fixed,
               (($v.summary // $v.aliases[0] // "") | gsub("[\t\n]"; " ") | .[0:220])] | @tsv
          ' "$f" >> "$META" 2>/dev/null
        done
        awk -F'\t' '!seen[$1]++' "$META" > "$TMP/meta.dedup" 2>/dev/null && mv "$TMP/meta.dedup" "$META"
      fi

      # 3. Collapse to one finding per package@version, worst severity wins.
      #    A package with twelve advisories should be one line, not twelve.
      awk -F'\t' -v OFS='\t' '
        function rank(s) { return s=="critical"?4 : s=="high"?3 : s=="medium"?2 : s=="low"?1 : 0 }
        function vcmp(a, b,   A, B, n, i) {
          if (a == b) return 0
          if (a == "") return -1
          if (b == "") return 1
          n = split(a, A, "."); split(b, B, ".")
          for (i = 1; i <= n; i++) {
            if ((A[i]+0) != (B[i]+0)) return (A[i]+0) < (B[i]+0) ? -1 : 1
          }
          return 0
        }
        NR == FNR { sev[$1]=$2; fixed[$1]=$3; sum[$1]=$4; next }
        {
          g = $1 SUBSEP $2 SUBSEP $3
          if (!(g in seen)) { seen[g]=1; order[++n]=g; eco[g]=$1; name[g]=$2; ver[g]=$3 }
          k = split($4, ids, ",")
          for (i = 1; i <= k; i++) {
            id = ids[i]
            if (!(id in sev)) continue
            if ((g SUBSEP id) in added) continue
            added[g SUBSEP id] = 1
            nids[g]++
            if (nids[g] <= 6) idlist[g] = idlist[g] (idlist[g] == "" ? "" : ", ") id
            if (rank(sev[id]) > rank(best[g])) { best[g] = sev[id]; bestid[g] = id; bestsum[g] = sum[id] }
            # OSV lists a fixed version per affected range. Only a version above the
            # one in use is an upgrade; pick the smallest such version.
            if (fixed[id] != "" && vcmp(fixed[id], ver[g]) > 0) {
              if (bestfix[g] == "" || vcmp(fixed[id], bestfix[g]) < 0) bestfix[g] = fixed[id]
            }
            if (id ~ /^MAL-/) hasmal[g] = 1
          }
        }
        END {
          for (i = 1; i <= n; i++) {
            g = order[i]
            if (idlist[g] == "") continue
            if (nids[g] > 6) idlist[g] = idlist[g] ", +" (nids[g] - 6) " more"
            print eco[g], name[g], ver[g], (best[g] == "" ? "medium" : best[g]), (bestfix[g] == "" ? "-" : bestfix[g]), idlist[g], bestsum[g], (hasmal[g] ? 1 : 0)
          }
        }
      ' "$META" "$MAP" > "$TMP/cve_rows.tsv"

      while IFS=$'\t' read -r eco name ver sev fixed idlist summary hasmal; do
        [[ -z "$name" ]] && continue
        sources="$(awk -F'\t' -v e="$eco" -v n="$name" -v v="$ver" \
                     '$1==e && $2==n && $3==v {print $4}' "$PKGS" 2>/dev/null \
                     | sort -u | head -4 | tr '\n' ' ')"
        [[ "$fixed" == "-" ]] && fixed=""
        if [[ "$hasmal" == "1" ]]; then
          crit "cve" "Malicious package installed: $name@$ver" \
            "$idlist${summary:+ — $summary}${sources:+  [in $sources]}" "" \
            "Delete node_modules, remove the dependency, and rotate every token reachable from those projects."
        else
          if [[ -n "$fixed" ]]; then
            remedy="Upgrade $name to $fixed or later."
          else
            remedy="Upgrade $name past the vulnerable range; see $idlist."
          fi
          emit "$sev" "cve" "Vulnerable dependency: $name@$ver" \
            "$idlist${summary:+ — $summary}${sources:+  [in $sources]}" "" "$remedy"
        fi
      done < "$TMP/cve_rows.tsv"
    fi
  fi
fi


step "cve lookup done"

# ================================================================ 9. filesystem hygiene

for f in "$HOME/.aws/credentials" "$HOME/.netrc" "$HOME/.npmrc" "$HOME/.config/gh/hosts.yml" "$HOME/.ssh/id_rsa" "$HOME/.ssh/id_ed25519"; do
  [[ -f "$f" ]] || continue
  mode="$(s_mode "$f")"
  case "$mode" in
    6[0-9][0-9]|40[0-9]) ;;
    *) med "secrets" "Secret file is readable by other users" "$f mode $mode" "$f" "chmod 600 $f" ;;
  esac
done

# Dotfile tree: unexpected writes in the last 24h.
if [[ -d "$HOME/Library/Application Support/dotfiles" ]]; then
  recent="$(find "$HOME/Library/Application Support/dotfiles" -type f -mtime -1 \
             -not -path '*/.git/*' -print 2>/dev/null | head -10)"
  [[ -n "$recent" ]] && info "dotfiles" "Dotfiles changed in the last 24h" "$(clip "$recent")" "" \
    "Expected if you edited them. Otherwise inspect the diff."
fi

step "filesystem done"

# ================================================================ assemble

COUNT="$(jq -s 'length' "$FINDINGS" 2>/dev/null || print 0)"
if [[ "$COUNT" == "0" ]]; then
  jq -cn --arg host "$HOST" --arg ts "$TS" --arg v "$VERSION" \
    '{host:$host, scannedAt:$ts, version:$v, findings:[], summary:{critical:0,high:0,medium:0,low:0,info:0,total:0}}'
else
  # Attach a stable key for hourly diffing.
  jq -s --arg host "$HOST" --arg ts "$TS" --arg v "$VERSION" '
    def rank($s): ({critical:0, high:1, medium:2, low:3, info:4}[$s]) // 9;
    map(. + {key: (.category + "|" + .title + "|" + (.path // ""))})
    | sort_by(rank(.severity))
    | {host:$host, scannedAt:$ts, version:$v, findings:.,
       summary: (group_by(.severity) | map({(.[0].severity): length}) | add
                 | . + {total: (.["critical"]//0) + (.["high"]//0) + (.["medium"]//0) + (.["low"]//0) + (.["info"]//0)})}
  ' "$FINDINGS"
fi > "$TMP/report.json"

# Diff against the previous run so hourly noise stays low.
PREV="$SECSCAN_DIR/latest.json"
if [[ -f "$PREV" ]]; then
  jq -s '
    (.[0].findings // []) as $prev
    | (.[1] | .findings |= map(. + {isNew: ([.key] - ($prev | map(.key)) | length > 0)}))
  ' "$PREV" "$TMP/report.json" > "$TMP/report.new.json" 2>/dev/null \
    && mv "$TMP/report.new.json" "$TMP/report.json"
fi

DEST="${OUT_DIR:-$SECSCAN_DIR}"
mkdir -p "$DEST/reports" "$SECSCAN_DIR/state" 2>/dev/null
cp "$TMP/report.json" "$DEST/reports/${HOST// /_}-$STAMP.json" 2>/dev/null
cp "$TMP/report.json" "$SECSCAN_DIR/latest.json" 2>/dev/null

# Keep a week of hourly reports, then drop the oldest. An hourly job that never
# prunes becomes the disk problem it is supposed to detect.
reports=( "$DEST"/reports/*.json(Nom) )
(( ${#reports} > 200 )) && rm -f "${reports[1,${#reports}-200]}"
reports_md=( "$DEST"/reports/*.md(Nom) )
(( ${#reports_md} > 200 )) && rm -f "${reports_md[1,${#reports_md}-200]}"

# Markdown summary for humans and for the notifier.
jq -r '
  "### \(.host) — \(.scannedAt)",
  "",
  (if .summary.total == 0 then "No findings." else
    "| severity | count |\n|---|---|" ,
    (.summary | to_entries | map(select(.key != "total" and .value > 0)) | sort_by(.key) | .[] | "| \(.key) | \(.value) |")
  end),
  "",
  (.findings[] | select(.severity != "info") |
    "- **[\(.severity|ascii_upcase)]** \(.title)\n  \(.detail)\n  \(if .path != "" then "`\(.path)`" else "" end)\(if .fix != "" then "  → \(.fix)" else "" end)")
' "$TMP/report.json" > "$DEST/reports/${HOST// /_}-$STAMP.md" 2>/dev/null
cp "$DEST/reports/${HOST// /_}-$STAMP.md" "$SECSCAN_DIR/latest.md" 2>/dev/null

cat "$TMP/report.json"

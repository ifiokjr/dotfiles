#!/bin/zsh
# fleet-scan.sh — scan this Mac, the Minis and agy01, emit one JSON document.
#
# Machines are scanned in parallel over SSH (Tailscale). Each one runs the same
# read-only scanner locally and returns a compact envelope, so no agent or
# delegate is involved in the hourly path. macOS hosts run remote-scan.sh; the
# Linux host runs remote-scan-linux.sh, which emits the identical envelope.
#
# usage: fleet-scan.sh [--no-notify] [--no-network]

emulate -L zsh
setopt no_nomatch null_glob

DIR="${SECSCAN_DIR:-$HOME/.local/share/secscan}"
NOTIFY=1
SCAN_ARGS=()
MINIS=(mini01 mini02 mini03)
LINUX_HOSTS=(agy01)

for arg in "$@"; do
  case "$arg" in
    --no-notify) NOTIFY=0 ;;
    --no-network) SCAN_ARGS+=(--no-network) ;;
    *) print -ru2 -- "fleet-scan: unknown arg: $arg"; exit 2 ;;
  esac
done

TMP="$(mktemp -d "${TMPDIR:-/tmp}/fleet.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# ---------------------------------------------------------------- run

# This machine. Capped like the remotes: a local scan that walks a cold cache or
# hangs on a network check otherwise holds the whole hourly run open for hours.
(
  if command -v timeout >/dev/null 2>&1; then
    SECSCAN_ARGS="${(j: :)SCAN_ARGS}" timeout 420 "$DIR/remote-scan.sh" > "$TMP/local.json" 2> "$TMP/local.err"
  else
    SECSCAN_ARGS="${(j: :)SCAN_ARGS}" "$DIR/remote-scan.sh" > "$TMP/local.json" 2> "$TMP/local.err"
  fi
) &

# The Minis. `zsh -lc` because their login shell is nushell and the nix profile
# PATH (jq, curl) only exists for a login zsh.
scan_mac() {
  local h="$1"
  if command -v timeout >/dev/null 2>&1; then
    timeout 240 ssh -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 \
      "$h" zsh -lc "/Users/$h/.local/share/secscan/remote-scan.sh" \
      > "$TMP/$h.json" 2> "$TMP/$h.err"
  else
    ssh -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 \
      "$h" zsh -lc "/Users/$h/.local/share/secscan/remote-scan.sh" \
      > "$TMP/$h.json" 2> "$TMP/$h.err"
  fi
  print -r -- "$?" > "$TMP/$h.rc"
}

# agy01 runs Linux: bash login shell, scanner under $HOME.
scan_linux() {
  local h="$1"
  if command -v timeout >/dev/null 2>&1; then
    timeout 240 ssh -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 \
      "$h" 'bash -lc '"'"'$HOME/.local/share/secscan/remote-scan-linux.sh'"'"'' \
      > "$TMP/$h.json" 2> "$TMP/$h.err"
  else
    ssh -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 \
      "$h" 'bash -lc '"'"'$HOME/.local/share/secscan/remote-scan-linux.sh'"'"'' \
      > "$TMP/$h.json" 2> "$TMP/$h.err"
  fi
  print -r -- "$?" > "$TMP/$h.rc"
}

for h in "${MINIS[@]}"; do ( scan_mac "$h" ) & done
for h in "${LINUX_HOSTS[@]}"; do ( scan_linux "$h" ) & done

wait

# A laptop under load starves its own outbound SSH, so a whole fleet can come
# back rc=255 in the same second and answer fine minutes later. One sequential
# retry per failed host keeps those transient rows out of the report.
for h in "${MINIS[@]}" "${LINUX_HOSTS[@]}"; do
  [[ -s "$TMP/$h.json" ]] && jq -e . "$TMP/$h.json" >/dev/null 2>&1 && continue
  print -ru2 -- "fleet-scan: retrying $h after a failed first attempt"
  if (( ${LINUX_HOSTS[(Ie)$h]} )); then scan_linux "$h"; else scan_mac "$h"; fi
done

# ---------------------------------------------------------------- collect

# Turn every failure mode into a row instead of a missing file.
collect() {
  local name="$1" file="$TMP/$1.json" rcfile="$TMP/$1.rc"
  if [[ -s "$file" ]] && jq -e . "$file" >/dev/null 2>&1; then
    cat "$file"
    return
  fi
  local rc="unknown" err=""
  [[ -f "$rcfile" ]] && rc="$(<"$rcfile")"
  [[ -s "$TMP/$1.err" ]] && err="$(head -c 300 "$TMP/$1.err" | tr '\n' ' ')"
  jq -cn --arg host "$name" --arg rc "$rc" --arg err "$err" \
    '{host: $host, ok: false, error: "unreachable (rc=\($rc))", stderr: $err}'
}

{
  collect local
  for h in "${MINIS[@]}"; do collect "$h"; done
  for h in "${LINUX_HOSTS[@]}"; do collect "$h"; done
} | jq -s --arg ts "$TS" '
  def sum($k): (map(.summary[$k] // 0) | add // 0);
  {
    scannedAt: $ts,
    machines: .,
    totals: {
      critical: sum("critical"), high: sum("high"),
      medium: sum("medium"), low: sum("low"), info: sum("info")
    },
    newCritical: [ .[] | select(.ok) | .host as $h | (.newCritical // [])[] | {machine: $h} + . ],
    newHigh:     [ .[] | select(.ok) | .host as $h | (.newHigh // [])[]     | {machine: $h} + . ],
    newMedium:   [ .[] | select(.ok) | .host as $h | (.newMedium // [])[]   | {machine: $h} + . ],
    unreachable: [ .[] | select(.ok != true) | {machine: .host, error} ]
  }
' > "$TMP/fleet.json"

# ---------------------------------------------------------------- notify

notified="[]"
if (( NOTIFY )); then
  out=()
  while IFS=$'\t' read -r name c hh title; do
    [[ -z "$name" ]] && continue
    out+=( "$("$DIR/notify.sh" "$name" "$c" "$hh" "$title")" )
  done < <(jq -r '
    .machines[] | select(.ok)
    | (.newCritical // [] | length) as $c
    | (.newHigh // [] | length) as $h
    | select($c > 0 or $h > 0)
    | [.host, $c, $h, ((.newCritical // [])[0].title // (.newHigh // [])[0].title // "")] | @tsv
  ' "$TMP/fleet.json" 2>/dev/null)
  (( ${#out} )) && notified="$(printf '%s\n' "${out[@]}" | jq -R . | jq -s .)"
fi

jq --argjson notified "$notified" '. + {notified: $notified}' "$TMP/fleet.json"

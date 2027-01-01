#!/bin/zsh
# remote-scan.sh — one read-only scan of this machine, compact JSON on stdout.
#
# Runs on every machine in the fleet. Deliberately does not notify: the fleet
# driver on the laptop decides what is worth interrupting someone for.

emulate -L zsh
setopt no_nomatch null_glob

DIR="${SECSCAN_DIR:-$HOME/.local/share/secscan}"
HOST="$(scutil --get ComputerName 2>/dev/null || hostname -s)"

"$DIR/secscan.sh" ${=SECSCAN_ARGS} >/dev/null 2>"$DIR/last-run.err"
rc=$?

if [[ $rc -ne 0 || ! -s "$DIR/latest.json" ]]; then
  jq -cn --arg host "$HOST" --argjson rc "$rc" \
    --arg err "$(head -c 400 "$DIR/last-run.err" 2>/dev/null)" \
    '{host: $host, ok: false, error: "scan failed rc=\($rc)", stderr: $err}'
  exit 1
fi

jq -c '{
  host, scannedAt, ok: true, summary,
  newCritical: [.findings[] | select(.isNew == true and .severity == "critical") | {title, detail, fix}],
  newHigh:     [.findings[] | select(.isNew == true and .severity == "high")     | {title, fix}],
  newMedium:   [.findings[] | select(.isNew == true and .severity == "medium")   | {title}],
  worst: [.findings[] | select(.severity == "critical" or .severity == "high")
          | {severity, title, fix}] | .[0:5]
}' "$DIR/latest.json"

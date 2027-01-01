#!/bin/zsh
# notify.sh — raise a macOS notification for security findings.
#
# usage: notify.sh <machine> <critical-count> <high-count> [top finding]
#
# Critical findings raise a modal alert with a button that opens the report;
# high findings only make a sound. Everything else stays in the report.
# An hourly job that interrupts for medium findings gets muted within a day.

emulate -L zsh

machine="${1:-unknown}"
crit="${2:-0}"
high="${3:-0}"
top="${4:-}"
report="${5:-$HOME/.local/share/secscan/latest.md}"

(( crit > 0 || high > 0 )) || exit 0

if (( crit > 0 )); then
  body="$crit critical, $high high on $machine"
  [[ -n "$top" ]] && body="$body — $top"
  osascript <<APPLESCRIPT >/dev/null 2>&1 &
on run
  tell application "System Events"
    set d to display alert "Security scan: critical findings" message "$body" buttons {"Open report", "Dismiss"} default button "Dismiss" giving up after 900
    if button returned of d is "Open report" then
      do shell script "open " & quoted form of "$report"
    end if
  end tell
end run
APPLESCRIPT
  osascript -e "display notification \"${body//\"/\\\"}\" with title \"Security scan\" subtitle \"$machine\" sound name \"Basso\"" >/dev/null 2>&1
else
  body="$high new high-severity on $machine"
  [[ -n "$top" ]] && body="$body — $top"
  osascript -e "display notification \"${body//\"/\\\"}\" with title \"Security scan\" subtitle \"$machine\" sound name \"Ping\"" >/dev/null 2>&1
fi

print -r -- "$machine: $crit critical, $high high"

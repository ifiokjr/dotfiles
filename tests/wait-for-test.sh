#!/usr/bin/env bash
# Tests for Configs/scripts/.local/bin/wait-for: success paths, timeout,
# watched-PID early exit, and watched-file tail output.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WAIT_FOR="$ROOT_DIR/Configs/scripts/.local/bin/wait-for"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/dotfiles-wait-for-test.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

fail() {
	echo "FAIL: $1" >&2
	exit 1
}

pass() {
	echo "PASS: $1"
}

expect_rc() {
	local want="$1" label="$2"
	shift 2
	local rc=0
	set +e
	"$@" >"$tmp/out" 2>"$tmp/err"
	rc=$?
	set -e
	if [ "$rc" -ne "$want" ]; then
		echo "FAIL: $label: expected exit $want, got $rc" >&2
		echo "--- stdout ---" >&2
		cat "$tmp/out" >&2 || true
		echo "--- stderr ---" >&2
		cat "$tmp/err" >&2 || true
		exit 1
	fi
}

# command success
expect_rc 0 "command success" "$WAIT_FOR" --command 'true' --timeout 5
pass "command condition succeeds immediately"

# file already matching, with tail output
printf 'line one\nREADY\nline three\n' >"$tmp/build.log"
expect_rc 0 "file match" "$WAIT_FOR" --file "$tmp/build.log" --match 'READY' --timeout 5
grep -q '^READY$' "$tmp/out" || fail "watched file tail missing READY"
grep -q '^line three$' "$tmp/out" || fail "watched file tail missing last line"
pass "file condition succeeds and prints the watched file tail"

# file match that appears while polling
: >"$tmp/poll.log"
(
	sleep 0.3
	printf 'DONE\n' >>"$tmp/poll.log"
) &
writer=$!
expect_rc 0 "file polling" "$WAIT_FOR" --file "$tmp/poll.log" --match 'DONE' --timeout 5 --interval 1
wait "$writer"
grep -q '^DONE$' "$tmp/out" || fail "polled file match did not print DONE"
pass "file condition polls until the match appears"

# PID condition waits for exit
sleep 0.3 &
target=$!
expect_rc 0 "pid exit" "$WAIT_FOR" --pid "$target" --timeout 5
wait "$target" 2>/dev/null || true
pass "PID condition succeeds when the process exits"

# hard timeout with distinct exit code, printing tail
printf 'alpha\nbeta\n' >"$tmp/stuck.log"
start=$SECONDS
expect_rc 124 "timeout" "$WAIT_FOR" --file "$tmp/stuck.log" --match 'NEVER' --timeout 1
elapsed=$((SECONDS - start))
[ "$elapsed" -le 3 ] || fail "timeout took ${elapsed}s for a 1s timeout"
grep -q '^beta$' "$tmp/out" || fail "timed-out file watch did not print the tail"
grep -q 'timed out' "$tmp/err" || fail "timed-out watch did not report timeout"
pass "timeout exits 124 and prints the watched file tail"

# a hanging predicate command is bounded by the hard timeout too
start=$SECONDS
expect_rc 124 "command timeout" "$WAIT_FOR" --command 'sleep 30' --timeout 1
elapsed=$((SECONDS - start))
[ "$elapsed" -le 3 ] || fail "hanging command took ${elapsed}s for a 1s timeout"
pass "hanging command predicate is bounded by the timeout"

# watched PID dying stops early instead of waiting for the timeout
: >"$tmp/watchdog.log"
sleep 0.3 &
target=$!
start=$SECONDS
expect_rc 125 "dead watched PID" "$WAIT_FOR" --pid "$target" --file "$tmp/watchdog.log" --match 'NEVER' --timeout 30
elapsed=$((SECONDS - start))
wait "$target" 2>/dev/null || true
[ "$elapsed" -lt 10 ] || fail "dead PID did not stop early (${elapsed}s)"
grep -q 'exited before condition' "$tmp/err" || fail "dead PID did not explain the early exit"
pass "watched PID death exits 125 early"

# a process that writes the match and exits is still a success
: >"$tmp/race.log"
(
	sleep 0.3
	printf 'READY\n' >"$tmp/race.log"
) &
target=$!
expect_rc 0 "match before watched PID exit" "$WAIT_FOR" --pid "$target" --file "$tmp/race.log" --match 'READY' --timeout 5
wait "$target" 2>/dev/null || true
grep -q '^READY$' "$tmp/out" || fail "match before PID exit did not print tail"
pass "watched PID exit after the final match is a success"

echo "All wait-for tests passed."

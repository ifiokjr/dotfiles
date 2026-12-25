#!/usr/bin/env bash
# Tests for the Claude Code PreToolUse shell guard and its settings.json wiring.
# Input/output contract per https://code.claude.com/docs/en/hooks:
# PreToolUse JSON on stdin; exit 0 silent allows, exit 2 with stderr blocks.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOOK="$ROOT_DIR/Configs/agents/.claude/hooks/check-slow-shell.sh"
SETTINGS="$ROOT_DIR/Configs/agents/.claude/settings.json"

if ! command -v jq >/dev/null 2>&1; then
	echo "FAIL: jq is required to run the hook tests" >&2
	exit 1
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/dotfiles-claude-hook-test.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

fail() {
	echo "FAIL: $1" >&2
	exit 1
}

pass() {
	echo "PASS: $1"
}

payload_for() {
	jq -nc --arg c "$1" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$c}}'
}

run_hook() {
	local payload="$1" rc=0
	set +e
	printf '%s' "$payload" | "$HOOK" >"$tmp/stdout" 2>"$tmp/stderr"
	rc=$?
	set -e
	hook_rc=$rc
	hook_stdout="$(cat "$tmp/stdout")"
	hook_stderr="$(cat "$tmp/stderr")"
}

expect_block() {
	local cmd="$1"
	run_hook "$(payload_for "$cmd")"
	if [ "$hook_rc" -ne 2 ]; then
		fail "expected block (exit 2), got $hook_rc for: $cmd"
	fi
	[ -z "$hook_stdout" ] || fail "block wrote to stdout for: $cmd"
	[ -n "$hook_stderr" ] || fail "block had no reason for: $cmd"
	local line_count
	line_count="$(printf '%s\n' "$hook_stderr" | wc -l | tr -d ' ')"
	[ "$line_count" -eq 1 ] || fail "block reason was not one line for: $cmd"
	case "$hook_stderr" in
	"Blocked by shell guard: "*) ;;
	*) fail "unexpected block reason for: $cmd: $hook_stderr" ;;
	esac
}

expect_allow() {
	local cmd="$1"
	run_hook "$(payload_for "$cmd")"
	if [ "$hook_rc" -ne 0 ]; then
		fail "expected allow (exit 0), got $hook_rc for: $cmd ($hook_stderr)"
	fi
	[ -z "$hook_stdout" ] || fail "allow wrote to stdout for: $cmd"
	[ -z "$hook_stderr" ] || fail "allow wrote to stderr for: $cmd"
}

block_cases=(
	'sleep 30'
	'sleep 600; tail build.log'
	'sleep 1m'
	'sleep 30 && echo done'
	'find / -name foo'
	"find \"\$HOME\" -name foo"
	'find ~ -name foo'
	'grep -r foo /'
	"grep -rn foo \"\$HOME\""
	'grep -R foo ~'
	'rg foo /'
	'rg foo ~'
	"rg foo \$HOME"
	'du -sh /'
	'du -sh ~'
	'devenv shell -- bash -i'
)
for cmd in "${block_cases[@]}"; do
	expect_block "$cmd"
done
pass "blocks fixed sleep >=30s, scans rooted at / or \$HOME, and interactive devenv shell"

allow_cases=(
	'until true; do sleep 2; done'
	'while true; do sleep 2; done'
	'sleep 5 && curl https://example.com'
	'sleep 29'
	'grep -r foo src/'
	"grep -r foo \$HOME/project"
	'grep -r / src/'
	'rg foo src/'
	'rg foo ~/src'
	'rg / src/'
	'find . -name x'
	'find /tmp -name x'
	'du -sh /var/log'
	'du -sh ~/projects'
	'devenv shell -- bash -c "sleep 1"'
	'bash -i'
	'echo "find / -name x"'
	'echo "devenv shell -- bash -i"'
	'sleep 600 # allow-slow-shell'
	'find / -name x # allow-slow-shell'
	'devenv shell -- bash -i # allow-slow-shell'
)
for cmd in "${allow_cases[@]}"; do
	expect_allow "$cmd"
done
pass "allows loops, short sleeps, narrowed paths, quoted text, and explicit escape marker"

heredoc_command=$'cat <<\'EOF\' > notes.txt\nsleep 600; tail build.log\nfind / -name x\ngrep -r foo /\ndevenv shell -- bash -i\nEOF'
expect_allow "$heredoc_command"
pass "ignores heredoc body text"

# Hook failures must fail open: malformed input, non-string command, missing jq.
run_hook ''
[ "$hook_rc" -eq 0 ] || fail "empty stdin should fail open, got $hook_rc"
run_hook 'not json'
[ "$hook_rc" -eq 0 ] || fail "invalid JSON should fail open, got $hook_rc"
run_hook '{"tool_name":"Bash","tool_input":{"command":123}}'
[ "$hook_rc" -eq 0 ] || fail "non-string command should fail open, got $hook_rc"

no_jq_bin="$tmp/no-jq-bin"
mkdir -p "$no_jq_bin"
ln -s "$(command -v bash)" "$no_jq_bin/bash"
ln -s "$(command -v cat)" "$no_jq_bin/cat"
rc=0
set +e
payload="$(payload_for 'sleep 600')"
printf '%s' "$payload" | PATH="$no_jq_bin" "$HOOK" >"$tmp/no-jq-out" 2>"$tmp/no-jq-err"
rc=$?
set -e
[ "$rc" -eq 0 ] || fail "missing jq should fail open, got $rc"
[ ! -s "$tmp/no-jq-out" ] && [ ! -s "$tmp/no-jq-err" ] || fail "missing jq produced output"
pass "fails open on malformed input and hook errors"

# settings.json wiring and fail-open configuration.
[ -f "$SETTINGS" ] || fail "missing $SETTINGS"
matcher="$(jq -r '.hooks.PreToolUse[0].matcher' "$SETTINGS")"
[ "$matcher" = "Bash" ] || fail "PreToolUse matcher is not Bash: $matcher"
hook_type="$(jq -r '.hooks.PreToolUse[0].hooks[0].type' "$SETTINGS")"
[ "$hook_type" = "command" ] || fail "hook type is not command: $hook_type"
hook_command="$(jq -r '.hooks.PreToolUse[0].hooks[0].command' "$SETTINGS")"
[ "$hook_command" = "\"\$HOME/.claude/hooks/check-slow-shell.sh\"" ] || fail "unexpected hook command: $hook_command"
jq -e '.hooks.PreToolUse[0].hooks[0].onFailure == null' "$SETTINGS" >/dev/null || fail "hook must not set onFailure: block"
jq -e '.permissions.defaultMode == "acceptEdits"' "$SETTINGS" >/dev/null || fail "permissions changed"

fake_home="$tmp/home"
mkdir -p "$fake_home/.claude"
ln -s "$ROOT_DIR/Configs/agents/.claude/hooks" "$fake_home/.claude/hooks"
rc=0
set +e
payload="$(payload_for 'sleep 600')"
printf '%s' "$payload" | HOME="$fake_home" sh -c "$hook_command" >"$tmp/wired-out" 2>"$tmp/wired-err"
rc=$?
set -e
[ "$rc" -eq 2 ] || fail "settings.json hook command did not block: exit $rc"
grep -q '^Blocked by shell guard: ' "$tmp/wired-err" || fail "wired hook did not print block reason"
pass "settings.json wires the Bash PreToolUse hook and fails open by default"

echo "All Claude hook tests passed."

#!/usr/bin/env bash
# Claude Code PreToolUse guard for long fixed sleeps (https://code.claude.com/docs/en/hooks).
# Blocks a fixed `sleep` of 30s or more that is the first top-level foreground
# step, or preceded only by `cd ...` steps joined by &&, ; or newline.
# Loops, heredoc bodies, quoted text, backgrounded sleeps, and sleeps later in
# a command pass. Escape hatch: include the literal `# allow-slow-shell`.
# Fails open: malformed input, invalid JSON, and missing jq all exit 0.
set -uo pipefail
export LC_ALL=C

command -v jq >/dev/null 2>&1 || exit 0

# Rule detection inspects only the first 512 bytes of the command, so its cost
# does not grow with command length. The marker check keeps the escape hatch.
verdict="$(jq -r '
	def seconds:
		capture("^(?<v>[0-9]+(?:\\.[0-9]+)?)(?<u>[smhd]?)$")
		| ((.v | tonumber) * ({"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}[.u]));
	if (.tool_input.command | type) != "string" then empty
	elif (.tool_input.command | contains("# allow-slow-shell")) then empty
	else
		.tool_input.command[0:512]
		| capture("^\\s*(?:cd(?:[ \\t]+(?:[^;&\\n\u0027\"]|\u0027[^\u0027]*\u0027|\"[^\"]*\")*)?[ \\t]*(?:&&|;|\\n)\\s*)*sleep[ \\t]+(?<dur>[0-9]+(?:\\.[0-9]+)?[smhd]?)(?=[ \\t\\n;&|#<>]|$)(?<rest>[\\s\\S]*)")
		| (.rest | sub("^[ \\t]*"; "")) as $r
		| select(($r | test("^&(?!&|>)")) | not)
		| (.dur | seconds) as $s
		| select($s >= 30)
		| "block"
	end
' 2>/dev/null)" || exit 0

if [ "$verdict" = block ]; then
	printf 'Blocked by shell guard: fixed sleep >= 30s; use wait-for instead of a fixed sleep (or append '"'"'# allow-slow-shell'"'"' to override)\n' >&2
	exit 2
fi
exit 0

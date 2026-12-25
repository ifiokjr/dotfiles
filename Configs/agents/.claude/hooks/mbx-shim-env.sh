#!/bin/sh
# shellcheck disable=SC2016 # single-quoted snippets run in Claude's Bash tool.
# Claude Code SessionStart hook: put mbx's Cargo shim first for Bash commands.
#
# Contract (https://code.claude.com/docs/en/hooks):
# - SessionStart command hooks receive CLAUDE_ENV_FILE, a file path whose
#   contents Claude Code runs as shell code before each later Bash command.
# - Append export statements to CLAUDE_ENV_FILE with >> so other hooks are
#   preserved. The line below uses the PATH at command time, after Claude's
#   shell snapshot has restored its launch PATH.
# - Always exit 0 so a missing shim, unwritable file, or absent variable
#   never fails the session.
set -u

if [ -z "${CLAUDE_ENV_FILE:-}" ]; then
	exit 0
fi

_mbx_shim=""
for _mbx_candidate in \
	"${HOME:-}/Library/Application Support/mbx/bin" \
	"${XDG_DATA_HOME:-${HOME:-}/.local/share}/mbx/bin" \
	"${HOME:-}/.local/share/mbx/bin"; do
	if [ -x "$_mbx_candidate/cargo" ]; then
		_mbx_shim="$_mbx_candidate"
		break
	fi
done

if [ -n "$_mbx_shim" ]; then
	# The appended line is POSIX shell for bash and zsh. It checks the shim
	# exists at command time, removes inherited copies, then prepends it once.
	_mbx_line='_mbx_shim=""; for _mbx_candidate in "${HOME:-}/Library/Application Support/mbx/bin" "${XDG_DATA_HOME:-${HOME:-}/.local/share}/mbx/bin" "${HOME:-}/.local/share/mbx/bin"; do if [ -x "$_mbx_candidate/cargo" ]; then _mbx_shim="$_mbx_candidate"; break; fi; done;'
	_mbx_line="${_mbx_line}"'if [ -n "$_mbx_shim" ]; then _mbx_rest="${PATH:-}"; _mbx_out=""; while [ -n "$_mbx_rest" ]; do case "$_mbx_rest" in *:*) _mbx_dir="${_mbx_rest%%:*}"; _mbx_rest="${_mbx_rest#*:}";; *) _mbx_dir="$_mbx_rest"; _mbx_rest="";; esac; if [ -n "$_mbx_dir" ] && [ "$_mbx_dir" != "$_mbx_shim" ]; then _mbx_out="${_mbx_out:+$_mbx_out:}$_mbx_dir"; fi; done; PATH="$_mbx_shim${_mbx_out:+:$_mbx_out}"; export PATH; unset _mbx_out _mbx_rest _mbx_dir; fi;'
	_mbx_line="${_mbx_line}"'unset _mbx_candidate _mbx_shim'
	{ printf '%s\n' "$_mbx_line" >>"$CLAUDE_ENV_FILE"; } 2>/dev/null || true
fi

exit 0

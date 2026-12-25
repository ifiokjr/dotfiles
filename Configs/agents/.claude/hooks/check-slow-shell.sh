#!/usr/bin/env bash
# Claude Code PreToolUse guard for slow or hanging Bash calls.
#
# Contract (https://code.claude.com/docs/en/hooks):
# - PreToolUse receives JSON on stdin; for the Bash tool the command is in
#   tool_input.command.
# - Exit 0 with no output means "no decision"; normal permission flow applies.
# - Exit 2 with a reason on stderr blocks the call and shows Claude the reason.
# - Any other exit code or invalid output is a non-blocking error, so the call
#   proceeds. This hook fails open by design and never sets onFailure: "block".
#
# Escape hatch: include the literal marker `# allow-slow-shell` in the command.

set -uo pipefail
export LC_ALL=C

block() {
	printf 'Blocked by shell guard: %s\n' "$1" >&2
	exit 2
}

is_root_target() {
	local home_literal="\$HOME" braced_home="\${HOME}" tilde="~"
	case "$1" in
	/ | "$home_literal" | "$braced_home" | "$tilde" | "$tilde/" | "$home_literal/" | "$braced_home/") return 0 ;;
	*) return 1 ;;
	esac
}

flush_token() {
	if [ -n "$lex_tok" ]; then
		lex_tokens[${#lex_tokens[@]}]="$lex_tok"
		lex_tok=""
	fi
}

check_sleep_duration() {
	local raw="$1" value unit seconds
	if [[ ! "$raw" =~ ^([0-9]+([.][0-9]+)?)([smhd]?)$ ]]; then
		return 0
	fi
	value="${BASH_REMATCH[1]}"
	unit="${BASH_REMATCH[3]}"
	seconds="$(awk -v v="$value" -v u="$unit" 'BEGIN {
		m = 1
		if (u == "m") m = 60
		else if (u == "h") m = 3600
		else if (u == "d") m = 86400
		printf "%.6f", v * m
	}')"
	if awk -v s="$seconds" 'BEGIN { exit !(s >= 30) }'; then
		block "fixed sleep >= 30s; use wait-for instead of a fixed sleep (or append '# allow-slow-shell' to override)"
	fi
}

check_du() {
	local start="$1"
	shift
	local arr=("$@")
	local i=$((start + 1))
	while [ "$i" -lt "${#arr[@]}" ]; do
		if is_root_target "${arr[$i]}"; then
			block "du rooted at / or \$HOME is too broad; narrow the path (or append '# allow-slow-shell' to override)"
		fi
		i=$((i + 1))
	done
}

check_find() {
	local start="$1"
	shift
	local arr=("$@")
	local i=$((start + 1)) arg
	while [ "$i" -lt "${#arr[@]}" ]; do
		arg="${arr[$i]}"
		case "$arg" in
		-* | '!' | '(') break ;;
		esac
		if is_root_target "$arg"; then
			block "find rooted at / or \$HOME is too broad; narrow the path (or append '# allow-slow-shell' to override)"
		fi
		i=$((i + 1))
	done
}

check_grep() {
	local start="$1"
	shift
	local arr=("$@")
	local i=$((start + 1)) arg
	local recursive=0 pattern_supplied=0 positional_seen=0 skip_next=0
	while [ "$i" -lt "${#arr[@]}" ]; do
		arg="${arr[$i]}"
		if [ "$skip_next" -eq 1 ]; then
			skip_next=0
			i=$((i + 1))
			continue
		fi
		if [ "$arg" = "--" ]; then
			i=$((i + 1))
			while [ "$i" -lt "${#arr[@]}" ]; do
				arg="${arr[$i]}"
				if [ "$pattern_supplied" -eq 0 ] && [ "$positional_seen" -eq 0 ]; then
					positional_seen=1
				elif is_root_target "$arg" && [ "$recursive" -eq 1 ]; then
					block "recursive grep rooted at / or \$HOME is too broad; narrow the path (or append '# allow-slow-shell' to override)"
				fi
				i=$((i + 1))
			done
			break
		fi
		case "$arg" in
		--recursive)
			recursive=1
			;;
		--regexp | --file)
			pattern_supplied=1
			skip_next=1
			;;
		--regexp=* | --file=*)
			pattern_supplied=1
			;;
		--include | --exclude | --exclude-dir | --include-dir | --label | --max-count | --after-context | --before-context | --context | --binary-files | --devices | --directories | --group-separator)
			skip_next=1
			;;
		--*) ;;
		-?*)
			if [[ "$arg" =~ ^-[^-]*[rR] ]]; then
				recursive=1
			fi
			case "$arg" in
			-e | -f)
				pattern_supplied=1
				skip_next=1
				;;
			-m | -A | -B | -C | -d | -D)
				skip_next=1
				;;
			esac
			if [[ "$arg" =~ ^-[^-]*[ef] ]] && [ "$arg" != "-e" ] && [ "$arg" != "-f" ]; then
				pattern_supplied=1
			fi
			;;
		*)
			if [ "$pattern_supplied" -eq 0 ] && [ "$positional_seen" -eq 0 ]; then
				positional_seen=1
			elif is_root_target "$arg" && [ "$recursive" -eq 1 ]; then
				block "recursive grep rooted at / or \$HOME is too broad; narrow the path (or append '# allow-slow-shell' to override)"
			fi
			;;
		esac
		i=$((i + 1))
	done
}

check_rg() {
	local start="$1"
	shift
	local arr=("$@")
	local i=$((start + 1)) arg
	local pattern_supplied=0 positional_seen=0 skip_next=0
	while [ "$i" -lt "${#arr[@]}" ]; do
		arg="${arr[$i]}"
		if [ "$skip_next" -eq 1 ]; then
			skip_next=0
			i=$((i + 1))
			continue
		fi
		if [ "$arg" = "--" ]; then
			i=$((i + 1))
			while [ "$i" -lt "${#arr[@]}" ]; do
				arg="${arr[$i]}"
				if [ "$pattern_supplied" -eq 0 ] && [ "$positional_seen" -eq 0 ]; then
					positional_seen=1
				elif is_root_target "$arg"; then
					block "rg rooted at / or \$HOME is too broad; narrow the path (or append '# allow-slow-shell' to override)"
				fi
				i=$((i + 1))
			done
			break
		fi
		case "$arg" in
		-e | --regexp | -f | --file)
			pattern_supplied=1
			skip_next=1
			;;
		-e?* | -f?* | --regexp=* | --file=*)
			pattern_supplied=1
			;;
		-g | --glob | --iglob | -t | --type | -T | --type-not | -m | --max-count | -A | --after-context | -B | --before-context | -C | --context | -M | --max-columns | --max-depth | --maxdepth | --type-add | --type-clear)
			skip_next=1
			;;
		--*) ;;
		-?*) ;;
		*)
			if [ "$pattern_supplied" -eq 0 ] && [ "$positional_seen" -eq 0 ]; then
				positional_seen=1
			elif is_root_target "$arg"; then
				block "rg rooted at / or \$HOME is too broad; narrow the path (or append '# allow-slow-shell' to override)"
			fi
			;;
		esac
		i=$((i + 1))
	done
}

analyze_segment() {
	local arr=("$@")
	local n="${#arr[@]}" idx=0 j=0
	local tool

	if [ "$first_command_done" -eq 0 ]; then
		first_command_done=1
		if [ "$n" -ge 2 ] && [ "${arr[0]}" = "sleep" ]; then
			check_sleep_duration "${arr[1]}"
		fi
	fi

	while [ "$idx" -lt "$n" ]; do
		case "${arr[$idx]}" in
		[A-Za-z_]*=*)
			idx=$((idx + 1))
			;;
		*)
			break
			;;
		esac
	done
	[ "$idx" -lt "$n" ] || return 0
	tool="${arr[$idx]}"
	case "$tool" in
	find) check_find "$idx" "${arr[@]}" ;;
	grep) check_grep "$idx" "${arr[@]}" ;;
	rg) check_rg "$idx" "${arr[@]}" ;;
	du) check_du "$idx" "${arr[@]}" ;;
	esac

	while [ $((j + 4)) -lt "$n" ]; do
		if [ "${arr[$j]}" = "devenv" ] && [ "${arr[$((j + 1))]}" = "shell" ] && [ "${arr[$((j + 2))]}" = "--" ] && [ "${arr[$((j + 3))]}" = "bash" ] && [ "${arr[$((j + 4))]}" = "-i" ]; then
			block "interactive shell 'devenv shell -- bash -i' can hang; use a non-interactive command (or append '# allow-slow-shell' to override)"
		fi
		j=$((j + 1))
	done
}

end_segment() {
	flush_token
	if [ "${#lex_tokens[@]}" -gt 0 ]; then
		analyze_segment "${lex_tokens[@]}"
		lex_tokens=()
	fi
}

analyze_command() {
	local cmd="$1"
	local len="${#cmd}" i=0 c next ch q h hdelim htabs hline hc
	local strip_tabs delim
	local bs
	bs=$'\\'
	local hd_count=0
	local hd_delims=() hd_tabs=()
	local in_single=0 in_double=0

	lex_tok=""
	lex_tokens=()
	first_command_done=0

	while [ "$i" -lt "$len" ]; do
		c="${cmd:$i:1}"
		if [ "$in_single" -eq 1 ]; then
			if [ "$c" = "'" ]; then
				in_single=0
			else
				lex_tok+="$c"
			fi
			i=$((i + 1))
			continue
		fi
		if [ "$in_double" -eq 1 ]; then
			if [ "$c" = '"' ]; then
				in_double=0
			elif [ "$c" = "$bs" ]; then
				if [ $((i + 1)) -lt "$len" ]; then
					next="${cmd:$((i + 1)):1}"
					case "$next" in
					'$' | '`' | '"' | "$bs")
						lex_tok+="$next"
						;;
					$'\n') ;;
					*)
						lex_tok+="$bs"
						lex_tok+="$next"
						;;
					esac
					i=$((i + 2))
					continue
				fi
			else
				lex_tok+="$c"
			fi
			i=$((i + 1))
			continue
		fi
		if [ "$c" = "'" ]; then
			in_single=1
			i=$((i + 1))
			continue
		fi

		case "$c" in
		'"')
			in_double=1
			i=$((i + 1))
			;;
		"$bs")
			if [ $((i + 1)) -lt "$len" ]; then
				next="${cmd:$((i + 1)):1}"
				if [ "$next" = $'\n' ]; then
					i=$((i + 2))
					continue
				fi
				lex_tok+="$next"
				i=$((i + 2))
			else
				i=$((i + 1))
			fi
			;;
		' ' | $'\t' | $'\r')
			flush_token
			i=$((i + 1))
			;;
		$'\n')
			end_segment
			i=$((i + 1))
			if [ "$hd_count" -gt 0 ]; then
				h=0
				while [ "$h" -lt "$hd_count" ]; do
					hdelim="${hd_delims[$h]}"
					htabs="${hd_tabs[$h]}"
					while [ "$i" -lt "$len" ]; do
						hline=""
						while [ "$i" -lt "$len" ]; do
							hc="${cmd:$i:1}"
							i=$((i + 1))
							if [ "$hc" = $'\n' ]; then
								break
							fi
							hline+="$hc"
						done
						if [ "$htabs" -eq 1 ]; then
							while [ "${hline:0:1}" = $'\t' ]; do
								hline="${hline:1}"
							done
						fi
						if [ "$hline" = "$hdelim" ]; then
							break
						fi
					done
					h=$((h + 1))
				done
				hd_count=0
				hd_delims=()
				hd_tabs=()
			fi
			;;
		'#')
			if [ -z "$lex_tok" ]; then
				while [ "$i" -lt "$len" ] && [ "${cmd:$i:1}" != $'\n' ]; do
					i=$((i + 1))
				done
			else
				lex_tok+="$c"
				i=$((i + 1))
			fi
			;;
		';' | '|' | '&' | '(' | ')')
			end_segment
			i=$((i + 1))
			;;
		'<' | '>')
			flush_token
			if [ "$c" = '<' ] && [ $((i + 1)) -lt "$len" ] && [ "${cmd:$((i + 1)):1}" = '<' ]; then
				if [ $((i + 2)) -lt "$len" ] && [ "${cmd:$((i + 2)):1}" = '<' ]; then
					i=$((i + 3))
				else
					i=$((i + 2))
					strip_tabs=0
					if [ "$i" -lt "$len" ] && [ "${cmd:$i:1}" = '-' ]; then
						strip_tabs=1
						i=$((i + 1))
					fi
					while [ "$i" -lt "$len" ] && { [ "${cmd:$i:1}" = ' ' ] || [ "${cmd:$i:1}" = $'\t' ]; }; do
						i=$((i + 1))
					done
					delim=""
					if [ "$i" -lt "$len" ]; then
						q="${cmd:$i:1}"
						if [ "$q" = "'" ] || [ "$q" = '"' ]; then
							i=$((i + 1))
							while [ "$i" -lt "$len" ] && [ "${cmd:$i:1}" != "$q" ]; do
								delim+="${cmd:$i:1}"
								i=$((i + 1))
							done
							if [ "$i" -lt "$len" ]; then
								i=$((i + 1))
							fi
						else
							while [ "$i" -lt "$len" ]; do
								ch="${cmd:$i:1}"
								case "$ch" in
								' ' | $'\t' | $'\n' | ';' | '|' | '&' | '(' | ')' | '<' | '>') break ;;
								esac
								delim+="$ch"
								i=$((i + 1))
							done
						fi
					fi
					if [ -n "$delim" ]; then
						hd_delims[hd_count]="$delim"
						hd_tabs[hd_count]="$strip_tabs"
						hd_count=$((hd_count + 1))
					fi
				fi
			else
				end_segment
				i=$((i + 1))
			fi
			;;
		*)
			lex_tok+="$c"
			i=$((i + 1))
			;;
		esac
	done
	end_segment
}

input="$(cat)" || exit 0
command -v jq >/dev/null 2>&1 || exit 0
command_text="$(printf '%s' "$input" | jq -r 'if (.tool_input.command | type) == "string" then .tool_input.command else "" end' 2>/dev/null)" || exit 0
[ -n "$command_text" ] || exit 0

case "$command_text" in
*'# allow-slow-shell'*) exit 0 ;;
esac

analyze_command "$command_text"
exit 0

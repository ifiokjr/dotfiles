#!/usr/bin/env bash
# shellcheck disable=SC2016 # single-quoted snippets run in the child shell.
# Verify the mbx Cargo shim is first and unique in zsh, bash, and Nushell,
# remains harmless when mbx is absent, and is ordered first by environment.d.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASH_BIN="$(command -v bash)"
NU_BIN="${NU_BIN:-$(command -v nu || true)}"
ZSH_BIN="${ZSH_BIN:-$(command -v zsh || true)}"

PASS_COUNT=0
FAIL_COUNT=0

pass() {
	printf 'PASS %s\n' "$1"
	PASS_COUNT=$((PASS_COUNT + 1))
}

fail() {
	printf 'FAIL %s\n' "$1" >&2
	FAIL_COUNT=$((FAIL_COUNT + 1))
}

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

make_plain_cargo() {
	local dir="$1"
	mkdir -p "$dir"
	printf '#!/bin/sh\necho plain\n' >"$dir/cargo"
	chmod +x "$dir/cargo"
}

make_fake_shim() {
	local dir="$1"
	mkdir -p "$dir"
	printf '#!/bin/sh\necho shim\n' >"$dir/cargo"
	chmod +x "$dir/cargo"
}

make_home() {
	local home="$1"
	mkdir -p "$home/.config/shell" "$home/.config/nushell" "$home/.cache" "$home/stub"
	ln -s "$REPO_ROOT/Configs/zsh/.zshenv" "$home/.zshenv"
	ln -s "$REPO_ROOT/Configs/bash/.bashrc" "$home/.bashrc"
	ln -s "$REPO_ROOT/Configs/shell/.config/shell/env.sh" "$home/.config/shell/env.sh"
	ln -s "$REPO_ROOT/Configs/nushell/.config/nushell/env.nu" "$home/.config/nushell/env.nu"
	: >"$home/.config/nushell/config.nu"
	: >"$home/.config/nushell/login.nu"
	# Stub devenv so env.nu's unrelated hook cache step stays quiet with a
	# minimal PATH.
	printf '#!/bin/sh\nexit 0\n' >"$home/stub/devenv"
	chmod +x "$home/stub/devenv"
}

run_zsh() {
	local home="$1" path="$2"
	# Skip startup files because system rc such as nix-darwin's /etc/zshenv
	# resets PATH. Restore the fixture PATH after startup, then source the
	# local .zshenv explicitly to exercise the real configuration.
	env -i HOME="$home" USER=test PATH="$path" "$ZSH_BIN" -f -c '
		PATH="$1"
		export PATH
		. "$HOME/.zshenv"
		command -v cargo
		printf "%s\n" "$PATH"
	' _ "$path"
}

run_bash() {
	local home="$1" path="$2"
	env -i HOME="$home" USER=test PATH="$path" "$BASH_BIN" --noprofile --norc -c '
		. "$HOME/.bashrc"
		command -v cargo
		printf "%s\n" "$PATH"
	'
}

run_nu() {
	local home="$1" path="$2"
	env -i HOME="$home" USER=test \
		XDG_CONFIG_HOME="$home/.config" \
		XDG_CACHE_HOME="$home/.cache" \
		NIX_PROFILES=test \
		PATH="$path" \
		"$NU_BIN" --login -c 'print (which cargo | get path.0); print ($env.PATH | str join ":")'
}

assert_shadowed() {
	local label="$1" shim_dir="$2" out="$3" err_file="$4"
	local resolved="${out%%$'\n'*}"
	local path="${out#*$'\n'}"
	local count
	count="$(printf '%s\n' "$path" | tr ':' '\n' | grep -Fxc -- "$shim_dir" || true)"
	if [ -s "$err_file" ]; then
		fail "$label: unexpected stderr: $(cat "$err_file")"
	elif [ "$resolved" != "$shim_dir/cargo" ]; then
		fail "$label: cargo resolved to $resolved, expected $shim_dir/cargo"
	elif [ "$count" -ne 1 ]; then
		fail "$label: shim appears $count times on PATH"
	else
		pass "$label"
	fi
}

assert_absent() {
	local label="$1" plain_dir="$2" out="$3" err_file="$4"
	local resolved="${out%%$'\n'*}"
	local path="${out#*$'\n'}"
	if [ -s "$err_file" ]; then
		fail "$label: unexpected stderr: $(cat "$err_file")"
	elif [ "$resolved" != "$plain_dir/cargo" ]; then
		fail "$label: cargo resolved to $resolved, expected $plain_dir/cargo"
	elif printf '%s\n' "$path" | tr ':' '\n' | grep -Fq -- '/mbx/bin'; then
		fail "$label: absent mbx added a shim directory to PATH"
	else
		pass "$label"
	fi
}

test_shells() {
	local mode="$1" layout="$2"
	local base="$TMP_ROOT/$mode-$layout"
	local home="$base/home"
	local plain="$base/plain"
	local err="$base/err"
	local shim_dir="" path shim_rel nu_path out

	make_home "$home"
	make_plain_cargo "$plain"

	if [ "$mode" = shadowed ]; then
		case "$layout" in
		linux) shim_rel=".local/share/mbx/bin" ;;
		macos) shim_rel="Library/Application Support/mbx/bin" ;;
		esac
		shim_dir="$home/$shim_rel"
		make_fake_shim "$shim_dir"
		# Put the shim behind a plain cargo and duplicate it so promotion and
		# deduplication are both exercised.
		path="$plain:$shim_dir:$shim_dir:/usr/bin:/bin"
	else
		path="$plain:/usr/bin:/bin"
	fi

	if [ -n "$ZSH_BIN" ]; then
		if out="$(run_zsh "$home" "$path" 2>"$err")"; then
			if [ "$mode" = shadowed ]; then
				assert_shadowed "zsh ($layout, $mode)" "$shim_dir" "$out" "$err"
			else
				assert_absent "zsh ($layout, $mode)" "$plain" "$out" "$err"
			fi
		else
			fail "zsh ($layout, $mode): shell failed: $(cat "$err")"
		fi
	else
		printf 'SKIP zsh (%s, %s): zsh not on PATH\n' "$layout" "$mode"
	fi

	if out="$(run_bash "$home" "$path" 2>"$err")"; then
		if [ "$mode" = shadowed ]; then
			assert_shadowed "bash ($layout, $mode)" "$shim_dir" "$out" "$err"
		else
			assert_absent "bash ($layout, $mode)" "$plain" "$out" "$err"
		fi
	else
		fail "bash ($layout, $mode): shell failed: $(cat "$err")"
	fi

	if [ -n "$NU_BIN" ]; then
		if [ "$mode" = shadowed ]; then
			nu_path="$plain:$shim_dir:$shim_dir:$home/stub:/usr/bin:/bin"
		else
			nu_path="$plain:$home/stub:/usr/bin:/bin"
		fi
		if out="$(run_nu "$home" "$nu_path" 2>"$err")"; then
			if [ "$mode" = shadowed ]; then
				assert_shadowed "nushell ($layout, $mode)" "$shim_dir" "$out" "$err"
			else
				assert_absent "nushell ($layout, $mode)" "$plain" "$out" "$err"
			fi
		else
			fail "nushell ($layout, $mode): shell failed: $(cat "$err")"
		fi
	else
		printf 'SKIP nushell (%s, %s): nu not on PATH\n' "$layout" "$mode"
	fi
}

expand_env_d_path() {
	local file="$1" fake_home="$2" base_path="$3" line expanded
	line="$(grep -E '^PATH=' "$file" | tail -n 1 || true)"
	[ -n "$line" ] || return 1
	expanded="${line#PATH=}"
	expanded="${expanded//\$\{HOME\}/$fake_home}"
	expanded="${expanded//\$HOME/$fake_home}"
	expanded="${expanded//\$\{PATH\}/$base_path}"
	expanded="${expanded//\$PATH/$base_path}"
	printf '%s\n' "$expanded"
}

test_environment_d() {
	local env_d="$REPO_ROOT/Configs/shell/.config/environment.d/10-mbx.conf"
	local base="$TMP_ROOT/environment-d"
	local home="$base/home"
	local plain="$base/plain"
	local err="$base/err"
	local shim_dir="$home/.local/share/mbx/bin"
	local expanded first count out resolved

	if [ ! -f "$env_d" ]; then
		fail "systemd environment.d file is missing"
		return
	fi

	make_plain_cargo "$plain"
	if ! expanded="$(expand_env_d_path "$env_d" "$home" "$plain:/usr/bin:/bin")"; then
		fail "systemd environment.d has no PATH assignment"
		return
	fi
	first="${expanded%%:*}"
	count="$(printf '%s\n' "$expanded" | tr ':' '\n' | grep -Fxc -- "$shim_dir" || true)"
	if [ "$first" = "$shim_dir" ] && [ "$count" -eq 1 ]; then
		pass "systemd environment.d puts the mbx shim first once"
	else
		fail "systemd environment.d PATH order is $expanded"
	fi

	if out="$(env -i HOME="$home" USER=test PATH="$expanded" "$BASH_BIN" --noprofile --norc -c 'command -v cargo; printf "%s\n" "$PATH"' 2>"$err")"; then
		resolved="${out%%$'\n'*}"
		if [ -s "$err" ]; then
			fail "systemd environment.d absent mbx: unexpected stderr: $(cat "$err")"
		elif [ "$resolved" != "$plain/cargo" ]; then
			fail "systemd environment.d absent mbx: cargo resolved to $resolved"
		else
			pass "systemd environment.d stays harmless when mbx is absent"
		fi
	else
		fail "systemd environment.d absent mbx: shell failed: $(cat "$err")"
	fi
}

test_claude_hook() {
	local hook="$REPO_ROOT/Configs/agents/.claude/hooks/mbx-shim-env.sh"
	local settings="$REPO_ROOT/Configs/agents/.claude/settings.json"
	local layout base home plain err_file out_file env_file shim_rel shim_dir path
	local payload_file="$TMP_ROOT/session-start.json"

	printf '%s\n' '{"hook_event_name":"SessionStart","source":"startup"}' >"$payload_file"
	if [ ! -x "$hook" ]; then
		fail "Claude SessionStart hook is missing or not executable"
		return
	fi
	if ! grep -q '"SessionStart"' "$settings" || ! grep -q 'hooks/mbx-shim-env.sh' "$settings"; then
		fail "Claude settings do not wire the mbx SessionStart hook"
		return
	fi
	pass "Claude settings registers the mbx SessionStart hook"

	for layout in linux macos; do
		base="$TMP_ROOT/claude-hook-$layout"
		home="$base/home"
		plain="$base/plain"
		env_file="$base/env.sh"
		out_file="$base/stdout"
		err_file="$base/stderr"
		make_home "$home"
		make_plain_cargo "$plain"
		case "$layout" in
		linux) shim_rel=".local/share/mbx/bin" ;;
		macos) shim_rel="Library/Application Support/mbx/bin" ;;
		esac
		shim_dir="$home/$shim_rel"
		make_fake_shim "$shim_dir"
		# Start with the shim shadowed and duplicated, as Claude's snapshot
		# can restore when its launch PATH carries the nix profile cargo first.
		path="$plain:$shim_dir:$shim_dir:/usr/bin:/bin"
		if env -i HOME="$home" USER=test PATH="$path" CLAUDE_ENV_FILE="$env_file" "$hook" <"$payload_file" >"$out_file" 2>"$err_file"; then
			if [ -s "$out_file" ] || [ -s "$err_file" ]; then
				fail "Claude hook ($layout): unexpected output: $(cat "$out_file" "$err_file")"
			elif [ ! -s "$env_file" ]; then
				fail "Claude hook ($layout): did not write to CLAUDE_ENV_FILE"
			elif [ "$(wc -l <"$env_file" | tr -d ' ')" -ne 1 ]; then
				fail "Claude hook ($layout): wrote more than one line to CLAUDE_ENV_FILE"
			elif out="$(env -i HOME="$home" USER=test PATH="$path" "$BASH_BIN" --noprofile --norc -c '. "$1"; . "$1"; command -v cargo; printf "%s\n" "$PATH"' _ "$env_file" 2>"$err_file")"; then
				assert_shadowed "Claude hook bash ($layout)" "$shim_dir" "$out" "$err_file"
			else
				fail "Claude hook bash ($layout): shell failed: $(cat "$err_file")"
			fi
			if out="$(env -i HOME="$home" USER=test PATH="$plain:/usr/bin:/bin" "$BASH_BIN" --noprofile --norc -c '. "$1"; command -v cargo; printf "%s\n" "$PATH"' _ "$env_file" 2>"$err_file")"; then
				assert_shadowed "Claude hook bash ($layout, shim absent from PATH)" "$shim_dir" "$out" "$err_file"
			else
				fail "Claude hook bash ($layout, shim absent from PATH): shell failed: $(cat "$err_file")"
			fi
			if [ -n "$ZSH_BIN" ]; then
				if out="$(env -i HOME="$home" USER=test PATH="$path" "$ZSH_BIN" -f -c '. "$1"; . "$1"; command -v cargo; printf "%s\n" "$PATH"' _ "$env_file" 2>"$err_file")"; then
					assert_shadowed "Claude hook zsh ($layout)" "$shim_dir" "$out" "$err_file"
				else
					fail "Claude hook zsh ($layout): shell failed: $(cat "$err_file")"
				fi
			fi
		else
			fail "Claude hook ($layout): exited non-zero: $(cat "$err_file")"
		fi
	done

	base="$TMP_ROOT/claude-hook-absent"
	home="$base/home"
	plain="$base/plain"
	env_file="$base/env.sh"
	out_file="$base/stdout"
	err_file="$base/stderr"
	make_home "$home"
	make_plain_cargo "$plain"
	: >"$env_file"
	if env -i HOME="$home" USER=test PATH="$plain:/usr/bin:/bin" CLAUDE_ENV_FILE="$env_file" "$hook" <"$payload_file" >"$out_file" 2>"$err_file"; then
		if [ -s "$out_file" ] || [ -s "$err_file" ]; then
			fail "Claude hook absent mbx: unexpected output: $(cat "$out_file" "$err_file")"
		elif [ -s "$env_file" ]; then
			fail "Claude hook absent mbx: wrote to CLAUDE_ENV_FILE"
		else
			pass "Claude hook is a no-op without mbx"
		fi
	else
		fail "Claude hook absent mbx: exited non-zero: $(cat "$err_file")"
	fi

	base="$TMP_ROOT/claude-hook-unwritable"
	home="$base/home"
	plain="$base/plain"
	out_file="$base/stdout"
	err_file="$base/stderr"
	make_home "$home"
	make_plain_cargo "$plain"
	make_fake_shim "$home/.local/share/mbx/bin"
	if env -i HOME="$home" USER=test PATH="$plain:/usr/bin:/bin" CLAUDE_ENV_FILE="$base/missing/env.sh" "$hook" <"$payload_file" >"$out_file" 2>"$err_file"; then
		if [ -s "$out_file" ] || [ -s "$err_file" ]; then
			fail "Claude hook unwritable env file: unexpected output: $(cat "$out_file" "$err_file")"
		else
			pass "Claude hook exits zero when CLAUDE_ENV_FILE cannot be written"
		fi
	else
		fail "Claude hook unwritable env file: exited non-zero: $(cat "$err_file")"
	fi

	if env -i HOME="$home" USER=test PATH="$plain:/usr/bin:/bin" "$hook" <"$payload_file" >"$out_file" 2>"$err_file"; then
		if [ -s "$out_file" ] || [ -s "$err_file" ]; then
			fail "Claude hook without CLAUDE_ENV_FILE: unexpected output: $(cat "$out_file" "$err_file")"
		else
			pass "Claude hook exits zero without CLAUDE_ENV_FILE"
		fi
	else
		fail "Claude hook without CLAUDE_ENV_FILE: exited non-zero: $(cat "$err_file")"
	fi
}

for layout in linux macos; do
	test_shells shadowed "$layout"
	test_shells absent "$layout"
done
test_environment_d
test_claude_hook

printf '\nPassed: %d Failed: %d\n' "$PASS_COUNT" "$FAIL_COUNT"
[ "$FAIL_COUNT" -eq 0 ]

#!/usr/bin/env bash
# Shared by the nix hook, setup preflight and dot. No privilege escalation.
set -euo pipefail
umask 077
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
root="$(cd "$here/../.." && pwd -P)"
flake="$root/Configs/nix/.config/nix"
state="$HOME/.local/state/dotfiles/locked-down"
profile="$state/generation/home-path/bin"
local_dir="$HOME/.config/dotfiles-local"
action="${1:-status}"
export PATH="$PATH:/nix/var/nix/profiles/default/bin:$HOME/.nix-profile/bin:$HOME/.local/bin"
# shellcheck source=lib/locked-down/codex
. "$here/codex"

note() { printf '  · %s\n' "$*"; }
fail() {
	note "Failed — $*"; exit 1
}

# Eval needs neither a registry nor the store. Avoid populating a user cache
# during doctor and never echo evaluation errors containing local file lines.
inventory() {
	# shellcheck disable=SC2016 # Nix interpolation
	XDG_CACHE_HOME=/dev/null nix eval --store dummy:// --impure --raw --file "$flake/locked-down.nix" --apply '
		p: let machine = builtins.getEnv "HOME" + "/.config/dotfiles-local/machine.nix";
		in assert !(builtins.pathExists machine) || (import machine).lockedDown == true;
		builtins.concatStringsSep "\n" (
			(map (k: "core ${k} ${p.core.${k}}") (builtins.attrNames p.core))
			++ (map (k: "${if p.applications.${k} then "on" else "off"} ${k} ${p.optional.${k} or "manual"}")
				(builtins.attrNames p.applications))
		)
	' 2>/dev/null
}

# Keep all build-only tooling out of the login profile. Compile only when
# the CLI inputs change and never compile through an external symlink.
install_cli() {
	local name target bun_bin
	mkdir -p "$state/bin" "$HOME/.local/bin"
	for name in dot dotfiles; do
		target="$HOME/.local/bin/$name"
		if [ -e "$target" ] || [ -L "$target" ]; then
			[ "$(readlink "$target" || true)" = "$state/dotfiles" ] || fail "Existing ~/.local/bin/$name preserved. Move it aside before retrying."
		fi
	done
	if [ ! -x "$state/dotfiles" ] || [ -n "$(find "$root/cli" -name node_modules -prune -o -type f -newer "$state/dotfiles" -print -quit)" ]; then
		note "Building dot CLI"
		bun_bin="$(command -v bun || true)"
		if [ -z "$bun_bin" ] || ! "$bun_bin" --version 2>/dev/null | grep -Eq '^(1\.([4-9]|[1-9][0-9]+)\.|[2-9]\.)'; then
			bun_bin="$(nix build "$flake#locked-down-bun" --no-link --print-out-paths --no-update-lock-file 2>/dev/null)/bin/bun" || fail "Cannot fetch the pinned Bun compiler."
		fi
		[ ! -L "$state/dotfiles" ] || fail "Review the dot CLI state symlink."
		(
			cd "$root/cli" || exit 1
			"$bun_bin" install --production --ignore-scripts --frozen-lockfile &&
				"$bun_bin" scripts/compile.ts --skip-install --quiet --output "$state/dotfiles"
		) >/dev/null 2>&1 || fail "Check access to pinned Bun and CLI dependencies, then retry setup."
	fi
	for name in dot dotfiles; do
		[ -L "$HOME/.local/bin/$name" ] || ln -s "$state/dotfiles" "$HOME/.local/bin/$name"
	done
}

install_home() {
	local generation
	if [ -L "$state/generation" ]; then old_generation="$(readlink "$state/generation")"; fi
	note "Building standalone Home Manager"
	# HM's legacy profile migration runs even with the external driver.
	# Keep its state and profile discovery entirely inside this installation.
	mkdir -p "$state/nix/profiles" "$state/home"
	nix build --impure "$flake#homeConfigurations.locked-down.activationPackage" --no-update-lock-file \
		--out-link "$state/generation" --max-jobs 2 >/dev/null 2>&1 ||
		fail "Cannot build the minimal generation. Check Nix access, the machine file and the flake lock."
	generation="$(readlink "$state/generation")"
	if [ "$generation" != "$(cat "$state/activated" 2>/dev/null || true)" ]; then
		HOME="$state/home" XDG_STATE_HOME="$state" NIX_STATE_DIR="$state" "$state/generation/activate" --driver-version 1 >/dev/null 2>&1 ||
			fail "Home Manager activation failed. Check the account and home directory."
		printf '%s\n' "$generation" >"$state/activated"
	fi
	export PATH="$profile:$PATH"
}

# Only seed absent files. In particular, never edit a user's Git or editor
# settings through a symlink. Editable application files stay outside Git.
seed() {
	local src="$1" dst="$2" label="$3"
	local parent
	parent="$(dirname "$dst")"
	while [ "$parent" != "$HOME" ] && [ "$parent" != / ] && [ "$parent" != . ]; do
		if [ -L "$parent" ]; then
			note "$label configuration preserved (linked directory)"
			return
		fi
		parent="$(dirname "$parent")"
	done
	if [ -e "$dst" ] || [ -L "$dst" ]; then
		note "$label configuration preserved"
	elif mkdir -p "$(dirname "$dst")" && cp -n "$src" "$dst"; then
		note "$label configuration installed"
	else
		note "Manual action — check permissions for $label configuration"
		manual=$((manual + 1))
	fi
}

configure_shell() {
	local nu_dir
	# shellcheck disable=SC2016 # Nushell variable
	nu_dir="$("$profile/nu" -n --no-history -c '$nu.default-config-dir')"
	cp "$root/Configs/git/.config/git/aliases" "$state/aliases"
	cp "$here/starship.toml" "$state/starship.toml"
	{
		# shellcheck disable=SC2016 # Literal Nushell variable.
		echo 'if ($env.TERM? | default "dumb") != "dumb" {'
		"$profile/starship" init nu
		echo '}'
		"$profile/zoxide" init nushell
		"$state/dotfiles" completion nushell
	} >"$state/integrations.nu.new"
	mv "$state/integrations.nu.new" "$state/integrations.nu"
	seed "$here/config.nu" "$nu_dir/config.nu" Nushell
	seed "$here/env.zsh" "$HOME/.zshrc" Zsh
	seed "$here/gitconfig" "$HOME/.config/git/config" Git
}

desktop() {
	local name="$1" app binary dir version="" found=false
	case "$name" in
	ghostty)
		app=Ghostty
		binary=ghostty
		;;
	vscode)
		app="Visual Studio Code"
		binary=code
		;;
	chatgpt)
		app=ChatGPT
		binary=chatgpt
		;;
	slack)
		app=Slack
		binary=slack
		;;
	zoom)
		app=zoom.us
		binary=zoom
		;;
	yubicoAuthenticator)
		app="Yubico Authenticator"
		binary=yubioath-desktop
		;;
	zed)
		app=Zed
		binary=zed
		;;
	homebrew)
		app=Homebrew
		binary=brew
		;;
	esac
	for dir in /Applications "$HOME/Applications"; do
		if [ -d "$dir/$app.app" ]; then
			found=true
			if [ "$name" = ghostty ] && [ -x /usr/libexec/PlistBuddy ]; then
				version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$dir/$app.app/Contents/Info.plist" 2>/dev/null || true)"
			fi
			break
		fi
	done
	if [ "$name" = homebrew ] && [ -x /opt/homebrew/bin/brew ]; then found=true; fi
	if command -v "$binary" >/dev/null; then found=true; fi
	if [ "$name" = ghostty ] && ! [[ "$version" =~ ^(1\.[1-9][0-9]*\.|[2-9][0-9]*\.) ]]; then
		note "Manual action — verify or install stable Ghostty 1.1.0 or later if permitted"
		manual=$((manual + 1))
	elif [ "$found" = true ]; then
		note "$app present (externally managed)"
		present=$((present + 1))
	else
		note "Manual action — install $app if available and permitted"
		manual=$((manual + 1))
	fi
	if [ "$action" != status ]; then
		case "$name" in
		vscode)
			dir="$HOME/.config/Code"
			if [ "$(uname -s)" = Darwin ]; then dir="$HOME/Library/Application Support/Code"; fi
			if [ "$found" = false ] && [ ! -d "$dir" ]; then seed "$here/vscode.json" "$dir/User/settings.json" "VS Code"; fi
			;;
		ghostty)
			if [ ! -d "$HOME/Library/Application Support/com.mitchellh.ghostty" ] && [ ! -e "$HOME/.config/ghostty/config.ghostty" ]; then
				seed "$root/Configs/ghostty/.config/ghostty/config" "$HOME/.config/ghostty/config" Ghostty
			fi
			;;
		zed) seed "$here/zed.json" "$HOME/.config/zed/settings.json" Zed ;;
		esac
	fi
}

optional() {
	local name="$1" exe="$2" target="$state/$1/bin/$2" link="$state/bin/$2"
	local result=0
	if [ "$name" = codex ]; then
		if [ "$action" != status ]; then ln -sfn "$here/codex" "$link"; fi
		find_codex >/dev/null || result=$?
	else
		find_standalone "$exe" >/dev/null || result=$?
	fi
	if [ "$result" != 1 ]; then
		# Stop exposing an older fallback when an external copy appears.
		if [ "$action" != status ]; then
			if [ "$name" != codex ] && [ -L "$link" ]; then rm "$link"; fi
			if [ -L "$state/$name" ]; then rm "$state/$name"; fi
		fi
		if [ "$result" = 126 ]; then
			note "Manual action — $name present but inaccessible. Check whether it is permitted."
			manual=$((manual + 1))
		else
			note "$name present (external)"
			present=$((present + 1))
		fi
		return
	fi
	if [ "$action" = status ]; then
		if [ -x "$target" ]; then
			note "$name present (Nix)"
			present=$((present + 1))
		else
			note "$name would be added by Nix"
			pending=$((pending + 1))
		fi
		return
	fi
	local previous
	previous="$(readlink "$state/$name" || true)"
	if nix build "$flake#locked-down-$name" --no-update-lock-file --out-link "$state/$name" --max-jobs 2 >/dev/null 2>&1 && [ -x "$target" ]; then
		if [ "$exe" != codex ]; then ln -sfn "$target" "$link"; fi
		if [ "$previous" = "$(readlink "$state/$name")" ]; then
			note "$name present (Nix)"
			present=$((present + 1))
		else
			note "$name installed (Nix)"
			installed=$((installed + 1))
		fi
	else
		note "Manual action — $name unavailable. Check access or disable it in applications.nix."
		manual=$((manual + 1))
	fi
}

old_generation=""
installed=0
present=0
skipped=0
manual=0
pending=0
if [ -L "$local_dir" ] || [ -L "$local_dir/machine.nix" ] || [ -L "$local_dir/applications.nix" ] || [ -L "$state" ] || [ -L "$state/bin" ]; then
	fail "Review local configuration and state symlinks."
fi
if [ -d "$state" ] && [ ! -f "$local_dir/machine.nix" ]; then fail "Restore machine.nix with setup --locked-down."; fi
plan="$(inventory)" || fail "Check Nix, machine.nix and the booleans in ~/.config/dotfiles-local/applications.nix."
if [ "$action" != status ]; then
	[ -f "$local_dir/machine.nix" ] || fail "Run setup --locked-down first."
	install_cli
	if [ "$action" = cli ]; then exit 0; fi
	if [ "$action" = update ]; then
		note "Updating Nix inputs"
		nix flake update nixpkgs home-manager --flake "$flake" >/dev/null 2>&1 || fail "Could not update the flake lock."
	fi
	install_home
	configure_shell
fi

while read -r mode name exe; do
	case "$mode" in
	core)
		if [ -x "$profile/$exe" ]; then
			if [ "$action" = status ] || { [ -n "$old_generation" ] && [ -x "$old_generation/home-path/bin/$exe" ]; }; then
				present=$((present + 1))
			else
				installed=$((installed + 1))
			fi
		elif [ "$action" = status ]; then
			note "$name would be added by Home Manager"
			pending=$((pending + 1))
		else
			fail "Missing required executable $exe"
		fi
		;;
	off)
		skipped=$((skipped + 1))
		if [ "$action" != status ] && [ "$exe" != manual ]; then
			if [ -L "$state/bin/$exe" ]; then rm "$state/bin/$exe"; fi
			if [ -L "$state/$name" ]; then rm "$state/$name"; fi
		fi
		;;
	on)
		if [ "$exe" = manual ]; then
			desktop "$name"
		else
			optional "$name" "$exe"
			if [ "$action" != status ]; then
				case "$name" in
				helix) seed "$here/helix.toml" "$HOME/.config/helix/config.toml" Helix ;;
				neovim)
					if [ ! -e "$HOME/.config/nvim/init.vim" ]; then seed "$here/init.lua" "$HOME/.config/nvim/init.lua" Neovim; fi
					;;
				esac
			fi
		fi
		;;
	esac
done <<<"$plan"
note "Home Manager: $(awk '$1=="core" {printf "%s%s",sep,$2; sep=" "}' <<<"$plan")"
if [ "$action" = status ]; then
	note "Would add $pending · Present $present · Skipped $skipped · Manual action $manual"
else
	note "Installed $installed · Present $present · Skipped $skipped · Manual action $manual"
fi
if [ "$action" != status ]; then
	report="$(mktemp "$state/../setup-report.XXXXXX")"
	printf '{"preset":"locked-down","groups":["nix"],"installed":%d,"present":%d,"skipped":%d,"manual":%d}\n' \
		"$installed" "$present" "$skipped" "$manual" >"$report"
	mv -f "$report" "$state/../setup-report.json"
	note "Verified Locked-Down Mode"
fi

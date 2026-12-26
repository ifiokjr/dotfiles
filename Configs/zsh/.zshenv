# Debug: capture earliest start time (zero-cost when DOTFILES_DEBUG unset)
[[ -n "${DOTFILES_DEBUG:-}" ]] && zmodload zsh/datetime && _zsh_earliest_ns=$EPOCHREALTIME

# zshenv runs for every zsh shell, so everything below is guarded: a missing
# tool must not print an error into every agent and script shell.
[[ -d "$HOME/.foundry/bin" ]] && export PATH="$PATH:$HOME/.foundry/bin"
[[ -f "$HOME/.cargo/env" ]] && . "$HOME/.cargo/env"

# mr boxington (mbx): every Rust build goes through the shared build cache.
# Put the shim ahead of rustup's ~/.cargo/bin and the nix profile's cargo for
# every zsh shell, including the non-interactive ones agents and scripts use.
# Remove any inherited copy before prepending so a shim that starts later on
# PATH is promoted and nested shells never accumulate duplicate entries. On
# macOS the shim lives under Application Support; Linux uses XDG data. The
# checks are guarded, so a machine without mbx sees no error and no change.
_mbx_shim=""
for _mbx_candidate in \
	"$HOME/Library/Application Support/mbx/bin" \
	"${XDG_DATA_HOME:-$HOME/.local/share}/mbx/bin" \
	"$HOME/.local/share/mbx/bin"; do
	if [ -x "$_mbx_candidate/cargo" ]; then
		_mbx_shim="$_mbx_candidate"
		break
	fi
done
if [ -n "$_mbx_shim" ]; then
	_mbx_path=("$_mbx_shim" ${path:#"$_mbx_shim"})
	path=("${_mbx_path[@]}")
	unset _mbx_path
fi
unset _mbx_candidate _mbx_shim

# LeptosKit: home-manager creates the shim and owns the Nix package it points
# at. Promote the shim ahead of rustup's ~/.cargo/bin, where a stale
# `cargo install` copy would otherwise win, and remove any inherited copy so
# a shim that already appears later on PATH cannot leave a duplicate.
_lk_shim="$HOME/.local/share/leptoskit/bin"
if [ -x "$_lk_shim/lk" ]; then
	_lk_path=("$_lk_shim" ${path:#"$_lk_shim"})
	path=("${_lk_path[@]}")
	unset _lk_path
fi
unset _lk_shim

# Android SDK: agents build and test Android apps from non-interactive shells,
# which never read .zshrc (and so never reach env.sh).
[[ -f "$HOME/.config/shell/android.sh" ]] && . "$HOME/.config/shell/android.sh"

# Vite+ bin (https://viteplus.dev)
[[ -f "$HOME/.vite-plus/env" ]] && . "$HOME/.vite-plus/env"

#!/usr/bin/env bash
set -euo pipefail

DOTFILES_ROOT="$(cd "$(pwd)/../.." && pwd)"

# Codex previously exported a private copy of Computer Use into the shared skill
# directory. Move that copy aside once so Tuckr can install the managed bridge.
migrate_computer_use() {
	local managed_skill_dir="$DOTFILES_ROOT/Configs/agents/.agents/skills/computer-use"
	local deployed_skill_dir="$HOME/.agents/skills/computer-use"
	local backup_skill_dir="$HOME/.agents/computer-use-codex-export"

	if [ ! -d "$managed_skill_dir" ] || [ ! -d "$deployed_skill_dir" ]; then
		return 0
	fi

	if [ -L "$deployed_skill_dir" ] || [ -L "$deployed_skill_dir/SKILL.md" ]; then
		return 0
	fi

	if [ ! -d "$deployed_skill_dir/Codex Computer Use.app" ] || [ ! -f "$deployed_skill_dir/mcp.json" ]; then
		echo "Refusing to replace an unrecognized computer-use skill at $deployed_skill_dir" >&2
		return 1
	fi

	if [ -e "$backup_skill_dir" ]; then
		echo "Cannot migrate the Codex computer-use export because $backup_skill_dir already exists" >&2
		return 1
	fi

	mv "$deployed_skill_dir" "$backup_skill_dir"
	echo "Moved the previous Codex computer-use export to $backup_skill_dir"
}

# ---------------------------------------------------------------------------
# Migrate the skills-CLI copy of monochange to the dotfiles-managed skill
# ---------------------------------------------------------------------------
# `skills add -g` installed monochange as a real directory with copied files.
# Tuckr deploys managed skills as per-file symlinks and cannot overlay that
# copy, so move it aside once when it is not already managed.
migrate_monochange() {
	local managed_monochange_dir="$DOTFILES_ROOT/Configs/agents/.agents/skills/monochange"
	local deployed_monochange_dir="$HOME/.agents/skills/monochange"
	local backup_monochange_dir="$HOME/.agents/monochange-skills-cli-export"

	if [ ! -d "$managed_monochange_dir" ] || [ ! -d "$deployed_monochange_dir" ]; then
		return 0
	fi

	if [ -L "$deployed_monochange_dir" ] || [ -L "$deployed_monochange_dir/SKILL.md" ]; then
		return 0
	fi

	if [ -e "$backup_monochange_dir" ]; then
		echo "Cannot migrate the monochange skills-CLI copy because $backup_monochange_dir already exists" >&2
		return 1
	fi

	mv "$deployed_monochange_dir" "$backup_monochange_dir"
	echo "Moved the previous monochange skills-CLI copy to $backup_monochange_dir"
}

# ---------------------------------------------------------------------------
# Remove the superseded OpenCode config symlink
# ---------------------------------------------------------------------------
# The OpenCode config moved from config.json to opencode.json, because OpenCode
# silently ignores config.json and ran with default permissions the whole time.
# Tuckr only manages the files present in the group, so after the rename the old
# symlink stays behind as a dangling link into the checkout. OpenCode ignores it
# the same way it ignored the real file, so this is tidiness rather than a fix,
# but a broken symlink in a config directory is a trap for whatever reads it
# next.
#
# Tuckr points links at its own location (`~/Library/Application Support/dotfiles`
# on macOS, `~/.config/dotfiles` on Linux/BSD), which is not necessarily this
# checkout, so matching on a root would miss the real link. Match on the target's
# suffix instead: only a link to the file this group used to deploy is removed.
# A real config.json belongs to the user and is left alone.
remove_stale_opencode_config() {
	local deployed_config="$HOME/.config/opencode/config.json"
	local suffix="/Configs/agents/.config/opencode/config.json"
	local target

	if [ ! -L "$deployed_config" ]; then
		return 0
	fi

	target="$(readlink "$deployed_config")"

	# Strip a known suffix; an unchanged string means the link points elsewhere.
	if [ "${target%"$suffix"}" != "$target" ]; then
		rm -f "$deployed_config"
		echo "Removed the superseded OpenCode config.json symlink"
	fi
}

# ---------------------------------------------------------------------------
# Remove superseded ZCode config symlinks
# ---------------------------------------------------------------------------
# The ZCode harness support was removed from the repo, so Tuckr no longer knows
# about these files and leaves the deployed symlinks behind as dangling links
# into the checkout. Remove only those exact links when their target still
# points into the deleted ZCode config group, then prune directories that are
# empty. Real files and links to anything else belong to the user and stay.
remove_stale_zcode_config() {
	local deployed_root="$HOME/.zcode"
	local agents_dir="$deployed_root/agents"
	local deployed_link
	local target

	for deployed_link in \
		"$deployed_root/AGENTS.md" \
		"$agents_dir/deep-auditor.md" \
		"$agents_dir/performance-auditor.md" \
		"$agents_dir/security-auditor.md"; do
		[ -L "$deployed_link" ] || continue
		target="$(readlink "$deployed_link")"
		case "$target" in
		*/Configs/agents/.zcode/*)
			rm -f "$deployed_link"
			echo "Removed stale ZCode config symlink: $deployed_link"
			;;
		esac
	done

	# Ignore failures: a non-empty or user-owned directory is left untouched.
	rmdir "$agents_dir" 2>/dev/null || true
	rmdir "$deployed_root" 2>/dev/null || true
}

migrate_computer_use
migrate_monochange
remove_stale_opencode_config
remove_stale_zcode_config

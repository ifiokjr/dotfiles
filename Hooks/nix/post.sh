#!/usr/bin/env bash
set -euo pipefail

# Dispatch before workstation PATH setup, privilege checks or token handling.
if [ -e "$HOME/.config/dotfiles-local/machine.nix" ] || [ -L "$HOME/.config/dotfiles-local/machine.nix" ] || [ -d "$HOME/.local/state/dotfiles/locked-down" ]; then
	root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
	exec "$root/lib/locked-down/run.sh" rebuild
fi

# Rebuild system configuration after nix config changes.
# This hook inlines the rebuild logic in bash so it does not depend on nushell
# (which may have been removed from the nix profile moments before).
echo "==> Rebuilding system configuration..."

# Source nix environment if available (needed when hook runs in a fresh shell,
# e.g. during setup where the parent process has nix in PATH but child doesn't)
if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then
	# shellcheck disable=SC1091
	. /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh
fi

# Also add user nix profile to PATH (for nix profile-installed tools like nu)
if [ -d "$HOME/.nix-profile/bin" ]; then
	export PATH="$HOME/.nix-profile/bin:$PATH"
fi

# Add ~/.local/bin to PATH (for generate-machine-config, pnpm:global:sync, etc.
# deployed by the scripts group which is deployed before nix)
if [ -d "$HOME/.local/bin" ]; then
	export PATH="$HOME/.local/bin:$PATH"
fi

# setup may run before the user's shell has loaded Nix. Put known Nix/Darwin
# profile locations ahead of the inherited PATH so nh can find nix during
# first-time bootstrap and partially-activated states.
PROFILE_USER="${USER:-$(whoami)}"
for p in \
	"/nix/var/nix/profiles/default/bin" \
	"/run/current-system/sw/bin" \
	"/etc/profiles/per-user/${PROFILE_USER}/bin" \
	"$HOME/.nix-profile/bin" \
	"$HOME/.local/state/nix/profiles/home-manager/home-path/bin" \
	"$HOME/.local/bin" \
	"/usr/local/bin" \
	"/usr/bin" \
	"/bin" \
	"/usr/sbin" \
	"/sbin"; do
	if [ -d "$p" ]; then
		export PATH="$p:$PATH"
	fi
done

if ! command -v nix >/dev/null 2>&1; then
	echo "ERROR: nix not found after bootstrapping PATH" >&2
	echo "Expected /nix/var/nix/profiles/default/bin/nix or /run/current-system/sw/bin/nix" >&2
	exit 1
fi

SUDO_KEEPALIVE_PID=""
SUDO_SESSION_READY=false

ensure_darwin_sudo_session() {
	if [[ "$OSTYPE" != "darwin"* ]]; then
		return
	fi
	if [ "$SUDO_SESSION_READY" = true ]; then
		return
	fi

	# Passwordless sudo (unattendedSudo) cannot be validated with `sudo -v` in
	# a non-interactive shell: sudo insists on a TTY even for NOPASSWD entries.
	# A real command check proves the credential works without prompting.
	if sudo -n true 2> /dev/null; then
		SUDO_SESSION_READY=true
		return
	fi

	echo "==> Preparing sudo session for nix-darwin..."
	sudo -v

	local sudoers_extra="/etc/sudoers.d/10-nix-darwin-extra-config"
	if [ ! -f "$sudoers_extra" ] || ! sudo grep -q "timestamp_type=global" "$sudoers_extra" 2>/dev/null; then
		echo "==> Bootstrapping global sudo timestamps..."
		# Validate with visudo and install atomically: a malformed fragment
		# appended directly to /etc/sudoers.d can lock out sudo entirely.
		local sudoers_tmp
		sudoers_tmp="$(mktemp)"
		printf '%s\n' 'Defaults timestamp_type=global' 'Defaults timestamp_timeout=15' >"$sudoers_tmp"
		if sudo visudo -cf "$sudoers_tmp" >/dev/null 2>&1; then
			sudo install -m 0440 -o root -g root "$sudoers_tmp" "$sudoers_extra"
			echo "Added timestamp_type=global and timestamp_timeout=15 to sudoers"
		else
			echo "Warning: sudoers fragment failed visudo validation; not installed"
		fi
		rm -f "$sudoers_tmp"
	fi

	# Refresh the sudo ticket after any sudoers changes so Homebrew subprocesses
	# spawned from nix-darwin can reuse the cached credentials across process trees.
	sudo -v
	SUDO_SESSION_READY=true
}

start_darwin_sudo_keepalive() {
	if [[ "$OSTYPE" != "darwin"* ]]; then
		return
	fi

	ensure_darwin_sudo_session

	if [ -n "$SUDO_KEEPALIVE_PID" ] && kill -0 "$SUDO_KEEPALIVE_PID" 2>/dev/null; then
		return
	fi

	(
		while true; do
			sudo -n true >/dev/null 2>&1 || exit
			sleep 30
		done
	) &
	SUDO_KEEPALIVE_PID=$!
	echo "==> Started sudo keepalive (pid $SUDO_KEEPALIVE_PID)"
}

# shellcheck disable=SC2329
# Invoked indirectly via trap.
stop_darwin_sudo_keepalive() {
	if [ -n "$SUDO_KEEPALIVE_PID" ] && kill -0 "$SUDO_KEEPALIVE_PID" 2>/dev/null; then
		kill "$SUDO_KEEPALIVE_PID" 2>/dev/null || true
		wait "$SUDO_KEEPALIVE_PID" 2>/dev/null || true
		echo "==> Stopped sudo keepalive"
	fi
}

trap stop_darwin_sudo_keepalive EXIT

backup_for_nix_darwin() {
	local f="$1"
	local target
	if [ -f "$f" ] && [ ! -L "$f" ]; then
		target="${f}.before-nix-darwin"
		if sudo test -e "$target"; then
			target="${target}.$(date +%Y%m%d%H%M%S)"
		fi
		echo "Renaming $f → $target"
		sudo mv "$f" "$target"
	fi
}

# nix-darwin activation refuses to overwrite /etc files it doesn't manage.
# Rename any conflicting files so the first nh darwin switch succeeds.
# This includes sudoers.d files we bootstrap for global sudo timestamps —
# nix-darwin manages that file via security.sudo.extraConfig and will
# recreate it during activation.
if [[ "$OSTYPE" == "darwin"* ]]; then
	ensure_darwin_sudo_session
	start_darwin_sudo_keepalive
	for f in /etc/zshenv /etc/zshrc /etc/bashrc /etc/zprofile /etc/sudoers.d/10-nix-darwin-extra-config; do
		backup_for_nix_darwin "$f"
	done
fi

# ---------------------------------------------------------------------------
# Resolve paths
# ---------------------------------------------------------------------------
# Two directories matter:
#   NIX_LINK_DIR  = ~/.config/nix (where machine.nix and nix.conf live)
#   NIX_FLAKE_DIR = resolved repo path (for --flake, so nix finds git root)
#
# ~/.config/nix may be a real directory (created for nix.conf before tuckr)
# with tuckr-created file-level symlinks inside. We follow the flake.nix
# symlink to find the actual git repo directory for flake evaluation.
NIX_LINK_DIR="$HOME/.config/nix"

resolve_flake_dir() {
	# Case 1: flake.nix is a symlink (tuckr file-level symlink)
	if [ -L "$NIX_LINK_DIR/flake.nix" ]; then
		local target target_dir
		target="$(readlink "$NIX_LINK_DIR/flake.nix")"
		target_dir="$(dirname "$target")"
		if [[ "$target_dir" = /* ]]; then
			(cd "$target_dir" && pwd -P)
		else
			(cd "$NIX_LINK_DIR/$target_dir" && pwd -P)
		fi
		return
	fi

	# Case 2: ~/.config/nix itself is a symlink (tuckr dir-level symlink)
	if [ -L "$NIX_LINK_DIR" ]; then
		(cd "$NIX_LINK_DIR" && pwd -P)
		return
	fi

	# Case 3: real directory, no symlinks — use as-is
	echo "$NIX_LINK_DIR"
}

NIX_FLAKE_DIR="$(resolve_flake_dir)"
echo "Nix link directory: $NIX_LINK_DIR"
# The flake dir is derived from a symlink target under $HOME and is
# interpolated into single-quoted command strings below; refuse values
# containing characters that could break out of that quoting.
if printf '%s' "$NIX_FLAKE_DIR" | grep -qE "[\"'\\\\\`\$;(){}<>|&]"; then
	echo "ERROR: resolved flake directory '$NIX_FLAKE_DIR' contains shell metacharacters; refusing to rebuild"
	exit 1
fi
echo "Nix flake directory: $NIX_FLAKE_DIR"

MACHINE_NIX="$NIX_LINK_DIR/machine.nix"
SETUP_LITE_MODE="${SETUP_LITE:-false}"

# ---------------------------------------------------------------------------
# Configure GitHub access token for nix (avoids API rate limits)
# ---------------------------------------------------------------------------
# Primary: NIX_GITHUB_TOKEN from Monosecret (1Password-backed).
# Fallback: GITHUB_TOKEN from the environment (e.g. CI, manual export).
NIX_GH_TOKEN=""
MONOSECRET_FILE="$HOME/monosecret.toml"
if command -v monosecret >/dev/null 2>&1 && [ -f "$MONOSECRET_FILE" ]; then
	NIX_GH_TOKEN=$(monosecret -f "$MONOSECRET_FILE" --reason "configure nix GitHub access token" get NIX_GITHUB_TOKEN 2>/dev/null) || NIX_GH_TOKEN=""
	if [ -z "$NIX_GH_TOKEN" ]; then
		echo "Warning: Failed to resolve NIX_GITHUB_TOKEN from Monosecret"
		echo "  Reason: monosecret get returned empty (1Password may be unreachable or token not configured)"
	fi
fi
if [ -z "$NIX_GH_TOKEN" ] && [ -n "${GITHUB_TOKEN:-}" ]; then
	NIX_GH_TOKEN="$GITHUB_TOKEN"
	echo "Using GITHUB_TOKEN from environment as fallback for nix access-tokens"
fi
if [ -n "$NIX_GH_TOKEN" ]; then
	USER_NIX_CONF="$NIX_LINK_DIR/nix.conf"
	mkdir -p "$NIX_LINK_DIR"
	if [ ! -f "$USER_NIX_CONF" ] || ! grep -q "access-tokens" "$USER_NIX_CONF"; then
		# Subshell (never a { } block): umask 177 keeps the live token out of
		# group/world-readable nix.conf, but a brace group would leak it into
		# the rest of this script — the home-manager activation below would
		# then run mkdir -p with no execute bit on intermediate directories
		# and fail with EACCES.
		( umask 177; echo "access-tokens = github.com=$NIX_GH_TOKEN" >>"$USER_NIX_CONF" )
		echo "Configured GitHub access token in user nix.conf"
	fi
	# Also configure in system nix.conf so sudo operations (nh darwin switch) can
	# access the token. sudo changes the user context, so the user nix.conf isn't read.
	# The write runs under root's restrictive umask for the same reason as above.
	if [ -d /etc/nix ] && ! sudo grep -q "access-tokens" /etc/nix/nix.conf 2>/dev/null; then
		printf 'access-tokens = github.com=%s\n' "$NIX_GH_TOKEN" | sudo sh -c 'umask 177; cat >>/etc/nix/nix.conf'
		echo "Configured GitHub access token in system nix.conf"
	fi
else
	echo "Warning: No GitHub token available for nix access-tokens"
	echo "  Set NIX_GITHUB_TOKEN in monosecret.toml or export GITHUB_TOKEN to avoid API rate limits."
	echo "  See: https://devenv.sh/getting-started/#2-install-devenv"
fi

# ---------------------------------------------------------------------------
# Generate machine.nix if missing
# ---------------------------------------------------------------------------

# Reduce a name to a valid single-label hostname: lowercase, spaces and
# common punctuation collapsed into hyphens, leading/trailing hyphens trimmed.
sanitize_hostname() {
	local name
	name="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
	name="$(printf '%s' "$name" | sed -E 's/[[:space:]]+/-/g')"
	name="$(printf '%s' "$name" | sed -E "s/['’\"._]+/-/g")"
	name="$(printf '%s' "$name" | sed -E 's/-+/-/g; s/^-+//; s/-+$//')"
	printf '%s' "$name"
}

if [ ! -f "$MACHINE_NIX" ]; then
	echo "machine.nix not found at: $MACHINE_NIX"
	echo "Auto-generating machine configuration..."

	USERNAME="${USER:-$(whoami)}"

	# Detect architecture (normalize arm64 → aarch64)
	RAW_ARCH="$(uname -m)"
	case "$RAW_ARCH" in
	arm64 | aarch64) ARCH="aarch64" ;;
	x86_64) ARCH="x86_64" ;;
	*) echo "Unsupported architecture: $RAW_ARCH" && exit 1 ;;
	esac

	# Detect OS
	RAW_OS="$(uname -s)"
	case "$RAW_OS" in
	Darwin) NIX_OS="darwin" ;;
	*) NIX_OS="linux" ;;
	esac

	SYSTEM="${ARCH}-${NIX_OS}"

	# Seed the hostname from the account name (fleet convention: machine-named
	# accounts, e.g. mini01). The nix-darwin activation enforces
	# ComputerName/HostName from this value on every rebuild, so Setup Assistant
	# defaults like "mini01’s Mac mini" or DHCP names like "192" are corrected
	# automatically. Edit machine.nix if you want a different name.
	HOSTNAME="$(sanitize_hostname "${USERNAME}")"

	mkdir -p "$NIX_LINK_DIR"
	MACHINE_BOOL_BLOCKS=""
	if [ "$SETUP_LITE_MODE" = "true" ]; then
		MACHINE_BOOL_BLOCKS+=$'\n  # Lite profile (CLI-focused, skips GUI-heavy applications)\n  lite = true;'
	fi
	if [ "$SETUP_DESKTOP" = "true" ]; then
		MACHINE_BOOL_BLOCKS+=$'\n  # Desktop machine — enables podman/launchd desktop integration\n  isDesktop = true;'
	fi
	if [ "$SETUP_ALWAYS_ON" = "true" ]; then
		MACHINE_BOOL_BLOCKS+=$'\n  # Always-on — never sleeps, screensaver locks automatically\n  alwaysOn = true;'
	fi
	cat >"$MACHINE_NIX" <<-ENDMACHINE
		# Machine-specific configuration
		# Auto-generated by nix post-hook
		# This file is gitignored and will not be committed
		{
		  # Your username on this machine
		  username = "$USERNAME";

		  # System architecture
		  system = "$SYSTEM";

		  # Machine hostname
		  hostname = "$HOSTNAME";
		${MACHINE_BOOL_BLOCKS}
		  # Optional: passwordless sudo for unattended administration over SSH on
		  # headless fleet machines. Left off because it lets any code running as
		  # this user escalate to root without a password; enable on machines you
		  # administer unattended with 'dot machine set-unattended-sudo on'.
		  # unattendedSudo = false;
		}
	ENDMACHINE

	echo "Created machine.nix  Username=$USERNAME  System=$SYSTEM  Hostname=$HOSTNAME  Lite=$SETUP_LITE_MODE  Desktop=${SETUP_DESKTOP:-false}  AlwaysOn=${SETUP_ALWAYS_ON:-false}"
fi

# Apply setup-requested machine profile flags (idempotent, works on generated
# and pre-existing machine.nix files).
set_machine_nix_bool() {
	local field="$1"
	local value="$2"
	local tmp
	tmp="$(mktemp)"

	if grep -Eq "^[[:space:]]*${field}[[:space:]]*=" "$MACHINE_NIX"; then
		sed -E "s/^[[:space:]]*${field}[[:space:]]*=.*/  ${field} = ${value};/" "$MACHINE_NIX" >"$tmp"
	else
		awk -v field="${field}" -v value="${value}" '
			/^[[:space:]]*}[[:space:]]*$/ && !inserted {
				print ""
				print "  " field " = " value ";"
				inserted = 1
			}
			{ print }
		' "$MACHINE_NIX" >"$tmp"
	fi

	mv "$tmp" "$MACHINE_NIX"
	echo "Updated machine.nix: set ${field} = ${value}"
}

if [ "$SETUP_LITE_MODE" = "true" ]; then
	set_machine_nix_bool lite true
fi

if [ "${SETUP_DESKTOP:-false}" = "true" ]; then
	set_machine_nix_bool isDesktop true
fi

if [ "${SETUP_ALWAYS_ON:-false}" = "true" ]; then
	set_machine_nix_bool alwaysOn true
fi

# ---------------------------------------------------------------------------
# Parse machine.nix — extract username and system via grep/sed
# ---------------------------------------------------------------------------
CFG_USERNAME="$(grep 'username = ' "$MACHINE_NIX" | sed 's/.*"\([^"]*\)".*/\1/')"
CFG_SYSTEM="$(grep 'system = ' "$MACHINE_NIX" | sed 's/.*"\([^"]*\)".*/\1/')"
CFG_LITE="false"
if grep -Eq '^[[:space:]]*lite[[:space:]]*=[[:space:]]*true;' "$MACHINE_NIX"; then
	CFG_LITE="true"
fi

if [ -z "$CFG_USERNAME" ] || [ -z "$CFG_SYSTEM" ]; then
	echo "ERROR: Failed to read username or system from machine.nix"
	exit 1
fi

# Both values are interpolated into the rebuild command strings below (and the
# username also names the home-manager configuration), so anything outside
# these strict shapes aborts the rebuild: a quote planted in machine.nix would
# otherwise break out of the single-quoted contexts in those strings, which run
# under sudo on root-only-Nix Linux.
if ! printf '%s' "$CFG_USERNAME" | grep -Eq '^[a-z_][a-z0-9_-]{0,31}$'; then
	echo "ERROR: machine.nix username '$CFG_USERNAME' contains unexpected characters (expected a lowercase unix account name)"
	exit 1
fi
if ! printf '%s' "$CFG_SYSTEM" | grep -Eq '^(aarch64|x86_64)-(darwin|linux)$'; then
	echo "ERROR: machine.nix system '$CFG_SYSTEM' is not a supported nix platform string"
	exit 1
fi

echo "Configuration:  Username=$CFG_USERNAME  System=$CFG_SYSTEM  Lite=$CFG_LITE"

# ---------------------------------------------------------------------------
# Validate the account home matches the machine.nix username
# ---------------------------------------------------------------------------
# home-manager resolves the user's home to /Users/<username> (macOS) or
# /home/<username> (Linux) and aborts activation with a cryptic error when the
# real home directory differs (e.g. macOS created an account named "minione"
# with home "/Users/mini01"). Fail fast with actionable guidance instead.
if uname -s | grep -q '^Darwin$'; then
	EXPECTED_HOME="/Users/$CFG_USERNAME"
else
	EXPECTED_HOME="/home/$CFG_USERNAME"
fi
if [ "$HOME" != "$EXPECTED_HOME" ]; then
	echo "ERROR: Home directory mismatch: HOME=$HOME but machine.nix username is $CFG_USERNAME (expected home: $EXPECTED_HOME)"
	echo "  home-manager requires the account's short name and home directory to match."
	echo "  Fix: recreate the macOS account so the username and home directory match"
	echo "  (System Settings → Users & Groups → add a new administrator, e.g. ifiokjr),"
	echo "  then re-run setup from that account. Alternatively rename the home directory"
	echo "  and update the account's NFSHomeDirectory to /Users/$CFG_USERNAME."
	exit 1
fi

# ---------------------------------------------------------------------------
# Fast CI path
# ---------------------------------------------------------------------------
# The Docker integration test deploys the full Nix configuration and needs
# machine.nix, but rebuilding home-manager inside the container takes 1-2 hours
# when the FlakeHub cache is unavailable. Full rebuilds remain the local
# `docker build` path and every real machine's `dot rebuild`.
if [ "${DOTFILES_CI_FAST:-0}" = "1" ]; then
	echo "==> DOTFILES_CI_FAST=1: deployed Nix config and machine.nix; skipping the rebuild"
	exit 0
fi

# ---------------------------------------------------------------------------
# Detect root-only nix (Docker/containers without systemd)
# ---------------------------------------------------------------------------
ROOT_ONLY_NIX=false
if [ ! -d "/run/systemd/system" ] && [ ! -S "/nix/var/nix/daemon-socket/socket" ] && [ "$(id -u)" != "0" ]; then
	ROOT_ONLY_NIX=true
fi

SUDO_PREFIX=""
if [ "$ROOT_ONLY_NIX" = true ]; then
	SUDO_PREFIX="sudo"
fi

# ---------------------------------------------------------------------------
# Rebuild
# ---------------------------------------------------------------------------
REBUILD_EXIT=0

if [[ "$OSTYPE" == "darwin"* ]]; then
	ensure_darwin_sudo_session
	start_darwin_sudo_keepalive

	# Back up /etc/shells before nix-darwin takes ownership.
	# If a previous backup exists from an earlier failed setup, use a timestamped
	# backup name so the current regular file still gets moved out of the way.
	# Once nix-darwin owns /etc/shells it is a symlink, which this intentionally skips.
	if [ -f /etc/shells ] && [ ! -L /etc/shells ]; then
		target="/etc/shells.before-nix-darwin"
		if sudo test -e "$target"; then
			target="${target}.$(date +%Y%m%d%H%M%S)"
		fi
		echo "==> Backing up /etc/shells to $target"
		sudo mv /etc/shells "$target"
	fi

	# Build nh darwin command (with nix run fallback for first-time setup)
	if command -v nh &>/dev/null; then
		DARWIN_CMD="nh darwin switch '${NIX_FLAKE_DIR}' -H default --impure --verbose"
	else
		echo "nh not found, using nix run nixpkgs#nh for first-time setup..."
		DARWIN_CMD="nix run nixpkgs#nh -- darwin switch '${NIX_FLAKE_DIR}' -H default --impure --verbose"
	fi

	REBUILD_CMD="ulimit -n 10240 && NIX_USER_CONFIG_DIR='${NIX_LINK_DIR}' ${DARWIN_CMD}"
	# Time the rebuild so we can report how long it took.
	REBUILD_START=$(date +%s)
	echo "==> Starting nix-darwin rebuild (may prompt for sudo)..."
	bash -c "$REBUILD_CMD" || REBUILD_EXIT=$?
	REBUILD_ELAPSED=$(($(date +%s) - REBUILD_START))
	if [ "$REBUILD_EXIT" -ne 0 ]; then
		echo "==> nix-darwin rebuild FAILED after ${REBUILD_ELAPSED}s (exit $REBUILD_EXIT), continuing with post-rebuild steps..."
	else
		echo "==> nix-darwin rebuild SUCCEEDED after ${REBUILD_ELAPSED}s! (darwin + home-manager)"
	fi
else
	# Linux: build and activate the standalone home-manager configuration directly.
	# This avoids first-time bootstrap failures from nh's configuration lookup while
	# still using the same activation package generated by the flake.
	HM_CONFIGURATION="${CFG_USERNAME}@${CFG_SYSTEM}"
	HM_PROFILE_LINK="${HOME}/.local/state/nix/profiles/home-manager"
	HM_CMD="nix build '${NIX_FLAKE_DIR}#homeConfigurations.${HM_CONFIGURATION}.activationPackage' --impure --out-link '${HM_PROFILE_LINK}' && '${HM_PROFILE_LINK}/activate'"

	REBUILD_CMD="${SUDO_PREFIX} USER=${CFG_USERNAME} HOME=${HOME} NIX_USER_CONFIG_DIR='${NIX_LINK_DIR}' ${HM_CMD}"
	# Time the rebuild so we can report how long it took.
	REBUILD_START=$(date +%s)
	echo "==> Starting home-manager activation..."
	bash -c "$REBUILD_CMD" || REBUILD_EXIT=$?
	REBUILD_ELAPSED=$(($(date +%s) - REBUILD_START))
	if [ "$REBUILD_EXIT" -ne 0 ]; then
		echo "==> home-manager activation FAILED after ${REBUILD_ELAPSED}s (exit $REBUILD_EXIT), continuing with post-rebuild steps..."
	else
		echo "==> home-manager activation SUCCEEDED after ${REBUILD_ELAPSED}s!"
	fi
fi

# ---------------------------------------------------------------------------
# Post-rebuild: add profile paths so newly installed tools are found
# ---------------------------------------------------------------------------
echo "==> Post-rebuild: adding profile paths to PATH..."
for p in \
	"/etc/profiles/per-user/${USER:-$(whoami)}/bin" \
	"$HOME/.local/state/nix/profiles/home-manager/home-path/bin" \
	"/run/current-system/sw/bin"; do
	if [ -d "$p" ]; then
		export PATH="$p:$PATH"
	fi
done

# ---------------------------------------------------------------------------
# Explicitly reconcile managed pnpm globals after a successful rebuild so
# global CLI tools are installed even when activation hooks were best-effort.
# ---------------------------------------------------------------------------
echo "==> Post-rebuild: syncing pnpm global packages..."
if [ "$REBUILD_EXIT" -eq 0 ]; then
	PNPM_SYNC_SCRIPT="$HOME/.local/bin/pnpm:global:sync"
	if [ ! -x "$PNPM_SYNC_SCRIPT" ]; then
		THIS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
		FALLBACK_SYNC_SCRIPT="$(cd "$THIS_DIR/../.." && pwd -P)/Configs/scripts/.local/bin/pnpm:global:sync"
		if [ -x "$FALLBACK_SYNC_SCRIPT" ]; then
			PNPM_SYNC_SCRIPT="$FALLBACK_SYNC_SCRIPT"
		fi
	fi

	if [ -x "$PNPM_SYNC_SCRIPT" ]; then
		SYNC_ARGS=()
		if [ "$CFG_LITE" = "true" ]; then
			echo "Lite mode enabled; running pnpm global sync in best-effort mode"
			SYNC_ARGS+=(--no-fail)
		fi

		echo "==> Syncing managed pnpm global packages..."
		if ! "$PNPM_SYNC_SCRIPT" "${SYNC_ARGS[@]}"; then
			echo "==> ERROR: managed pnpm global package sync failed"
			REBUILD_EXIT=1
		fi
	else
		echo "==> ERROR: pnpm:global:sync not found after rebuild"
		REBUILD_EXIT=1
	fi
fi

# After rebuild, make home-manager packages available to subsequent CI steps.
if [ -n "${GITHUB_ACTIONS:-}" ] && [ -n "${GITHUB_PATH:-}" ]; then
	# Add all profile paths that may contain tools
	for p in \
		"$HOME/.local/state/nix/profiles/home-manager/home-path/bin" \
		"/etc/profiles/per-user/${USER:-$(whoami)}/bin" \
		"/run/current-system/sw/bin"; do
		if [ -d "$p" ]; then
			echo "$p" >>"$GITHUB_PATH"
			echo "Added to GITHUB_PATH: $p"
		fi
	done

	# Also source hm-session-vars.sh if available (sets HOME_MANAGER_VARS, etc.)
	# Temporarily disable nounset — the script references variables that may be unset.
	HM_VARS="$HOME/.nix-profile/etc/profile.d/hm-session-vars.sh"
	if [ -f "$HM_VARS" ]; then
		set +u
		# shellcheck disable=SC1090
		. "$HM_VARS"
		set -u
	fi
fi

# ---------------------------------------------------------------------------
# Compile the dotfiles CLI binary after the rebuild.
# This ensures 'dotfiles' and 'dot' are always in sync with the source.
# ---------------------------------------------------------------------------
DOTFILES_REPO_DIR="${DOTFILES_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)}"
CLI_DIR="$DOTFILES_REPO_DIR/cli"
DOTFILES_BIN="$HOME/.local/bin/dotfiles"

# Refresh after a successful rebuild, and also install when the binary is
# missing: a failed pnpm sync (or any non-rebuild failure) must not leave a
# fresh machine without 'dot'.
if [ ! -x "$DOTFILES_BIN" ] || [ "$REBUILD_EXIT" -eq 0 ]; then
	if [ -d "$CLI_DIR" ] && [ -f "$CLI_DIR/cli.ts" ]; then
		if command -v bun >/dev/null 2>&1; then
			echo "==> Compiling dotfiles CLI..."
			if (cd "$CLI_DIR" && bun scripts/compile.ts --output "$DOTFILES_BIN" --quiet); then
				echo "    dotfiles CLI compiled successfully"

				# Create/update the dot symlink
				DOT_BIN="$HOME/.local/bin/dot"
				ln -sf "$DOTFILES_BIN" "$DOT_BIN"

				# Verify it works
				if "$DOTFILES_BIN" version >/dev/null 2>&1; then
					echo "    dotfiles v$("$DOTFILES_BIN" version 2>/dev/null | head -1) installed at $DOTFILES_BIN"
				else
					echo "    WARNING: dotfiles binary compiled but does not run"
					REBUILD_EXIT=1
				fi
			else
				echo "    WARNING: dotfiles CLI compilation failed (non-fatal)"
			fi
		else
			echo "    Skipping dotfiles CLI compilation (bun not found)"
		fi
	else
		echo "    Skipping dotfiles CLI compilation (no cli/ directory found)"
	fi
fi

# ---------------------------------------------------------------------------
# Join the tailnet automatically when a pre-auth key is supplied
# ---------------------------------------------------------------------------
# Set TAILSCALE_AUTHKEY (a reusable pre-auth key from the Tailscale admin
# console) in the bootstrap environment so headless machines join the tailnet
# unattended, with Tailscale SSH enabled:
#   curl -fsSL <setup-url> | TAILSCALE_AUTHKEY=tskey-auth-... bash -s -- ...
if [ -n "${TAILSCALE_AUTHKEY:-}" ] && [ "$REBUILD_EXIT" -eq 0 ]; then
	if ! command -v tailscale >/dev/null 2>&1; then
		echo "    Warning: TAILSCALE_AUTHKEY set but tailscale was not installed by the rebuild"
	else
		# Resolve the absolute path while the user PATH is still available:
		# sudo's secure_path (darwin.nix) only covers root-owned bin dirs, and
		# the tailscale CLI is a home-manager package in the per-user profile.
		TS_BIN="$(command -v tailscale)"
		if sudo "$TS_BIN" status >/dev/null 2>&1; then
			echo "    Tailscale already connected"
		else
			echo "==> Joining the tailnet with a pre-auth key (Tailscale SSH enabled)..."
			# The key travels via environment, not argv: `ps` exposes argument
			# lists to every local user for the lifetime of the call, while a
			# root process environment is not readable that way.
			if sudo env TAILSCALE_AUTHKEY="$TAILSCALE_AUTHKEY" "$TS_BIN" up --ssh >/dev/null 2>&1; then
				echo "    Joined the tailnet"
			else
				echo "    Warning: Tailscale auto-join failed; run 'sudo tailscale up' manually"
			fi
		fi
		unset TS_BIN
	fi
fi

# Propagate rebuild failure so callers know the rebuild didn't fully succeed.
exit "$REBUILD_EXIT"

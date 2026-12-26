#!/usr/bin/env bash
# Run a real isolated Home Manager generation. No host profile, desktop app,
# flake lock or authentication files are changed.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
trap 'echo "Locked-Down Mode test failed on line $LINENO" >&2' ERR
mkdir -p "$tmp/bin" "$tmp/repo" "$tmp/home"
git ls-files -z -- setup setup-tuckr-symlink.sh lib cli Configs/nix Configs/nix.group.toml Hooks/nix \
	Configs/git/.config/git/aliases Configs/ghostty/.config/ghostty/config | git checkout-index -z --stdin --prefix="$tmp/repo/"
git init -q "$tmp/repo"
git -C "$tmp/repo" add .
export REAL_NIX TEST_ROOT="$tmp"
REAL_NIX="$(command -v nix)"
for tool in nu bun git tuckr; do
	if command -v "$tool" >/dev/null; then ln -s "$(command -v "$tool")" "$tmp/bin/$tool"; fi
done
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"
export HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin:/usr/sbin:/sbin:/nix/var/nix/profiles/default/bin"
unset XDG_CONFIG_HOME XDG_STATE_HOME XDG_DATA_HOME DOTFILES_DIR NIX_USER_CONF_FILES
cd "$tmp/repo"
local_dir="$HOME/.config/dotfiles-local"
state="$HOME/.local/state/dotfiles/locked-down"
dot="$HOME/.local/bin/dot"
flake=./Configs/nix/.config/nix

# Fail on unexpected system changes, inject a failed build, and record the
# requested update without fetching new inputs or moving the pin.
cat >"$tmp/bin/nix" <<'EOF'
#!/usr/bin/env bash
case "$*" in
    "flake update nixpkgs home-manager --flake "*) touch "$TEST_ROOT/updated"; exit 0 ;;
    *locked-down-codex*) touch "$TEST_ROOT/codex-attempt"; exit 1 ;;
    *locked-down-githubCli*|*"profile "*|build*darwinConfigurations*) touch "$TEST_ROOT/forbidden"; exit 1 ;;
    *activationPackage*) if [ -f "$TEST_ROOT/interrupt" ]; then exit 1; fi ;;
esac
exec "$REAL_NIX" "$@"
EOF
cat >"$tmp/bin/blocked" <<'EOF'
#!/bin/sh
touch "$TEST_ROOT/forbidden"
exit 1
EOF
chmod +x "$tmp/bin/"{blocked,nix}
# Simulate a preinstalled gh regardless of the runner image. Detection must
# neither execute it nor try to install another copy.
for tool in gh brew sudo chsh pnpm defaults launchctl; do ln -s blocked "$tmp/bin/$tool"; done

reject() {
	if "$@" >"$tmp/error" 2>&1; then
		echo "Unexpected success: $*" >&2; exit 1
	fi
}

./setup --help >"$tmp/help"
grep -q -- --locked-down "$tmp/help"
for arg in --skip-nix --lite --desktop --always-on --android-sdk --with-runner; do
	reject ./setup "$arg" --locked-down --dry-run
done
for preset in core dev workstation ci; do reject ./setup --locked-down --preset "$preset" --dry-run; done
reject ./setup --preset locked-down --dry-run
reject ./setup --locked-down --only scripts --dry-run
reject ./setup --locked-down --groups nix,agents --dry-run
reject ./setup --locked-down --from deploy:agents --dry-run
reject ./setup --locked-down --resume --from nix --dry-run
reject ./setup --locked-down --resume
./setup --locked-down --list-groups >"$tmp/groups"
grep -q '  nix ' "$tmp/groups"
./setup --locked-down --groups nix --doctor >"$tmp/plan"
grep -q "codex would be added" "$tmp/plan"
./setup --locked-down --dry-run --only nix >"$tmp/plan"
test -z "$(ls -A "$HOME")"
# Legacy identity files stay on their original platform-specific paths.
mkdir -p "$HOME/.config/nix"
for system in aarch64-darwin x86_64-linux; do
	printf '{ username = "example-user"; system = "%s"; }\n' "$system" >"$HOME/.config/nix/machine.nix"
	test "$(nix eval --impure --json "$flake#homeConfigurations" --apply builtins.attrNames)" = "[\"example-user@$system\"]"
	# The regular home owns the XDG policy and only Darwin needs a fallback.
	nix eval --impure --eval-system "$system" "$flake#homeConfigurations.\"example-user@$system\".config.home.file" --apply '
		files: let
			xdg = files.".config/mbx/config.toml";
			policy = builtins.fromTOML xdg.text;
			isDarwin = builtins.currentSystem == "aarch64-darwin";
			fallback = files."Library/Application Support/mbx/config.toml" or null;
		in
		assert xdg.force;
		assert isDarwin -> fallback.force;
		assert policy.gc.max_total_size == "120GiB";
		assert policy.scheduler == { tests = true; reserve_cpus = 2; };
		assert (if isDarwin then fallback.text == xdg.text else fallback == null);
		true
	' >/dev/null
done
rm "$HOME/.config/nix/machine.nix"

mkdir -p "$local_dir" "$HOME/.codex/skills" "$HOME/.config/helix" "$HOME/Applications/Slack.app"
echo '[user]' >"$HOME/.gitconfig"
echo 'email = user@example.com' >>"$HOME/.gitconfig"
echo '[alias]' >"$local_dir/gitconfig"
echo 'local-test = status' >>"$local_dir/gitconfig"
echo 'export EXAMPLE_LOCAL=yes' >"$local_dir/env.zsh"
# shellcheck disable=SC2016 # Literal Nushell variable.
echo '$env.EXAMPLE_LOCAL = "yes"' >"$local_dir/env.nu"
for file in .codex/config.toml .codex/AGENTS.md .codex/skills/example .config/helix/config.toml; do echo preserved >"$HOME/$file"; done
echo '{ githubCli = true; neovim = false; helix = false; zed = true; }' >"$local_dir/applications.nix"
bundle="$HOME/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
mkdir -p "$(dirname "$bundle")"
cat >"$bundle" <<'EOF'
#!/bin/sh
printf '%s\n' "$@"
exit 37
EOF
chmod +x "$bundle"

# Exercise the actual stdin installer, including its re-entry into the checkout.
touch "$tmp/interrupt"
if (cd "$tmp" && bash -s -- --locked-down --no-confirm --cwd "$tmp/repo" <repo/setup) >"$tmp/log" 2>&1; then exit 1; fi
grep -q 'Cannot build the minimal generation' "$tmp/log"
grep -q 'deploy:nix' "$state-phase"
rm "$tmp/interrupt"
./setup --locked-down --resume --no-confirm >"$tmp/log"
grep -q "Slack present (externally managed)" "$tmp/log"
grep -q "githubCli present (external)" "$tmp/log"
grep -q "Verified Locked-Down Mode" "$tmp/log"
test ! -e "$state-phase"
test "$(cat "$local_dir/machine.nix")" = '{ lockedDown = true; }'
test ! -e "$HOME/.ssh"
test ! -e "$HOME/.agents"
test ! -e "$HOME/.config/pnpm-global"
test ! -e "$HOME/.config/nix/machine.nix"
test ! -e "$HOME/.config/nix/nix.conf"
test "$(git config --get user.email)" = user@example.com
test "$(git config --get alias.local-test)" = status
test "$(git config --get alias.st)" = 'status --short --branch'
test ! -e "$HOME/.config/nvim/init.lua"
grep -q '"disable_ai": true' "$HOME/.config/zed/settings.json"
test -x "$state/generation/home-path/bin/nu"
test ! -e "$state/generation/home-path/bin/node"
test ! -e "$state/generation/home-path/bin/gh"
test ! -e "$state/generation/home-path/bin/brew"
test ! -e "$HOME/.local/state/nix/profiles/home-manager"
test ! -L "$HOME/.nix-profile"
test ! -e "$HOME/.nix-defexpr"
test "$(nix eval --impure --json "$flake#homeConfigurations.locked-down.config.home.packages" --apply 'ps: map (p: p.pname or p.name) ps')" = '["bat","fzf","git","jq","nushell","ripgrep","ShellCheck","starship","tmux","tuckr","zoxide","hm-session-vars.sh"]'
test "$(nix eval --impure --json "$flake#darwinConfigurations" --apply builtins.attrNames)" = '[]'
nix eval --impure --eval-system aarch64-darwin "$flake#homeConfigurations.locked-down.activationPackage.drvPath" >/dev/null
rc=0
PATH="$state/bin:$PATH" "$state/bin/codex" 'two words' '--flag' >"$tmp/args" || rc=$?
test "$rc" = 37
test "$(cat "$tmp/args")" = "$(printf 'two words\n--flag')"
printf '#!/bin/sh\necho standalone\n' >"$tmp/bin/codex"
chmod +x "$tmp/bin/codex"
test "$("$state/bin/codex")" = standalone
chmod -x "$tmp/bin/codex"
rc=0
"$state/bin/codex" 2>"$tmp/error" || rc=$?
test "$rc" = 126
"$dot" rebuild >"$tmp/blocked"
grep -q 'codex present but inaccessible' "$tmp/blocked"
rm "$tmp/bin/codex" "$bundle"
rc=0
"$state/bin/codex" 2>"$tmp/error" || rc=$?
test "$rc" = 127
grep -q "Codex unavailable" "$tmp/error"
# Only a missing CLI may trigger a fallback. A failed optional build must
# leave the required generation usable.
test ! -e "$tmp/codex-attempt"
"$dot" rebuild >"$tmp/missing"
grep -q "codex unavailable" "$tmp/missing"
grep -q "Verified Locked-Down Mode" "$tmp/missing"
test -x "$state/generation/home-path/bin/nu"
rm "$tmp/codex-attempt"
echo '{ codex = false; helix = false; neovim = false; }' >"$local_dir/applications.nix"
reject ./setup --preset workstation --dry-run
reject "$dot" groups deploy agents
reject "$dot" rebuild --desktop
"$dot" version --verbose >"$tmp/version"
if grep -Fq "$HOME" "$tmp/version"; then exit 1; fi
"$dot" setup --locked-down --dry-run >"$tmp/preview"
grep -q "Locked-Down Mode" "$tmp/preview"
"$dot" status >"$tmp/status"
"$dot" packages | cmp "$tmp/status" -
"$dot" doctor | cmp "$tmp/status" -
"$dot" rebuild --dry-run | cmp "$tmp/status" -
"$dot" rebuild --update >"$tmp/rebuild"
test -f "$tmp/updated"
test ! -L "$state/bin/codex"
./setup --from nix --no-confirm >"$tmp/repeat"
grep -q 'Installed 0' "$tmp/repeat"
"$state/generation/home-path/bin/tuckr" set nix >"$tmp/hook" 2>&1
grep -q 'Verified Locked-Down Mode' "$tmp/hook"
for file in .codex/config.toml .codex/AGENTS.md .codex/skills/example .config/helix/config.toml; do grep -qx preserved "$HOME/$file"; done
# shellcheck disable=SC2016 # Literal Nushell variable.
nu -n --no-history -c 'source ~/.config/nushell/config.nu; if $env.EXAMPLE_LOCAL != "yes" {exit 1}; which z | length' | grep -q 1
if grep -q 'example.com\|EXAMPLE_LOCAL' "$tmp/log" "$tmp/status" "$tmp/rebuild" "$state/../setup-report.json"; then exit 1; fi
echo '{ unknown = "example.com"; }' >"$local_dir/applications.nix"
reject "$dot" doctor
if grep -q example.com "$tmp/error"; then exit 1; fi
rm "$local_dir/applications.nix" "$local_dir/machine.nix"
reject "$dot" rebuild
reject ./setup --groups scripts --dry-run
test ! -e "$tmp/forbidden"
test ! -e "$tmp/codex-attempt"
echo 'Locked-Down Mode checks passed'

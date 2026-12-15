typeset -U path
_dot_state="$HOME/.local/state/dotfiles/locked-down"
path=("$HOME/.local/bin" "$_dot_state/bin" "$_dot_state/generation/home-path/bin" /nix/var/nix/profiles/default/bin $path)
export EDITOR=vi
(($+commands[nvim])) && export EDITOR=nvim
(($+commands[hx])) && export EDITOR=hx
export STARSHIP_CONFIG="$_dot_state/starship.toml"
unset _dot_state
HISTFILE="$HOME/.zsh_history"
HISTSIZE=100000
SAVEHIST=100000
setopt APPEND_HISTORY HIST_IGNORE_DUPS
autoload -Uz compinit && compinit -i
alias g=git ga='git add' gaa='git add --all' gb='git branch' gc='git commit --verbose'
alias gs='git status' gst='git status' gd='git diff' gco='git checkout' gcb='git checkout -b'
alias gl='git pull' gp='git push' nr='dot rebuild' cl=clear ll='ls -la'
(($+commands[nvim])) && alias n=nvim vim=nvim
(($+commands[codex])) && alias co=codex
(($+commands[starship])) && eval "$(starship init zsh)"
(($+commands[zoxide])) && eval "$(zoxide init zsh)"
if [[ -o zle && -t 0 && -t 1 ]] && (($+commands[fzf])); then source <(fzf --zsh); fi
if [[ -f "$HOME/.config/dotfiles-local/env.zsh" ]]; then
	source "$HOME/.config/dotfiles-local/env.zsh"
fi

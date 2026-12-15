$env.config.show_banner = false
$env.config.completions.algorithm = "fuzzy"
$env.config.history = {
    max_size: 100_000
    sync_on_enter: true
    file_format: "sqlite"
    isolation: false
}
$env.config.table.mode = "rounded"
const state = $nu.home-dir | path join ".local/state/dotfiles/locked-down"
$env.PATH = ([
    ($nu.home-dir | path join ".local/bin")
    ($state | path join "bin")
    ($state | path join "generation/home-path/bin")
    "/nix/var/nix/profiles/default/bin"
] | append $env.PATH | uniq)
$env.EDITOR = if (which hx | is-not-empty) { "hx" } else if (which nvim | is-not-empty) { "nvim" } else { "vi" }
$env.STARSHIP_CONFIG = ($state | path join "starship.toml")

alias g = git
alias ga = git add
alias gaa = git add --all
alias gb = git branch
alias gc = git commit --verbose
alias gco = git checkout
alias gcb = git checkout -b
alias gd = git diff
alias gs = git status
alias gst = git status
alias gl = git pull
alias gp = git push
alias glog = git log --oneline --decorate --graph
alias nr = dot rebuild
alias cl = clear
alias ll = ls -la
alias n = nvim
alias co = codex

def git_current_branch [] {
    ^git branch --show-current | str trim
}
def "nu-complete branches" [] {
    ^git branch --format='%(refname:short)' e> /dev/null | lines
}
extern "git checkout" [branch?: string@"nu-complete branches", ...args: string]

def pick [] {
    if (which fzf | is-empty) or (which rg | is-empty) { return }
    let file = (
        ^rg --files
        | ^fzf
        | complete
        | get stdout
        | str trim
    )
    if ($file | is-not-empty) { ^$env.EDITOR $file }
}

const integrations = $state | path join "integrations.nu"
source (if ($integrations | path exists) { $integrations } else { null })
const local = $nu.home-dir | path join ".config/dotfiles-local/env.nu"
source (if ($local | path exists) { $local } else { null })

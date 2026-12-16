# Data shared by Home Manager, setup and the read-only inventory. Only booleans
# from the local application file can select entries in this allowlist.
let
  local = builtins.getEnv "HOME" + "/.config/dotfiles-local";
  path = local + "/applications.nix";
  overrides = if builtins.pathExists path then import path else { };
  defaults = {
    ghostty = true;
    vscode = true;
    chatgpt = true;
    slack = true;
    zoom = true;
    yubicoAuthenticator = true;
    zed = false;
    homebrew = false;

    helix = true;
    neovim = true;
    codex = true;
    githubCli = false;
    claudeCode = false;
    pnpm = false;
    nodejs = false;
  };
  valid =
    builtins.isAttrs overrides
    && builtins.all (key: defaults ? ${key} && builtins.isBool overrides.${key}) (
      builtins.attrNames overrides
    );
in
{
  # Keys are package names, values are executable names for verification.
  core = {
    bat = "bat";
    fzf = "fzf";
    git = "git";
    jq = "jq";
    nushell = "nu";
    ripgrep = "rg";
    shellcheck = "shellcheck";
    starship = "starship";
    tmux = "tmux";
    tuckr = "tuckr";
    zoxide = "zoxide";
  };
  optional = {
    helix = "hx";
    neovim = "nvim";
    codex = "codex";
    githubCli = "gh";
    claudeCode = "claude";
    pnpm = "pnpm";
    nodejs = "node";
  };
  applications =
    if valid then
      defaults // overrides
    else
      throw "Expected known application names with boolean values";
}

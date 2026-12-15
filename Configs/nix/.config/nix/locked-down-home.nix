{ pkgs, lib, ... }:
let
  selection = import ./locked-down.nix;
in
{
  home.packages = map (name: pkgs.${name}) (builtins.attrNames selection.core);
  manual.manpages.enable = false;
  programs.man.enable = false;
  xdg.mime.enable = false;
  targets.darwin.copyApps.enable = false;
  targets.darwin.linkApps.enable = false;
  systemd.user.enable = false;
  launchd.enable = false;

  # The driver roots this generation separately and exposes home-path/bin.
  # Never migrate packages, fonts, files or agents from another HM profile.
  home.activationGenerateGcRoot = false;
  home.file = lib.mkForce { };
  home.activation = lib.mkForce {
    verifyTools = lib.hm.dag.entryAnywhere (
      lib.concatMapStringsSep "\n" (exe: ''test -x "$newGenPath/home-path/bin/${exe}"'') (
        builtins.attrValues selection.core
      )
    );
  };
}

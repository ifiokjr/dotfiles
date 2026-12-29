{
  config,
  pkgs,
  lib,
  username ? "",
  lite ? false,
  isDesktop ? false,
  alwaysOn ? false,
  unattendedSudo ? false,
  dailyRebuild ? false,
  presets ? [ ],
  ifiokjr-nixpkgs,
  devenv,
  ...
}:

let
  extraPackages = ifiokjr-nixpkgs.packages.${pkgs.stdenv.system};
  extra = extraPackages;

  # T3 Code's nightly CLI. The `t3-code@nightly` cask in darwin.nix installs the
  # matching desktop app, so the headless server and the UI stay on one build.
  # Install this or `t3code`, never both: each provides `bin/t3`.
  t3codeNightly = extra.t3code-nightly;

  # Home Manager owns both mbx paths. Edit this policy instead of running
  # `mbx settings set`. The budget covers actions, targets and incremental state.
  mbxPolicy = ''
    [gc]
    max_total_size = "120GiB"
    rustc_max_age = "90d"

    [target]
    evict_first = [".claude/worktrees", ".codex/worktrees", ".t3/worktrees"]

    [scheduler]
    tests = true
    reserve_cpus = 2
  '';

  # Consumer VPNs can intercept Tailscale's IPv4 range and MagicDNS. Resolve
  # the peer locally and use its IPv6 address without requiring a TUN route.
  tailscaleSshProxy = pkgs.writeShellScript "tailscale-ssh-proxy" ''
    set -euo pipefail
    address="$(${pkgs.tailscale}/bin/tailscale status --json | ${pkgs.jq}/bin/jq -er --arg host "$1" '
      [.Peer[]
        | select((.DNSName | rtrimstr(".")) == ($host | rtrimstr(".")))
        | .TailscaleIPs[]
        | select(contains(":"))]
      | first // error("No Tailscale IPv6 address for SSH host")
    ')"
    exec ${pkgs.tailscale}/bin/tailscale nc "$address" "$2"
  '';

  # rive-cli is a vendor binary published only for macOS arm64 and Linux
  # x86_64, so it is unavailable on the repo's other supported targets
  # (aarch64-linux, x86_64-darwin), where the package throws
  # "unsupported platform" during evaluation.
  riveSystemSupported =
    pkgs.stdenv.hostPlatform.system == "aarch64-darwin"
    || pkgs.stdenv.hostPlatform.system == "x86_64-linux";

  # vork is the agent-first 3D, VFX and motion-graphics renderer: the scene is
  # JSON and the agent renders a frame, looks at it and revises. Blender stays
  # installed for interactive modelling, sculpting and .blend interchange.
  # Upstream ships a ~600 MB prebuilt tree for only these two systems, so it
  # rides the lite gate and is absent on the repo's other targets
  # (aarch64-linux, x86_64-darwin), where the package throws
  # "unsupported platform" during evaluation.
  vorkSystemSupported =
    pkgs.stdenv.hostPlatform.system == "aarch64-darwin"
    || pkgs.stdenv.hostPlatform.system == "x86_64-linux";

  # The ifiokjr/nixpkgs package maps only these three systems. Upstream also
  # publishes x86_64-darwin (and Windows) archives, but they are not wired
  # into the package, so other systems would fail evaluation. The five
  # prebuilt archives install six commands, so lite machines get it too.
  leptoskitSystemSupported =
    pkgs.stdenv.hostPlatform.system == "aarch64-darwin"
    || pkgs.stdenv.hostPlatform.system == "aarch64-linux"
    || pkgs.stdenv.hostPlatform.system == "x86_64-linux";

  # The agent-apps preset installs ZCode, whose CLI ships inside the app
  # bundle. The wrapper makes it available to any process with ~/.local/bin on
  # PATH, including non-interactive agent runs. The pnpm group owns the agent
  # CLIs themselves, and `pnpm:global:sync` exposes their wrappers on the same
  # path, so there is only one installed version to keep current.
  agentApps = builtins.elem "agent-apps" presets;

  # 1Password SSH agent socket path by platform. Headless Linux hosts (such as
  # cloud VMs and CI) do not run the 1Password desktop app, so omit
  # IdentityAgent there instead of pointing OpenSSH at a macOS-only Group
  # Containers socket that does not exist.
  sshIdentityAgent =
    if pkgs.stdenv.hostPlatform.isDarwin then
      ''"~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"''
    else if pkgs.stdenv.hostPlatform.isLinux && isDesktop then
      "~/.1password/agent.sock"
    else
      null;
in
{
  # Home Manager configuration for nix-darwin integration
  #
  # This value determines the Home Manager release that your configuration is
  # compatible with. This helps avoid breakage when a new Home Manager release
  # introduces backwards incompatible changes.
  #
  # You should not change this value, even if you update Home Manager. If you do
  # want to update the value, then make sure to first check the Home Manager
  # release notes.
  home.stateVersion = "25.11"; # Please read the comment before changing.
  # Home Manager master tracks nixpkgs-unstable; the version check is
  # outdated since there's no 26.11 release branch yet.
  home.enableNixpkgsReleaseCheck = false;

  # The home.packages option allows you to install Nix packages into your
  # environment. These packages are available to your user account.
  home.packages =
    with pkgs;
    [
      # Development Tools
      ast-grep
      atuin
      awscli2
      bat
      biome
      bun
      cargo-clean-recursive
      cargo-update
      # devenv from its own flake: the nixpkgs build currently links an
      # outdated libghostty-vt, which breaks `devenv shell`'s terminal UI
      # (cachix/devenv#3183).
      devenv.packages.${pkgs.stdenv.system}.devenv
      direnv
      dprint
      fluxcd
      fvm
      gh
      git
      git-filter-repo
      git-lfs
      gitleaks
      google-cloud-sdk
      jdk17
      kubectl
      # TODO: remove the override once nixpkgs fixes Helm 4.2.0's checkPhase.
      # The current derivation patches cmd/helm/dependency_build_test.go, but that
      # file no longer exists in the unpacked source on darwin.
      (kubernetes-helm.overrideAttrs (_: {
        doCheck = false;
      }))
      lazygit
      lld
      llvm
      neovim
      nixd
      nixfmt
      nodejs
      # Ollama requires Vulkan/CUDA runtime libraries that are not available in
      # the Linux CI sandbox. Keep it Darwin-only until nixpkgs provides a
      # headless/CPU-only variant or the dependency issue is resolved.
      # extra.ollama
      python3
      # wrangler is the Cloudflare Workers/Pages CLI; cloudflared above only
      # covers tunnels.
      wrangler
      extra.knope
      extra.mdt
      rustup
      extra.monosecret

      # Shell & Terminal
      bashInteractive
      carapace
      fish
      nushell
      starship
      zellij
      zoxide

      # File Management
      exiftool
      fd
      fuc
      lsd
      ouch
      p7zip
      ripgrep
      rnr
      yazi

      # Text Processing
      jq
      kdlfmt
      nufmt
      shellcheck
      shfmt
      taplo
      yamllint

      # GitHub Actions tooling
      actionlint
      zizmor

      # Language Servers & Tools
      kotlin
      ktlint
      bash-language-server
      kotlin-language-server
      lua-language-server
      lsp-ai
      ltex-ls-plus
      markdown-oxide
      nil
      ruby
      ruby-lsp
      sqls
      tailwindcss-language-server
      typescript-language-server
      vscode-langservers-extracted
      yaml-language-server

      # Media & Graphics
      ffmpeg
      imagemagick
      poppler
      vhs

      # System Utilities
      act
      bottom
      cachix
      cirrus-cli
      coreutils
      curl
      diffutils
      double-conversion
      dust
      gawk
      gnumake
      gzip
      hyperfine
      nh
      nix-prefetch
      nixpkgs-review
      openssh
      openssl
      orchard
      podman
      postgresql_17
      postgresql17Packages.pgvector
      protobuf
      scooter
      sqld
      tailscale
      tealdeer
      tuckr
      uv
      zlib

      # Custom packages from ifiokjr/nixpkgs
      extra.cargo-clean-all
      extra.antigravity-cli # Google Antigravity CLI (`agy`)
      extra.cargo-interactive-update
      extra.deno
      extra.mbx
      extra.monochange
      extra.monostyle
      extra.pnpm
      extra.op # 1password
      # Sculta is the agent-first 3D modelling CLI and MCP server
      # (`sculta`, `sculta-mcp`): scripted, watertight B-rep parts and
      # .glb/.step/.stl export with no GPU. Two static binaries (~15 MB)
      # packaged for every system ifiokjr/nixpkgs exposes, so it needs no
      # lite or system gate. Blender stays installed as the fallback.
      extra.sculta
      extra.serverpod_cli-4
      extra.surfpool

      # Fonts
      fontforge
      inconsolata
      recursive
      roboto
      extra.agave
      nerd-fonts.caskaydia-cove
      nerd-fonts.code-new-roman
      nerd-fonts.droid-sans-mono
      nerd-fonts.fira-code
      nerd-fonts.fira-mono
      nerd-fonts.hack
      nerd-fonts.mononoki
      nerd-fonts.profont
      nerd-fonts.sauce-code-pro
      nerd-fonts.symbols-only
    ]
    ++ lib.optionals (!lite) [
      # Heavy/optional packages skipped in lite mode (~8 GB saved)
      # extra.dotnet-sdk installs Microsoft's official binaries in about a
      # minute; nixpkgs' dotnet-sdk source-builds it for hours.
      extra.dotnet-sdk
      emscripten
      evcxr
      go
      google-fonts # 2.3 GB — 1800+ fonts
      maestro
      pulumi-bin # 4.4 GB — install on-demand for infra work
      pulumi-esc

      # Cross-platform packages from ifiokjr/nixpkgs
      extra.godot
    ]
    ++ lib.optionals riveSystemSupported [ extra.rive-cli ]
    # LeptosKit ships prebuilt archives, so lite machines get it too.
    ++ lib.optionals leptoskitSystemSupported [ extra.leptoskit ]
    ++ lib.optionals pkgs.stdenv.hostPlatform.isDarwin (
      [
        # macOS-only custom packages from ifiokjr-nixpkgs.
        extra.ccase
        # Ollama builds on Darwin (Metal) but currently fails in the Linux CI
        # sandbox due to missing Vulkan/CUDA runtime libraries.
        extra.ollama

        # Nightly t3 CLI, for every macOS machine including lite ones: the
        # headless minis are lite and are exactly where it is wanted. It is a
        # ~190 MB CLI, not one of the GUI-heavy packages the lite gate exists
        # to skip. Darwin-only by choice — Linux CI and the Docker image have
        # no use for it. Install this or `t3code`, never both: each provides
        # `bin/t3`. The `t3-code@nightly` cask in darwin.nix ships the desktop
        # app, so it collides with neither.
        t3codeNightly
      ]
      ++ lib.optionals (!lite) [
        # macOS-only packages (heavy, skipped in lite mode)
        powershell
      ]
      # vork's renderer needs Apple Silicon; see vorkSystemSupported.
      ++ lib.optionals (!lite && vorkSystemSupported) [ extra.vork ]
    )
    ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux (
      # Linux-only packages (macOS equivalents are in darwin.nix systemPackages)
      [
        gnome-keyring
      ]
      ++ lib.optionals (!lite) [
        blender # broken on macOS in nixpkgs; macOS uses Homebrew casks
        ghostty
        google-chrome
        ungoogled-chromium
      ]
      # vork renders what Blender models; see vorkSystemSupported.
      ++ lib.optionals (!lite && vorkSystemSupported) [ extra.vork ]
    )
    ++ lib.optionals (isDesktop && pkgs.stdenv.hostPlatform.isDarwin) [
      # Docker compatibility layer via podman (all macOS desktops)
      # Provides `docker` and `docker-compose` commands backed by podman
      (pkgs.writeShellScriptBin "docker" ''exec podman "$@"'')
      (pkgs.writeShellScriptBin "docker-compose" ''exec podman-compose "$@"'')
      pkgs.podman-compose
    ];

  # Home Manager is pretty good at managing dotfiles. The primary way to manage
  # plain files is through 'home.file'.
  home.file = lib.mkMerge [
    {
      # Linux and macOS shells with XDG_CONFIG_HOME=$HOME/.config.
      ".config/mbx/config.toml" = {
        force = true; # Replace an existing plain file, including an empty one.
        text = mbxPolicy;
      };
    }
    (lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
      # ZCode ships its CLI inside the app bundle, so point at the bundled binary
      # instead of adding a second install to keep the two in lockstep.
      ".local/bin/zcode" = lib.mkIf agentApps {
        executable = true;
        text = ''
          #!/bin/sh
          cli="/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"
          if [ ! -x "$cli" ]; then
            echo "zcode: $cli is missing; install the ZCode app (agent-apps preset)" >&2
            exit 127
          fi
          exec "$cli" "$@"
        '';
      };

      # macOS processes without an absolute XDG_CONFIG_HOME and older mbx versions.
      "Library/Application Support/mbx/config.toml" = {
        force = true; # Replace the plain copy of the old policy when its contents change.
        text = mbxPolicy;
      };

      ".ssh/config" = {
        force = true;
        text = ''
          # IronClaw Mac Minis via Tailscale SSH.
          # Resolve peers through the daemon so MagicDNS and consumer VPN IPv4
          # routing cannot prevent SSH from reaching an otherwise online machine.
          Host mini01
              HostName mini01.tailbfc6bf.ts.net
              HostKeyAlias mini01-1.tailbfc6bf.ts.net
              User mini01
              ProxyCommand ${tailscaleSshProxy} %h %p
              UserKnownHostsFile ~/.ssh/known_hosts.tailscale
              StrictHostKeyChecking accept-new

          Host mini02
              HostName mini02.tailbfc6bf.ts.net
              HostKeyAlias mini02-1.tailbfc6bf.ts.net
              User mini02
              ProxyCommand ${tailscaleSshProxy} %h %p
              UserKnownHostsFile ~/.ssh/known_hosts.tailscale
              StrictHostKeyChecking accept-new

          Host mini03
              HostName mini03.tailbfc6bf.ts.net
              HostKeyAlias mini03-1.tailbfc6bf.ts.net
              User mini03
              ProxyCommand ${tailscaleSshProxy} %h %p
              UserKnownHostsFile ~/.ssh/known_hosts.tailscale
              StrictHostKeyChecking accept-new

          # GCP cloud VM (Spot e2-standard-8) via Tailscale SSH.
          Host agy01
              HostName agy01.tailbfc6bf.ts.net
              User ifiokjr
              IdentityFile ~/.ssh/google_compute_engine
              ProxyCommand ${tailscaleSshProxy} %h %p
              UserKnownHostsFile ~/.ssh/known_hosts.tailscale
              StrictHostKeyChecking accept-new

          # GitHub uses the normal on-disk key. The headless Minis do not run
          # 1Password, so an agent-only identity fails there with
          # "Permission denied (publickey)".
          Host github.com
              User git
              IdentityFile ~/.ssh/id_ed25519
              IdentitiesOnly yes
              IdentityAgent none

          Host *
          ${
            lib.optionalString (sshIdentityAgent != null) "    IdentityAgent ${sshIdentityAgent}\n"
          }    # Tailscale falls back to DERP relays when no direct path is
              # available, and relayed connections can silently drop during long
              # commands. Keep sessions alive across those hiccups.
              ServerAliveInterval 15
              ServerAliveCountMax 8
              TCPKeepAlive yes
        '';
      };
    })
    (lib.mkIf leptoskitSystemSupported {
      # Home Manager owns the shim, so removing the package or generation
      # removes the links instead of leaving activation-created dangling
      # symlinks. `recursive` links the package's binaries individually and
      # keeps unrelated files in an existing directory.
      ".local/share/leptoskit/bin" = {
        source = "${extra.leptoskit}/bin";
        recursive = true;
      };
    })
  ];

  # Print progress marker before home-manager writes all managed files.
  # The writeBoundary is the long silent phase where hundreds of symlinks
  # are created. This marker tells the user something is happening.
  home.activation.preWriteBoundary = lib.hm.dag.entryBefore [ "writeBoundary" ] ''
    echo "==> Writing home-manager configuration..."
  '';

  # Keep pnpm global packages in sync from the managed manifest when available.
  # This is best-effort to avoid making activation fail when pnpm is unavailable.
  home.activation.syncPnpmGlobalPackages = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    echo "==> Syncing pnpm global packages (home-manager activation)..."
    if [ -x "$HOME/.local/bin/pnpm:global:sync" ]; then
      "$HOME/.local/bin/pnpm:global:sync" --quiet --no-fail || true
    fi
  '';

  # Bun is managed by Nix (via home.packages). A leftover ~/.bun/bin/bun from
  # the upstream curl installer shadows Nix's Bun on PATH and can predate the
  # repo's bun.lock format, breaking `dot` self-compilation on machines with an
  # older `dot` binary. Remove any unmanaged ~/.bun/bin/bun (and bunx) during
  # activation so every machine stays on the Nix-managed Bun.
  home.activation.removeStaleUserBun = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    if [ -e "$HOME/.bun/bin/bun" ] || [ -L "$HOME/.bun/bin/bun" ]; then
      echo "==> Removing unmanaged $HOME/.bun/bin/bun (Bun is managed by Nix)..."
      rm -f "$HOME/.bun/bin/bun" "$HOME/.bun/bin/bunx"
      rmdir "$HOME/.bun/bin" 2>/dev/null || true
    fi
  '';

  # Install a sudoers drop-in granting the primary user passwordless sudo on
  # unattended Linux machines (`unattendedSudo = true` in machine.nix), so
  # `ssh <host> 'dot rebuild --latest'` works without a TTY — the Linux mirror
  # of the darwin.nix sudoers rule. Plain home-manager has no system-config
  # owner (that's NixOS territory), so activation keeps the drop-in in sync:
  # the fragment is validated with visudo and installed atomically. `sudo -n`
  # keeps this non-interactive; on the bootstrap run (no way to prompt) it
  # warns with the manual command instead of hanging, mirroring the macOS
  # flow where the first rebuild needs one interactive authentication.
  home.activation.installUnattendedSudo =
    lib.mkIf (unattendedSudo && pkgs.stdenv.hostPlatform.isLinux)
      (
        lib.hm.dag.entryAfter [ "writeBoundary" ] ''
                echo "==> Ensuring unattended sudo drop-in (/etc/sudoers.d)..."
                if [ "$(id -u)" = "0" ]; then
                  echo "    Running as root; sudoers drop-in not needed"
                elif ! command -v sudo >/dev/null 2>&1 || [ ! -d /etc/sudoers.d ]; then
                  echo "    Warning: sudo or /etc/sudoers.d not found; skipping unattended sudo setup"
                else
                  dropin="/etc/sudoers.d/10-home-manager-unattended"
                  tmp="$(mktemp)"
                  cat >"$tmp" <<EOF
          # Managed by home-manager (dotfiles) — do not edit; set unattendedSudo in machine.nix.
          ${username} ALL=(ALL) NOPASSWD: ALL
          EOF
                  visudo_bin="$(command -v visudo || true)"
                  if [ -z "$visudo_bin" ] && [ -x /usr/sbin/visudo ]; then
                    visudo_bin=/usr/sbin/visudo
                  fi
                  if [ -n "$visudo_bin" ] && "$visudo_bin" -cf "$tmp" >/dev/null 2>&1; then
                    if sudo -n install -m 0440 -o root -g root "$tmp" "$dropin" 2>/dev/null; then
                      echo "    Unattended sudo drop-in installed at $dropin"
                    else
                      echo "    Warning: no cached sudo credentials; drop-in not installed (bootstrap once):"
                      echo "      printf '%s\n' '${username} ALL=(ALL) NOPASSWD: ALL' | sudo tee $dropin >/dev/null"
                      echo "      sudo chmod 0440 $dropin"
                    fi
                  else
                    echo "    Warning: sudoers fragment failed visudo validation; not installed"
                  fi
                  rm -f "$tmp"
                fi
        ''
      );

  # Initialize and start podman VM for Docker compatibility on all macOS desktops.
  # Idempotent: podman machine init/start are no-ops if machine already exists/running.
  # --rootful enables root-level container capabilities (ports <1024, etc.).
  home.activation.initPodmanMachine = lib.hm.dag.entryAfter [ "writeBoundary" ] (
    lib.optionalString (isDesktop && pkgs.stdenv.hostPlatform.isDarwin) ''
      echo "==> Initializing rootful podman VM (macOS desktop)…"
      if command -v podman >/dev/null 2>&1; then
        ${pkgs.podman}/bin/podman machine init --rootful 2>/dev/null || true
        ${pkgs.podman}/bin/podman machine set --rootful 2>/dev/null || true
        ${pkgs.podman}/bin/podman machine start 2>/dev/null || true
      fi
    ''
  );

  # Environment variables
  home.sessionVariables = {
    EDITOR = "hx";
  };

  programs = {
    home-manager.enable = true;
  };

  # ---------------------------------------------------------------------------
  # Tailscale systemd user service (Linux standalone home-manager)
  # ---------------------------------------------------------------------------
  # On macOS, nix-darwin handles tailscaled via services.tailscale.enable.
  # On Linux with standalone home-manager (not NixOS), we need a user-level
  # systemd service. On NixOS, use services.tailscale.enable in your
  # system config instead — this user service is only for non-NixOS Linux.
  systemd.user.services.tailscaled = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
    Unit = {
      Description = "Tailscale node daemon";
      After = [ "network-online.target" ];
      Wants = [ "network-online.target" ];
    };
    Service = {
      ExecStart = "${pkgs.tailscale}/bin/tailscaled --state ~/.local/state/tailscale/tailscaled.state --socket ~/.local/state/tailscale/tailscaled.sock";
      Restart = "on-failure";
      RestartSec = "5";
    };
    Install.WantedBy = [ "default.target" ];
  };

  # Nightly self-rebuild on standalone Linux fleet machines. The macOS
  # equivalent is `launchd.agents.dotfiles-daily-rebuild` in darwin.nix.
  # flake.nix turns this off for interactive workstations.
  #
  # Linger must be enabled for the user manager to start the timer without an
  # active login session (`loginctl enable-linger <user>`); agy01 already has it.
  systemd.user.services.dotfiles-daily-rebuild =
    lib.mkIf (pkgs.stdenv.hostPlatform.isLinux && dailyRebuild)
      {
        Unit.Description = "Rebuild the dotfiles Nix configuration from origin/main";
        Service = {
          Type = "oneshot";
          ExecStart = "${config.home.homeDirectory}/.local/bin/dot rebuild --latest";
          WorkingDirectory = config.home.homeDirectory;
          # A cold first rebuild compiles and substitutes for a long time; the
          # systemd default for oneshot (90s) would kill it.
          TimeoutStartSec = "6h";
          Nice = 10;
          IOSchedulingClass = "idle";
        };
      };

  systemd.user.timers.dotfiles-daily-rebuild =
    lib.mkIf (pkgs.stdenv.hostPlatform.isLinux && dailyRebuild)
      {
        Unit.Description = "Nightly dotfiles rebuild";
        Timer = {
          OnCalendar = "*-*-* 04:30:00";
          Persistent = true;
        };
        Install.WantedBy = [ "timers.target" ];
      };
}

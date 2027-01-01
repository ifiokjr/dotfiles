{
  config,
  lib,
  pkgs,
  username,
  hostname ? null,
  ifiokjr-nixpkgs,
  lite ? false,
  isDesktop ? false,
  alwaysOn ? false,
  unattendedSudo ? false,
  dailyRebuild ? false,
  presets ? [ ],
  homebrew-core,
  homebrew-cask,
  homebrew-bundle,
  ...
}:

let
  # Machine presets are opt-in feature sets stored in machine.nix. They stay
  # independent of `lite`: lite keeps GUI-heavy personal apps off small
  # machines, while these presets add the tools a machine's job requires.
  agentApps = builtins.elem "agent-apps" presets;
in
{
  imports = [
    ./tcc.nix
  ];

  nix.enable = false;
  nixpkgs.config.allowUnfree = true;

  # Enforce the machine identity from machine.nix on every activation so that
  # Setup Assistant defaults (e.g. "mini01’s Mac mini") or DHCP-derived names
  # (e.g. "192") are corrected automatically instead of persisting forever.
  #
  # networking.computerName takes the raw machine.nix hostname (spaces and
  # Unicode are fine — it is the user-facing name), while hostName must match
  # the strict single-label hostname syntax, so it is lowercased and every
  # character that is not [a-z0-9-] is replaced with a hyphen (runs collapsed).
  # localHostName defaults to hostName. A missing/empty hostname leaves the
  # names untouched.
  networking.computerName = hostname;
  networking.hostName =
    if hostname == null || hostname == "" then
      null
    else
      let
        raw = lib.toLower hostname;
        separators = lib.stringToCharacters " '’`\"._";
        dashes = lib.genList (_: "-") (lib.length separators);
        allowed = lib.stringToCharacters "abcdefghijklmnopqrstuvwxyz0123456789-";
      in
      lib.concatStringsSep "-" (
        lib.filter (part: part != "") (
          lib.splitString "-" (
            lib.concatStringsSep "" (
              lib.filter (char: lib.elem char allowed) (
                lib.stringToCharacters (lib.replaceStrings separators dashes raw)
              )
            )
          )
        )
      );

  # User configuration
  users.users.${username} = {
    name = username;
    home = "/Users/${username}";
    shell = pkgs.nushell;
    openssh.authorizedKeys.keys = [
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDlSgKQ+IIL2bR6mT46DUtplpvs2zvj/e7HyMX+irBIV"
    ];
  };

  # SSH remote login — key-only auth, no root login, allow only the configured user
  services.openssh = {
    enable = true;
    extraConfig = ''
      PasswordAuthentication no
      PermitRootLogin no
      AllowUsers ${username}
    '';
  };

  # Set primary user for darwin options that require it
  system.primaryUser = username;

  # nix-homebrew manages the Homebrew installation and taps declaratively.
  # This ensures proper privilege handling during activation (no TTY issues).
  nix-homebrew = {
    enable = true;
    # Rosetta only exists on Apple Silicon; Intel Macs and Linux reject it.
    enableRosetta = pkgs.stdenv.hostPlatform.isAarch64;
    user = username;
    autoMigrate = true;
    taps = {
      "homebrew/homebrew-core" = homebrew-core;
      "homebrew/homebrew-cask" = homebrew-cask;
      "homebrew/homebrew-bundle" = homebrew-bundle;
    };
    mutableTaps = false;
  };

  # System-level packages (only those that require system integration)
  # Most packages are now managed in home.nix
  # GUI apps are managed by Homebrew casks (see homebrew section below)
  environment.systemPackages = (
    with pkgs;
    [
      # macOS-specific system utilities
      mkalias # For creating app aliases in /Applications
      tart # macOS VMs on Apple Silicon
      # T3 Code desktop app (nightly). Installed from the fork rather than the
      # `t3-code@nightly` cask because nix-homebrew pins its taps, which left
      # the app several nightlies behind the CLI and server.
      ifiokjr-nixpkgs.packages.${pkgs.stdenv.hostPlatform.system}.t3code-app-nightly
      xcodes # Install and manage multiple Xcode versions
      apple-sdk_26
      libiconv
      fontconfig
      freetype
      jdk # Some system tools may need Java
      cocoapods
      mas
      pinentry_mac
      swiftformat
      swiftlint
    ]
  );

  # Homebrew cask management via nix-darwin
  # Apps are installed natively by Homebrew into /Applications with proper
  # icons, code signing, and Spotlight indexing.
  homebrew = {
    enable = true;
    # Third-party taps are installed declaratively by nix-homebrew above.
    # Keep brew bundle taps limited to the built-in Homebrew taps so activation
    # does not attempt to re-tap root-owned directories as the user.
    taps = [
      "homebrew/homebrew-core"
      "homebrew/homebrew-cask"
      "homebrew/homebrew-bundle"
    ];
    onActivation = {
      # Keep rebuilds predictable and avoid repeated sudo prompts from Homebrew
      # maintenance work on every activation. Declarative installs/removals still
      # apply, but bulk updates should be run explicitly outside `rebuild`.
      # Charles 5.1 is one example of a cask upgrade that triggers nested
      # privileged uninstall/install hooks during activation.
      autoUpdate = false;
      upgrade = false;
      cleanup = "zap";
      extraFlags = [
        "--verbose"
      ];
    };
    casks = lib.unique (
      lib.optionals (!lite) [
        # Productivity & Communication
        "1password"
        "chatgpt" # ChatGPT desktop app
        "claude" # Claude desktop app; the claude CLI comes from the pnpm group
        "discord"
        "figma"
        "setapp"
        "slack"
        "telegram"
        "whatsapp"

        # Browsers
        "brave-browser"
        "firefox"
        "google-chrome"
        "microsoft-edge"

        # Development
        "android-ndk"
        "android-studio"
        "antigravity" # Google Antigravity agent orchestration app
        "cursor"
        "db-browser-for-sqlite"
        "dbeaver-community"
        "gdevelop"
        "ghostty"
        "grok-build-app" # Grok app (installs Grok Bot.app)
        "opencode-desktop"
        "podman-desktop"
        "react-native-debugger"
        "reactotron"
        "robloxstudio"
        "visual-studio-code"
        "zed@preview"

        # Media & Graphics
        "blackhole-16ch"
        "blender"
        "vlc"

        # Utilities
        "alt-tab"
        "flux-app"
        "geekbench"
        "google-drive"
        "gpg-suite"
        "ledger-wallet"
        "nordvpn" # daily-use VPN; re-added 2026-11 after the 2026-10 audit prune (never connect alongside Tailscale)
        "raycast"
        "the-unarchiver"
        "vysor"

        # Gaming
        "steam"

        # Communication
        "duet"
        "zoom"
      ]
      ++ lib.optionals (!lite && pkgs.stdenv.hostPlatform.isAarch64) [
        "google-gemini" # Gemini requires Apple Silicon and macOS 15 or later
      ]
      ++ lib.optionals (isDesktop && lite) [
        # Essential desktop apps for lite macOS machines
        "chatgpt" # ChatGPT desktop app — AI assistant usable via screen sharing
        "claude" # Claude desktop app — AI assistant usable via screen sharing
        "ghostty" # Terminal emulator — needed even in lite mode on desktop machines
        "google-chrome" # Browser for web-based checks in CI workflows
      ]
      ++ lib.optionals agentApps [
        # AI coding agent suite — desktop apps plus the terminal harnesses a
        # fleet machine needs. Kept out of the lite list because lite is about
        # skipping GUI-heavy personal apps, not about limiting what a fleet
        # machine can run. `lib.unique` collapses the overlap with the lite and
        # full lists above. Claude Code's `claude` CLI comes from the pnpm group.
        "antigravity" # Google Antigravity agent orchestration app; the agy CLI comes from ifiokjr/nixpkgs
        "claude" # Claude desktop app; the claude CLI comes from the pnpm group
        "cursor" # Cursor editor; the cask also links its `cursor` CLI into /opt/homebrew/bin
        "opencode-desktop" # OpenCode desktop app; the opencode CLI comes from the pnpm group
      ]
    );

    # Xcode has no Homebrew cask (Apple distributes it only through the App
    # Store), so desktop machines get it declaratively via `mas`. Each
    # machine must be signed into the App Store first — `mas install` cannot
    # authenticate, and brew bundle fails activation on unsigned-in machines.
    # The `xcodes` CLI in environment.systemPackages remains the tool for
    # pinning non-latest Xcode versions on any machine.
    masApps = lib.optionalAttrs isDesktop {
      Xcode = 497799835;
    };
  };

  # Enable the Tailscale background service automatically via launchd.
  services.tailscale.enable = true;
  # nix-darwin's daemon only sets RunAtLoad, so an exited tailscaled stays down
  # until the next boot; for an always-on machine reached only over Tailscale,
  # that means it is unreachable. KeepAlive makes launchd restart it.
  launchd.daemons.tailscaled.serviceConfig.KeepAlive = true;

  # Hand /etc/resolver/ts.net to tailscaled instead of nix-darwin.
  #
  # nix-darwin's tailscale module declares this file in environment.etc, which
  # activation installs as a symlink into /etc/static. tailscale 1.104+ now
  # writes the MagicDNS resolver itself and refuses to follow a symlink out of
  # /etc/resolver ("openat ts.net: path escapes from parent"), so the write
  # fails and `tailscale status` reports a permanent health warning on every
  # machine while MagicDNS config is left stale.
  #
  # Listing tailscaled's content in knownSha256Hashes only silenced the
  # activation abort: a known hash means "OK to overwrite", so each rebuild
  # still reinstated the symlink and reintroduced the failure. Disabling the
  # entry makes activation ignore the path outright, leaving tailscaled's own
  # regular file ("# Added by tailscaled" plus the IPv4 and IPv6 MagicDNS
  # resolvers) in place across rebuilds.
  environment.etc."resolver/ts.net".enable = lib.mkForce false;

  # Client-side routing (exit nodes, subnet routers) works out of the box on macOS.
  # The `useRoutingFeatures` option only exists in the NixOS tailscale module
  # (it sets IP forwarding and reverse-path filtering, which are Linux-only).

  # Application firewall: block unsolicited inbound connections per app while
  # leaving outbound traffic untouched, so normal internet access and package
  # updates keep working. Stealth mode additionally drops unsolicited probes
  # (ICMP/port scans) instead of answering them.
  #
  # blockAllIncoming deliberately stays off: it would also kill peer traffic
  # that arrives over the Tailscale interface and any relayed LAN service.
  # tailscaled itself is unsigned (Nix-built), so the signed-software
  # allowances below do not cover it — postActivation allowlists it explicitly,
  # otherwise this machine would silently drop all inbound tailnet traffic.
  networking.applicationFirewall = {
    enable = true;
    blockAllIncoming = false;
    allowSigned = true;
    allowSignedApp = true;
    enableStealthMode = true;
  };

  # Pin the Ollama server to loopback. The Ollama app's "Expose Ollama to the
  # network" toggle makes `ollama serve` bind 0.0.0.0:11434 with no
  # authentication, reachable from the LAN and the tailnet. OLLAMA_HOST in the
  # GUI session environment overrides that toggle, and this agent re-applies
  # it at every login so the pin survives app updates and setting changes. To
  # share this machine's models with tailnet peers deliberately, replace
  # 127.0.0.1 with this machine's Tailscale IP — never leave it unauthenticated
  # on the LAN.
  launchd.agents.ollama-loopback-pin = lib.mkIf isDesktop {
    script = ''
      /bin/launchctl setenv OLLAMA_HOST 127.0.0.1
    '';
    serviceConfig = {
      RunAtLoad = true;
      KeepAlive = false;
      StandardOutPath = "/tmp/ollama-loopback-pin.log";
      StandardErrorPath = "/tmp/ollama-loopback-pin.log";
    };
  };

  # Auto-start the podman VM on login for all desktop Macs.
  # `podman machine start` is idempotent — exits cleanly if already running.
  # Uses `script` instead of `ProgramArguments` so nix-darwin wraps it with
  # /bin/wait4path, ensuring the Nix store is mounted before podman runs.
  # The environment PATH includes standard macOS dirs because podman internally
  # shells out to utilities like mkdir(1) and tr(1) which live in /usr/bin.
  launchd.agents.podman-machine = lib.mkIf isDesktop {
    script = ''
      exec ${pkgs.podman}/bin/podman machine start
    '';
    environment = {
      PATH = "${lib.makeBinPath [ pkgs.podman ]}:/usr/bin:/bin:/usr/sbin:/sbin";
    };
    serviceConfig = {
      RunAtLoad = true;
      KeepAlive = false;
      StandardOutPath = "/tmp/podman-machine-start.log";
      StandardErrorPath = "/tmp/podman-machine-start.log";
    };
  };

  # Keep fleet machines on the revision the workstation publishes. The
  # interactive workstation is excluded in flake.nix, where a nightly rebuild
  # would race the user and their agents. RunAtLoad must stay false: installing
  # a new generation reloads this agent, and RunAtLoad would start another
  # rebuild on every switch.
  #
  # This must be a per-user agent, not `launchd.agents`. nix-darwin writes
  # system agents to /Library/LaunchAgents and loads them as root, where
  # `launchctl load` refuses a LaunchAgents path ("Expecting a LaunchDaemons
  # path"), so a new timer would stay inert until the next GUI login.
  # `launchd.user.agents` writes to ~/Library/LaunchAgents and bootstraps it
  # through `launchctl asuser`, so activation applies the timer immediately.
  #
  # The stdout/stderr redirect points at the same file `dot rebuild` appends
  # to, so unattended and interactive runs share one history and the CLI
  # detects the redirect instead of logging every line twice.
  launchd.user.agents.dotfiles-daily-rebuild = lib.mkIf dailyRebuild {
    script = ''
      exec "$HOME/.local/bin/dot" rebuild --latest
    '';
    serviceConfig = {
      StartCalendarInterval = {
        Hour = 4;
        Minute = 30;
      };
      RunAtLoad = false;
      KeepAlive = false;
      ProcessType = "Background";
      WorkingDirectory = "/Users/${username}";
      StandardOutPath = "/Users/${username}/.local/state/dotfiles/rebuild.log";
      StandardErrorPath = "/Users/${username}/.local/state/dotfiles/rebuild.log";
    };
  };

  # Guard against runaway CPU and memory use. The script is deployed to
  # ~/.local/bin/cpu-watchdog by the `scripts` Tuckr group, and this agent
  # samples every 5 minutes from login onward.
  launchd.user.agents.cpu-watchdog = {
    script = ''
      exec /bin/bash "/Users/${username}/.local/bin/cpu-watchdog" run
    '';
    serviceConfig = {
      RunAtLoad = true;
      KeepAlive = false;
      StartInterval = 300;
      ProcessType = "Background";
      StandardOutPath = "/Users/${username}/.local/state/cpu-watchdog/launchd.out.log";
      StandardErrorPath = "/Users/${username}/.local/state/cpu-watchdog/launchd.err.log";
    };
  };

  # Prune idle Rust target/ directories every 30 minutes. The script is
  # deployed to ~/.local/share/secscan/target-prune.sh by the `scripts` Tuckr
  # group and redirects its own output to prune.log.
  launchd.user.agents.secscan-prune = {
    script = ''
      exec /bin/zsh "$HOME/.local/share/secscan/target-prune.sh"
    '';
    serviceConfig = {
      RunAtLoad = false;
      KeepAlive = false;
      StartInterval = 1800;
      ProcessType = "Background";
    };
  };

  # When Tailscale cannot establish a direct path it falls back to a DERP
  # relay, and raw `tailscale nc` SSH connections intermittently fail or drop
  # long-running commands. Re-run NAT traversal periodically while relayed so
  # the machine keeps trying to restore a direct path. `debug restun` is
  # low-impact compared with restarting tailscaled (which would drop SSH).
  launchd.agents.tailscale-direct-watchdog = {
    script = ''
      TS="${pkgs.tailscale}/bin/tailscale"
      state="/tmp/tailscale-direct-watchdog.last"
      # Probe the workstation that runs fleet maintenance. `Self.Relay` is
      # always populated (even on direct machines), so use the ping result:
      # a relayed path prints "via DERP", a direct one prints the address.
      # `tailscale ping` exits nonzero when it cannot establish a direct path,
      # which is exactly the relayed case we need to act on. Do not treat that
      # as a failure: inspect the output instead.
      out="$("$TS" ping -c 1 --timeout 2s macbookpro 2>&1)"
      case "$out" in
        *"via DERP"*) : ;;
        *) exit 0 ;;
      esac
      now="$(/bin/date +%s)"
      last="$(/bin/cat "$state" 2>/dev/null || echo 0)"
      [ $((now - last)) -lt 300 ] && exit 0
      printf '%s\n' "$now" > "$state"
      "$TS" debug restun >/dev/null 2>&1
      echo "$(/bin/date) to macbookpro via DERP; restun"
    '';
    serviceConfig = {
      RunAtLoad = true;
      StartInterval = 600;
      StandardOutPath = "/tmp/tailscale-direct-watchdog.log";
      StandardErrorPath = "/tmp/tailscale-direct-watchdog.log";
    };
  };

  # Raise system-wide file descriptor limits from the macOS default of 256.
  # Without this, nix builds and tools like devenv frequently hit "Too many open
  # files". The daemon runs as root at boot so it can raise kernel ceilings and
  # the system-wide launchd default; per-shell soft limits are set separately in
  # shellInit (POSIX shells) and the Nushell env.nu.
  launchd.daemons.limit-maxfiles = {
    script = ''
      /sbin/sysctl -w kern.maxfiles=524288 2>/dev/null || true
      /sbin/sysctl -w kern.maxfilesperproc=524288 2>/dev/null || true
      /bin/launchctl limit maxfiles 524288 1048576 2>/dev/null || true
    '';
    serviceConfig = {
      RunAtLoad = true;
      KeepAlive = false;
      SoftResourceLimits.NumberOfFiles = 524288;
      HardResourceLimits.NumberOfFiles = 1048576;
    };
  };

  # Global sudo timestamp so credentials are shared across all processes.
  # Required because nix-darwin's Homebrew module runs `brew bundle` in a
  # different process tree during activation, and brew's internal `sudo`
  # calls (for cask installs) need to reuse the cached credentials.
  # Note: on sudo 1.9+, `!tty_tickets` only gives ppid-based timestamps
  # which don't survive across different process trees. `timestamp_type=global`
  # is the correct setting for this use case.
  # `timestamp_timeout` is set to 15 minutes so a single authentication
  # covers the nix-darwin rebuild without prompting again.
  # `secure_path` makes sudo resolve every privileged binary from root-owned
  # directories only. Without it, sudo inherits the caller's PATH, where
  # user-writable directories (~/.local/bin, ~/.nix-profile/bin) are prepended
  # by the shell and `dot rebuild` — a shim planted there by anything running
  # as this user would execute as root on the next rebuild or clean.
  # macOS ships no distro secure_path default, so it is set explicitly. Keep
  # this list in sync with privilegedPathEnv() in cli/lib/config.ts.
  security.sudo.extraConfig = ''
    Defaults timestamp_type=global
    Defaults timestamp_timeout=15
    Defaults secure_path="/run/current-system/sw/bin:/nix/var/nix/profiles/default/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  ''
  + lib.optionalString unattendedSudo ''
    # Passwordless sudo so this machine can be administered unattended over
    # SSH (Tailscale): `ssh <host> 'dot rebuild --latest'` has no TTY to
    # answer a password prompt, and `nh darwin switch` shells out to sudo
    # repeatedly (activation script, brew bundle cask installs,
    # softwareupdate), so a cached timestamp alone cannot carry a headless
    # rebuild — brew resets the sudo timestamp mid-activation and a prompt
    # kills the run. (The managed Homebrew runtime is patched in flake.nix —
    # brewKeepSudoTimestamp — so it no longer wipes the timestamp during
    # activation; stock brew still does, and no cached timestamp can survive
    # an SSH session with no TTY to type the first password into.)
    #
    # Security tradeoff: any code running as this user can escalate to root
    # without a password. Only enable this via `unattendedSudo = true` in
    # machine.nix on headless fleet machines that are administered
    # unattended; it is intentionally off for interactive workstations.
    ${username} ALL=(ALL) NOPASSWD: ALL
  '';

  # Enable zsh system-wide
  programs.zsh.enable = true;

  # Register nushell as a valid login shell (adds to /etc/shells)
  environment.shells = with pkgs; [
    bashInteractive
    zsh
    nushell
  ];

  # Set XDG_CONFIG_HOME so nushell uses ~/.config/nushell/ on macOS
  # (without this, nushell defaults to ~/Library/Application Support/nushell/)
  environment.variables.XDG_CONFIG_HOME = "$HOME/.config";

  # Raise file descriptor limit for all login shells.
  # macOS default is 256 which causes "Too many open files" errors during
  # nix builds, devenv, and other heavy workloads.
  # The system-wide limit is set separately via launchd.daemons.limit-maxfiles.
  environment.shellInit = ''
    ulimit -n 524288 2>/dev/null || ulimit -n 65536 2>/dev/null || true
  '';

  system.activationScripts.applications.text =
    let
      env = pkgs.buildEnv {
        name = "system-applications";
        paths = config.environment.systemPackages;
        pathsToLink = [ "/Applications" ];
      };
    in
    pkgs.lib.mkForce ''
      # Set up applications.
      echo "==> Setting up /Applications..." >&2
      rm -rf /Applications/Nix\ Apps
      mkdir -p /Applications/Nix\ Apps
      find ${env}/Applications -maxdepth 1 -type l -exec readlink '{}' + |
      while IFS= read -r src; do
        app_name=$(basename "$src")
        echo "aliasing $src" >&2
        ${pkgs.mkalias}/bin/mkalias "$src" "/Applications/Nix Apps/$app_name"
      done
    '';

  # Necessary for using flakes on this system.
  nix.settings.experimental-features = "nix-command flakes";

  # Use the official Nix binary cache to avoid building from source
  nix.settings.substituters = [
    "https://cache.nixos.org"
    "https://cache.flakehub.com"
  ];

  # devenv is installed from its own flake (see home.nix) and publishes its
  # builds to cachix. Without these, the package builds from source on every
  # devenv release. Matches the nixConfig declared by github:cachix/devenv.
  nix.settings.extra-substituters = [
    "https://devenv.cachix.org"
    "https://cachix.cachix.org"
  ];
  nix.settings.extra-trusted-public-keys = [
    "devenv.cachix.org-1:w1cLUi8dv3hnoSPGAuibQv+f9TZLr6cv/Hm9XgU50cw="
    "cachix.cachix.org-1:eWNHQldwUO7G2VkjpnjDbWwy4KQ/HNxht7H4SSoMckM="
  ];

  # Keep fish intentionally disabled by default.
  # Enable alternative shell support in nix-darwin when you want Fish available.
  # programs.fish.enable = true;

  # Set Git commit hash for darwin-version.
  # Disabled here because version tracking is handled elsewhere in this flake-based setup.
  # system.configurationRevision = self.rev or self.dirtyRev or null;

  # Used for backwards compatibility, please read the changelog before changing.
  # $ darwin-rebuild changelog
  system.stateVersion = 6;

  # The platform is inherited from flake.nix darwinSystem configuration
  # No need to set nixpkgs.hostPlatform here as it's set at the flake level

  system.defaults = {
    dock = {
      autohide = true;
      autohide-delay = 0.0;
      autohide-time-modifier = 0.15;
      expose-group-apps = true;
      launchanim = false;
      mineffect = "scale";
      minimize-to-application = true;
      mru-spaces = false;
      orientation = "bottom";
      show-recents = false;
      showhidden = true;
      static-only = false;
      tilesize = 48;
      wvous-tl-corner = 1;
      wvous-tr-corner = 1;
      wvous-bl-corner = 1;
      wvous-br-corner = 1;

      # Minimal Dock: fresh machines only pin the terminal (Finder is always
      # pinned by macOS itself). Ghostty is installed by the cask during the
      # same rebuild, so the icon resolves on first activation. Add more apps
      # by appending their /Applications paths here.
      persistent-apps = [
        "/Applications/Ghostty.app"
      ];
    };

    finder = {
      _FXShowPosixPathInTitle = true;
      _FXSortFoldersFirst = true;
      _FXSortFoldersFirstOnDesktop = true;
      AppleShowAllExtensions = false;
      AppleShowAllFiles = true;
      CreateDesktop = true;
      FXDefaultSearchScope = "SCcf";
      FXEnableExtensionChangeWarning = false;
      FXPreferredViewStyle = "clmv";
      FXRemoveOldTrashItems = true;
      QuitMenuItem = true;
      ShowExternalHardDrivesOnDesktop = true;
      ShowHardDrivesOnDesktop = false;
      ShowMountedServersOnDesktop = false;
      ShowPathbar = true;
      ShowRemovableMediaOnDesktop = true;
      ShowStatusBar = true;
    };

    NSGlobalDomain = {
      # Keyboard
      ApplePressAndHoldEnabled = false;
      InitialKeyRepeat = 15;
      KeyRepeat = 2;
      AppleKeyboardUIMode = 3;

      # Appearance
      AppleInterfaceStyle = "Dark";
      AppleInterfaceStyleSwitchesAutomatically = false;
      AppleFontSmoothing = 1;
      NSUseAnimatedFocusRing = false;

      # Scrolling & navigation
      "com.apple.swipescrolldirection" = true;
      AppleEnableSwipeNavigateWithScrolls = true;
      AppleShowScrollBars = "WhenScrolling";
      NSScrollAnimationEnabled = true;

      # Trackpad & mouse
      "com.apple.mouse.tapBehavior" = 1;
      "com.apple.trackpad.enableSecondaryClick" = true;
      "com.apple.trackpad.forceClick" = true;
      "com.apple.trackpad.scaling" = 1.0;

      # Disable all autocorrect
      NSAutomaticCapitalizationEnabled = false;
      NSAutomaticDashSubstitutionEnabled = false;
      NSAutomaticPeriodSubstitutionEnabled = false;
      NSAutomaticQuoteSubstitutionEnabled = false;
      NSAutomaticSpellingCorrectionEnabled = false;
      NSAutomaticInlinePredictionEnabled = false;

      # Expanded dialogs by default
      NSNavPanelExpandedStateForSaveMode = true;
      NSNavPanelExpandedStateForSaveMode2 = true;
      PMPrintingExpandedStateForPrint = true;
      PMPrintingExpandedStateForPrint2 = true;
      NSDocumentSaveNewDocumentsToCloud = false;

      # Sound
      "com.apple.sound.beep.feedback" = 0;

      # Units & time
      AppleICUForce24HourTime = true;
      AppleMeasurementUnits = "Centimeters";
      AppleMetricUnits = 1;
      AppleTemperatureUnit = "Celsius";

      # Windows
      AppleWindowTabbingMode = "always";
      NSWindowShouldDragOnGesture = true;
      AppleShowAllExtensions = false;
      _HIHideMenuBar = false;
    };

    trackpad = {
      Clicking = true;
      Dragging = false;
      TrackpadRightClick = true;
      TrackpadThreeFingerDrag = true;
      TrackpadThreeFingerTapGesture = 2;
      ActuationStrength = 1;
      FirstClickThreshold = 1;
      SecondClickThreshold = 1;
    };

    screencapture = {
      disable-shadow = true;
      location = "~/Pictures/Screenshots";
      type = "png";
      show-thumbnail = true;
    };

    controlcenter = {
      BatteryShowPercentage = true;
      Bluetooth = true;
      Sound = true;
    };

    menuExtraClock = {
      IsAnalog = true;
      Show24Hour = true;
      ShowDate = 1;
      ShowDayOfMonth = true;
      ShowDayOfWeek = true;
      ShowSeconds = false;
    };

    spaces.spans-displays = false;

    loginwindow = {
      GuestEnabled = false;
      DisableConsoleAccess = true;
    };

    WindowManager = {
      GloballyEnabled = false;
      EnableStandardClickToShowDesktop = false;
      EnableTiledWindowMargins = true;
      EnableTilingByEdgeDrag = true;
      EnableTilingOptionAccelerator = true;
      EnableTopTilingByEdgeDrag = true;
      StandardHideDesktopIcons = false;
      StandardHideWidgets = false;
    };

    # Automatically install macOS software updates (security patches, OS upgrades).
    # This enables System Preferences → Software Update → "Automatically keep
    # my Mac up to date" and installs available updates automatically.
    SoftwareUpdate.AutomaticallyInstallMacOSUpdates = true;
  };

  # Enforce minimum macOS version during system activation.
  # Prints a warning if the running macOS version is below the minimum.
  # Security patches are critical — running an outdated macOS version leaves
  # the system vulnerable. Set minimumVersion to the oldest supported release.
  #
  # nix-darwin only runs a fixed set of activation script names (preActivation,
  # postActivation, and its own phases); a custom name such as
  # `minimumMacOSVersion` is silently ignored, so this hooks preActivation.
  system.activationScripts.preActivation.text =
    let
      minimumVersion = "26.5"; # macOS 26.5+
    in
    ''
      CURRENT=$(/usr/bin/sw_vers -productVersion)
      MAJOR=$(echo "$CURRENT" | cut -d. -f1)
      MINOR=$(echo "$CURRENT" | cut -d. -f2)
      REQ_MAJOR=$(echo "${minimumVersion}" | cut -d. -f1)
      REQ_MINOR=$(echo "${minimumVersion}" | cut -d. -f2)
      if [ "$MAJOR" -lt "$REQ_MAJOR" ] || { [ "$MAJOR" -eq "$REQ_MAJOR" ] && [ "$MINOR" -lt "$REQ_MINOR" ]; }; then
        echo >&2 ""
        echo >&2 "⚠️  WARNING: macOS version $CURRENT is below minimum ${minimumVersion}"
        echo >&2 "    macOS 26.5+ is required for security compliance."
        echo >&2 "    Run: dot rebuild --rebuild-os"
        echo >&2 ""
      fi
    '';

  # ── Always-on mode ──────────────────────────────────────────────────────
  # When alwaysOn=true and running macOS, the machine never sleeps and the
  # screensaver activates instead.  Intended for always-plugged-in desktops
  # and servers (e.g. Mac Mini) that must stay reachable at all times.
  #
  # • Computer sleep  → never (system stays fully awake)
  # • Display sleep   → 10 min (saves power, triggers screensaver)
  # • Hard disk sleep  → never
  # • Power loss       → restart automatically when power returns
  # • Screensaver      → enabled with password lock after 5 s grace
  #   (uses the default macOS screensaver — Aerial on supported machines)
  #
  # Uses pmset directly instead of nix-darwin's power.sleep module because
  # that module uses `systemsetup`, which doesn't persist settings across
  # reboots on Apple Silicon. Similarly, system.defaults.screensaver has
  # known reliability issues (nix-darwin #908, #1207).
  #
  # This must hook postActivation: nix-darwin ignores custom activation script
  # names, which is why an earlier `activationScripts.alwaysOn` never ran and
  # self-hosted runners kept dropping offline while the machines slept.
  system.activationScripts.postActivation.text =
    lib.optionalString (alwaysOn && pkgs.stdenv.hostPlatform.isDarwin) ''
      echo "==> Configuring always-on power management (pmset)..."
      /usr/bin/pmset -a sleep 0 displaysleep 10 disksleep 0 autorestart 1
      echo "==> Enabling screensaver password lock..."
      # Activation runs as root; write the user's per-host preferences.
      /usr/bin/sudo -u ${username} /usr/bin/defaults -currentHost write com.apple.screensaver askForPassword -int 1
      /usr/bin/sudo -u ${username} /usr/bin/defaults -currentHost write com.apple.screensaver askForPasswordDelay -int 5
    ''
    + lib.optionalString pkgs.stdenv.hostPlatform.isDarwin ''
      echo "==> Allowing tailscaled through the application firewall..."
      _tailscaled="${pkgs.tailscale}/bin/tailscaled"
      _tailscaled_resolved="$(/usr/bin/readlink -f "$_tailscaled" 2>/dev/null || echo "$_tailscaled")"
      # Allow both the profile symlink and the resolved store binary; the
      # firewall matches paths, and a blocked daemon forces DERP relays.
      for _ts in "$_tailscaled" "$_tailscaled_resolved"; do
        /usr/libexec/ApplicationFirewall/socketfilterfw --add "$_ts" >/dev/null 2>&1 || true
        /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp "$_ts" >/dev/null 2>&1 || true
        /usr/libexec/ApplicationFirewall/socketfilterfw --unblock "$_ts" >/dev/null 2>&1 || true
      done
      unset _ts _tailscaled _tailscaled_resolved
    ''
    + lib.optionalString pkgs.stdenv.hostPlatform.isDarwin ''
      echo "==> Exposing the Claude CLI to non-interactive shells..."
      # home-manager owns the wrapper at ~/.local/bin/claude. Non-interactive
      # SSH commands get /usr/local/bin:/usr/bin:/bin, so link it there for
      # T3's Claude provider probe.
      /bin/mkdir -p /usr/local/bin
      /bin/ln -sfn "/Users/${username}/.local/bin/claude" /usr/local/bin/claude
    '';
}

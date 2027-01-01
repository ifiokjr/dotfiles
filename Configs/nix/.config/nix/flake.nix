{
  description = "System flake";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    # Last known-good nixpkgs, for packages current unstable cannot build. The
    # rev in the URL stops `nix flake update` from moving it.
    nixpkgs-holdback.url = "github:NixOS/nixpkgs/1e69be93f90631933f1b6cb823bc985c152d2575";
    darwin.url = "github:nix-darwin/nix-darwin/master";
    darwin.inputs.nixpkgs.follows = "nixpkgs";
    home-manager.url = "github:nix-community/home-manager/master";
    home-manager.inputs.nixpkgs.follows = "nixpkgs";
    ifiokjr-nixpkgs = {
      url = "github:ifiokjr/nixpkgs";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # devenv 2.x's terminal UI is built against the libghostty-vt from
    # devenv's own nixpkgs pin. Do NOT follow our nixpkgs here: while
    # nixpkgs#563205 is open, its libghostty-vt is older than what devenv
    # expects, and the ABI mismatch makes `devenv shell` fail with
    # `terminal error: invalid value` (cachix/devenv#3183).
    #
    # Held at this rev (2026-11-19): devenv-proxy (the pingora-based proxy
    # crate) has no nix openssl in its darwin build inputs, so a local build
    # cannot link (-lssl is stripped by purity enforcement after openssl-sys
    # probes Homebrew). It never built locally — the artifact always came
    # from FlakeHub Cache, whose anonymous reads now 401. Rebuilds pass
    # again once the cache reads authenticate (register the GitHub account
    # at flakehub.com) or upstream adds darwin openssl to the crate; unpin
    # when either lands.
    devenv.url = "github:ifiokjr/devenv/89196027e37714506e5730db4c826c090a61b045";
    nix-homebrew.url = "github:zhaofengli/nix-homebrew";
    # nix-homebrew pins its own brew-src input to a fixed Homebrew release,
    # but the taps above advance daily and can adopt cask DSL changes newer
    # than that release (e.g. `zap :not_required`), which aborts every
    # activation with "invalid 'zap' stanza". Track Homebrew directly so
    # `dot rebuild --update` moves the parser and the taps together.
    brew-src = {
      url = "github:Homebrew/brew/main";
      flake = false;
    };
    nix-homebrew.inputs.brew-src.follows = "brew-src";
    # Declarative tap management
    homebrew-core = {
      url = "github:homebrew/homebrew-core";
      flake = false;
    };
    homebrew-cask = {
      url = "github:homebrew/homebrew-cask";
      flake = false;
    };
    homebrew-bundle = {
      url = "github:homebrew/homebrew-bundle";
      flake = false;
    };
  };

  outputs =
    inputs@{
      self,
      darwin,
      home-manager,
      nixpkgs,
      nixpkgs-holdback,
      ifiokjr-nixpkgs,
      devenv,
      nix-homebrew,
      brew-src,
      homebrew-core,
      homebrew-cask,
      homebrew-bundle,
    }:
    let
      lib = nixpkgs.lib;

      supportedSystems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];

      forAllSystems =
        f:
        builtins.listToAttrs (
          map (system: {
            name = system;
            value = f system;
          }) supportedSystems
        );

      # bun 1.4.5 (released 2026-11-19) is not in nixpkgs yet: both
      # nixpkgs-unstable and master still ship 1.4.4, so a flake update cannot
      # reach it. Pin the official release archives ahead of nixpkgs here.
      #
      # The version gate keeps nixpkgs authoritative: once nixpkgs ships bun
      # 1.4.5 or newer this overlay does nothing, and it can be deleted along
      # with its `sharedOverlays` entry.
      #
      # Hashes come from `nix store prefetch-file --json <url>` and match the
      # release's SHASUMS256.txt. x64 uses the `baseline` archives, the same
      # variant nixpkgs selects for x86_64-linux.
      bunOverlay =
        _final: prev:
        let
          version = "1.4.5";
          sources = {
            "aarch64-darwin" = prev.fetchurl {
              url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-darwin-aarch64.zip";
              hash = "sha256-tda8LhPK8U5XyJZh6J79Bz/xYWW0G/5DiCYWQQYJzRA=";
            };
            "x86_64-darwin" = prev.fetchurl {
              url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-darwin-x64-baseline.zip";
              hash = "sha256-+wEhc5p+gOdRG2v+TSEWQitIuhigE6yt7wxCU0jpWJE=";
            };
            "aarch64-linux" = prev.fetchurl {
              url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-aarch64.zip";
              hash = "sha256-GGVqO/DqVkH1eWrkITt1JVV5pwoP3tLzN5M3hVaM34Q=";
            };
            "x86_64-linux" = prev.fetchurl {
              url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-x64-baseline.zip";
              hash = "sha256-3LI6GKHC//EtV7zvaW27tC62f94p9DgW7LWVRZokxGM=";
            };
          };
        in
        {
          # The gate belongs in the value, not in `optionalAttrs`: an overlay
          # must not force `prev` while deciding which attributes it defines,
          # or the package-set fixpoint recurses.
          bun =
            if prev.lib.versionOlder prev.bun.version version then
              prev.bun.overrideAttrs (old: {
                inherit version;
                src =
                  sources.${prev.stdenv.hostPlatform.system}
                    or (throw "Unsupported system: ${prev.stdenv.hostPlatform.system}");
                # nixpkgs derives `meta.platforms` and its update script from
                # `passthru.sources`, so keep it in sync with `src`.
                passthru = (old.passthru or { }) // {
                  inherit sources;
                };
                # nixpkgs only pins the unpacked directory for aarch64-darwin;
                # the x86_64-darwin archive needs the same treatment.
                sourceRoot = prev.lib.attrByPath [ prev.stdenv.hostPlatform.system ] null {
                  aarch64-darwin = "bun-darwin-aarch64";
                  x86_64-darwin = "bun-darwin-x64-baseline";
                };
              })
            else
              prev.bun;
        };

      # Helper function to create configurations for a specific user.
      # Darwin-specific package workarounds are applied as an overlay so every
      # consumer (including setup bootstrap and CI) benefits.
      darwinWorkaroundsOverlay =
        final: prev:
        prev.lib.optionalAttrs prev.stdenv.hostPlatform.isDarwin {
          # Work around intermittent ast-grep check failures on Darwin
          # (`Illegal byte sequence (os error 92)`) during source builds.
          ast-grep = prev.ast-grep.overrideAttrs (_: {
            doCheck = false;
          });

          # cctools ld 1010.6 crashes while linking Starship from source on
          # macOS 26, even without cargo-auditable metadata. Use Starship's
          # hash-pinned official Darwin binary until cctools is fixed upstream.
          # The overlay is explicitly versioned rather than tracking
          # `prev.starship.version`: a nixpkgs bump must not reuse an older
          # release's fixed-output path with stale hashes. The versioned
          # `src.name` and the install-phase version assertion make a stale
          # pin fail the build, and CI's `ci-starship` artifact job proves the
          # pinned artifact builds before a fleet rebuild sees it. The Intel
          # leg waits on nixpkgs support for x86_64-darwin. Drop the overlay
          # once an upstream source build succeeds on macOS 26.
          starship =
            let
              version = "1.28.0";
              release =
                if prev.stdenv.hostPlatform.isAarch64 then
                  {
                    target = "aarch64-apple-darwin";
                    hash = "sha256-IWtBKFpOB7qAKezD4IT3xpUYbCdPSuFX2Hh94l2TSY4=";
                  }
                else
                  {
                    target = "x86_64-apple-darwin";
                    hash = "sha256-vU7KnBWTj4SAAujIezPVpusV1BJuIASUgrvRGGYjpVw=";
                  };
            in
            prev.stdenvNoCC.mkDerivation {
              inherit (prev.starship) pname;
              inherit version;
              src = prev.fetchurl {
                name = "starship-${version}-${release.target}.tar.gz";
                url = "https://github.com/starship/starship/releases/download/v${version}/starship-${release.target}.tar.gz";
                inherit (release) hash;
              };
              dontUnpack = true;
              nativeBuildInputs = [ prev.installShellFiles ];
              installPhase = ''
                runHook preInstall
                tar -xzf $src
                install -Dm755 starship $out/bin/starship
                test "$("$out/bin/starship" --version | head -n 1)" = "starship ${version}"
                installShellCompletion --cmd starship \
                  --bash <($out/bin/starship completions bash) \
                  --fish <($out/bin/starship completions fish) \
                  --zsh <($out/bin/starship completions zsh)
                runHook postInstall
              '';
              meta = prev.starship.meta;
            };

          # clang 23 rejects MacNative.m declaring IOSurfaceRef (already a
          # pointer) as a pointer to it. gfxstream sits under podman so it fails
          # the whole system. Same fix as
          # https://github.com/NixOS/nixpkgs/pull/607718; the guard makes this
          # a no-op once nixpkgs carries that fix, after which it can be
          # deleted. Older clang builds the upstream package, which is
          # prebuilt, so it is left alone.
          gfxstream = prev.gfxstream.overrideAttrs (
            old:
            prev.lib.optionalAttrs (
              prev.lib.versionAtLeast prev.stdenv.cc.version "22"
              && !prev.lib.hasInfix "MacNative.m" (old.postPatch or "")
            ) {
              postPatch = (old.postPatch or "") + ''
                substituteInPlace host/gl/glestranslator/EGL/MacNative.m \
                  --replace-warn 'IOSurfaceRef* surface = (IOSurfaceRef*)iosurface;' \
                    'IOSurfaceRef surface = (IOSurfaceRef)iosurface;'
              '';
            }
          );

          # vfkit is used as-is: the pinned nixpkgs has vfkit 0.6.3 and krunkit
          # prebuilt on cache.nixos.org, so the local cctools `ld` crash on
          # macOS 26 (which an earlier override worked around) never runs.
          # Hiding vfkit left podman unable to start applehv machines.

          # direnv's GNUmakefile unconditionally enables `-linkmode=external`
          # on Darwin, but nixpkgs builds direnv with `CGO_ENABLED=0`.
          # Remove that linker flag so static non-CGO builds succeed again.
          # Two releases also need their checks disabled on Darwin: 2.37.1 can
          # hang indefinitely in checkPhase after a nixpkgs update, and 2.38.2
          # runs a timing-sensitive shell test suite whose `direnv export bash`
          # hooks hit the "taking a while to execute" timeout under heavy
          # parallel rebuild load, exiting 2 and aborting the whole rebuild.
          # The gate keeps checks running once a later release fixes either.
          direnv = prev.direnv.overrideAttrs (
            old:
            {
              postPatch = (old.postPatch or "") + ''
                substituteInPlace GNUmakefile \
                  --replace-warn "GO_LDFLAGS += -linkmode=external" ""
              '';
            }
            //
              prev.lib.optionalAttrs
                (prev.lib.elem prev.direnv.version [
                  "2.37.1"
                  "2.38.2"
                ])
                {
                  doCheck = false;
                }
          );

          # atuin 18.24.4 fails its daemon e2e test suite on Darwin
          # (`e2e_ai_sessions`: 3 of 47 tests fail inside the build sandbox).
          # Skip checks until nixpkgs updates to a fixed revision.
          atuin = prev.atuin.overrideAttrs (
            old:
            prev.lib.optionalAttrs (prev.lib.elem old.version [ "18.24.4" ]) {
              doCheck = false;
            }
          );

          # Nushell 0.112.1 currently fails Darwin sandboxed REPL tests with
          # permission errors while checking `env_shlvl_in_repl` and
          # `env_shlvl_in_exec_repl`. Skip checks until nixpkgs updates to a
          # fixed revision.
          #
          # Every version is also wrapped to sanitize an inherited PWD before
          # the real binary starts. Nushell trusts the PWD env var over
          # getcwd(3) and validates it instead of canonicalizing it, so any
          # parent that spawns `nu` with a trailing slash in PWD (some editor
          # and terminal integrations do this when opening a workspace
          # directory) bricks the shell at startup with "$env.PWD contains
          # trailing slashes"; there is no in-session recovery because even
          # `cd` needs a valid cwd. Trailing slashes are stripped, and a
          # non-absolute PWD is unset so nushell falls back to the real working
          # directory.
          nushell =
            let
              nushell' =
                if prev.nushell.version == "0.112.1" then
                  prev.nushell.overrideAttrs (_: {
                    doCheck = false;
                  })
                else
                  prev.nushell;
              # replaceVars injects the unwrapped store path at build time,
              # so the wrapper works no matter how it is invoked (PATH,
              # login shell symlink, shebang) and keeps a symlink-proof
              # absolute reference to the real binary.
              nu-sanitize-pwd =
                prev.replaceVars
                  (prev.writeText "nu-sanitize-pwd.sh" ''
                    #!/bin/sh
                    # Sanitize an inherited PWD for nushell. Rationale lives in
                    # the darwinWorkaroundsOverlay in flake.nix.
                    case $PWD in
                      /*) ;;
                      *) unset PWD ;;
                    esac
                    if [ -n "''${PWD+x}" ]; then
                      while :; do
                        case $PWD in
                          /) break ;;
                          */) PWD=''${PWD%/} ;;
                          *) break ;;
                        esac
                      done
                      export PWD
                    fi
                    exec "@nu@" "$@"
                  '')
                  {
                    nu = "${nushell'}/bin/nu";
                  };
            in
            prev.symlinkJoin {
              name = "${nushell'.name}-pwd-sanitized";
              paths = [ nushell' ];
              inherit (nushell') version;
              meta = nushell'.meta or { };
              passthru = nushell'.passthru or { };
              postBuild = ''
                # Replace the bin/nu symlink with the sanitizer wrapper; the
                # rest of the package (man pages, etc.) stays symlinked.
                rm "$out/bin/nu"
                install -m755 ${nu-sanitize-pwd} "$out/bin/nu"
              '';
            };
        };

      # Packages taken from `nixpkgs-holdback`. Remove an entry once unstable
      # builds it again; drop the input when none are left.
      holdbackOverlay =
        _final: prev:
        let
          held = nixpkgs-holdback.legacyPackages.${prev.stdenv.hostPlatform.system};
        in
        {
          # 0.7.1 vendors sqlx-postgres 0.7.4, which rustc 1.100 rejects
          # (never-type fallback). Same version, prebuilt on cache.nixos.org.
          inherit (held) lsp-ai;
        };

      # Overlay consulted by `dot rebuild`'s auto-recovery: when an upstream
      # package's test suite fails in the sandboxed Nix build (e.g. setuid /
      # permission tests that can't pass as non-root `nixbld`), the rebuild
      # wrapper re-runs the switch with `DOT_DISABLE_CHECKS_PKGS` set to the
      # failing package names. This overlay then sets `doCheck = false` for those
      # packages so the build completes and activation proceeds, after which the
      # wrapper prints a clear warning telling you to add a permanent workaround
      # in `darwinWorkaroundsOverlay`. Requires `--impure` (already used by the
      # rebuild command) because `builtins.getEnv` is impure.
      disableChecksOverlay =
        final: prev:
        let
          raw = builtins.getEnv "DOT_DISABLE_CHECKS_PKGS";
          names = prev.lib.filter (s: s != "") (prev.lib.splitString " " raw);
          disable =
            acc: name:
            if prev ? ${name} then
              acc
              // {
                ${name} = prev.${name}.overrideAttrs (_: {
                  doCheck = false;
                });
              }
            else
              acc;
        in
        prev.lib.foldl' disable prev names;

      # Every package set this flake builds shares one overlay list so a new
      # overlay reaches the darwin configs, the standalone home-manager
      # configs, `packages`, and `formatter` without being repeated.
      sharedOverlays = [
        bunOverlay
        darwinWorkaroundsOverlay
        holdbackOverlay
        disableChecksOverlay
      ];

      # Homebrew's sudo availability check (utils/sudo.sh) probes sudo by
      # running `sudo --reset-timestamp` and `sudo -n -k -l`, which wipes the
      # cached credentials before every privileged cask operation. `brew
      # bundle` spawns one brew process per cask install/zap, so on the first
      # rebuild with real privileged work (cask installs + `cleanup = "zap"`)
      # each operation prompted for the password again — activation aborted in
      # a Password: storm even though darwin.nix sets `timestamp_type=global`
      # precisely so one authentication covers the whole rebuild.
      #
      # Patch the probes to be non-destructive (`sudo -n -l`): same capability
      # and error detection, but the timestamp from the password typed at the
      # start of `dot rebuild` survives and every brew process reuses it.
      # Applied before nix-homebrew's own patching via nix-homebrew.package.
      brewKeepSudoTimestamp =
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          version = "main-${builtins.substring 0 8 brew-src.rev}";
        in
        pkgs.runCommandLocal "brew-${version}"
          {
            # nix-homebrew's patchBrew stamps HOMEBREW_VERSION from this.
            passthru.version = version;
          }
          ''
            cp -r '${brew-src}' "$out"
            sudoSh="$out/Library/Homebrew/utils/sudo.sh"
            if [ -f "$sudoSh" ]; then
              chmod u+w "$(dirname "$sudoSh")" "$sudoSh"
              substituteInPlace "$sudoSh" \
                --replace-fail '"''${SUDO}" --reset-timestamp' '"''${SUDO}" -n -l' \
                --replace-fail '"''${SUDO}" -n -k -l' '"''${SUDO}" -n -l'
            else
              echo "warning: brew utils/sudo.sh not found; sudo-timestamp patch skipped" >&2
            fi
          '';

      # Machines that must never rebuild themselves unattended: interactive
      # workstations where the user and their agents are actively working.
      # Every other machine rebuilds from origin/main every night.
      autoRebuildExcludedHosts = [ "bring-the-heat-yo" ];

      mkDarwinConfig =
        {
          system ? "aarch64-darwin",
          username,
          hostname ? null,
          lite ? false,
          isDesktop ? false,
          alwaysOn ? false,
          unattendedSudo ? false,
          dailyRebuild ? false,
          presets ? [ ],
        }:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        darwin.lib.darwinSystem {
          inherit system;
          modules = [
            ./darwin.nix
            nix-homebrew.darwinModules.nix-homebrew
            { nix-homebrew.package = brewKeepSudoTimestamp system; }
            {
              _module.args = {
                inherit
                  username
                  hostname
                  lite
                  isDesktop
                  alwaysOn
                  unattendedSudo
                  dailyRebuild
                  presets
                  ifiokjr-nixpkgs
                  homebrew-core
                  homebrew-cask
                  homebrew-bundle
                  ;
              };
            }
            # Integrate home-manager directly with nix-darwin
            home-manager.darwinModules.home-manager
            {
              nixpkgs.overlays = sharedOverlays;
              home-manager.useGlobalPkgs = true;
              home-manager.useUserPackages = true;
              home-manager.extraSpecialArgs = {
                inherit
                  username
                  ifiokjr-nixpkgs
                  devenv
                  lite
                  isDesktop
                  alwaysOn
                  unattendedSudo
                  dailyRebuild
                  presets
                  ;
              };
              home-manager.users.${username} = {
                imports = [ ./home.nix ];
                home.username = username;
                home.homeDirectory = "/Users/${username}";
              };
            }
          ];
        };

      # Helper to create standalone home-manager configurations (for Linux or standalone use)
      makeHomeManagerConfiguration =
        {
          system,
          username,
          lite ? false,
          isDesktop ? false,
          alwaysOn ? false,
          unattendedSudo ? false,
          dailyRebuild ? false,
          presets ? [ ],
          homeDirectory ? null,
          lockedDown ? false,
        }:
        let
          pkgs = import nixpkgs {
            inherit system;
            config.allowUnfree = true;
            overlays = sharedOverlays;
          };
          # Automatically determine home directory based on system
          finalHomeDirectory =
            if homeDirectory != null then
              homeDirectory
            else if pkgs.stdenv.hostPlatform.isLinux then
              "/home/${username}"
            else
              "/Users/${username}";
        in
        home-manager.lib.homeManagerConfiguration {
          inherit pkgs;
          extraSpecialArgs = {
            inherit
              username
              ifiokjr-nixpkgs
              devenv
              lite
              isDesktop
              alwaysOn
              unattendedSudo
              dailyRebuild
              presets
              ;
          };
          modules = [
            (if lockedDown then ./locked-down-home.nix else ./home.nix)
            {
              home = {
                homeDirectory = finalHomeDirectory;
                inherit username;
                stateVersion = "25.11";
              };
            }
          ];
        };

      # Keep the installation choice independent of the generated identity.
      # An invalid local file must never fall back to the workstation modules.
      localMachine = builtins.getEnv "HOME" + "/.config/dotfiles-local/machine.nix";
      lockedDown =
        builtins.getEnv "HOME" != ""
        && (
          builtins.pathExists localMachine
          || builtins.pathExists (builtins.getEnv "HOME" + "/.local/state/dotfiles/locked-down")
        );

      # Load machine-specific configuration from machine.nix
      # This file is gitignored and should exist at the flake location
      #
      # Since machine.nix is gitignored, it won't be copied to the Nix store.
      # We use impure evaluation to read from NIX_USER_CONFIG_DIR (set by rebuild script)
      # or fall back to the flake's directory via self.outPath + "/machine.nix"
      loadMachineConfig =
        let
          # Prefer the explicit user config directory passed by rebuild/setup.
          configDir = builtins.getEnv "NIX_USER_CONFIG_DIR";
          homeDir = builtins.getEnv "HOME";
          candidatePaths = builtins.filter (path: path != "") [
            (if configDir != "" then configDir + "/machine.nix" else "")
            # Some CI/home-manager entry points do not preserve
            # NIX_USER_CONFIG_DIR, but HOME remains available with --impure.
            (if homeDir != "" then homeDir + "/.config/nix/machine.nix" else "")
            # Backwards-compatible fallback for callers that keep machine.nix
            # next to the flake itself.
            (self.outPath + "/machine.nix")
          ];
          configPath = builtins.head (builtins.filter builtins.pathExists candidatePaths);
        in
        if lockedDown then
          assert (import localMachine).lockedDown == true;
          {
            lockedDown = true;
            username = builtins.getEnv "USER";
            system = builtins.currentSystem;
          }
        else if builtins.any builtins.pathExists candidatePaths then
          import configPath
        else
          throw ''
            machine.nix not found!

            Checked locations:
            ${builtins.concatStringsSep "\n" (map (path: "  - " + toString path) candidatePaths)}

            This file should be created from machine.nix.example.

            To fix this:
              1. Run: generate-machine-config
              2. Or manually: cp machine.nix.example machine.nix (in this directory)
              3. Then edit machine.nix with your settings

            The file is gitignored and specific to each machine.

            Note: This requires --impure flag since machine.nix is gitignored.
            Use `dot rebuild --skip-check` to bypass flake check.
          '';
    in
    {
      # Build darwin flake using:
      #   sudo NIX_USER_CONFIG_DIR=~/.config/nix darwin-rebuild switch --flake ~/.config/nix --impure
      #
      # Or use the CLI (recommended):
      #   dot rebuild
      #
      # The configuration is read from machine.nix in NIX_USER_CONFIG_DIR.
      # --impure flag is required to read gitignored machine.nix via env var.

      # Default configuration loaded from machine.nix, exposed only on Darwin.
      # On Linux `machineConfig.system` is a Linux platform, and a Darwin system
      # built with it trips nix-homebrew's Apple-only assertions.
      darwinConfigurations =
        let
          machineConfig = loadMachineConfig;
        in
        lib.optionalAttrs (!lockedDown && lib.hasSuffix "-darwin" machineConfig.system) {
          default = mkDarwinConfig {
            system = machineConfig.system;
            username = machineConfig.username;
            hostname = machineConfig.hostname or null;
            lite = machineConfig.lite or false;
            isDesktop = machineConfig.isDesktop or false;
            alwaysOn = machineConfig.alwaysOn or false;
            unattendedSudo = machineConfig.unattendedSudo or false;
            dailyRebuild = !(builtins.elem (machineConfig.hostname or "") autoRebuildExcludedHosts);
            presets = machineConfig.presets or [ ];
          };
        };

      # Standalone home-manager configuration (for Linux or non-Darwin use)
      # Only evaluated when explicitly requested
      homeConfigurations =
        let
          machineConfig = loadMachineConfig;
        in
        if lockedDown then
          {
            locked-down = makeHomeManagerConfiguration {
              inherit (machineConfig) system username lockedDown;
              # HM probes nix-env at activation even with driver v1. Give
              # those probes a private HOME so no login profile is created.
              homeDirectory = builtins.getEnv "HOME" + "/.local/state/dotfiles/locked-down/home";
            };
          }
        else
          {
            "${machineConfig.username}@${machineConfig.system}" = makeHomeManagerConfiguration {
              system = machineConfig.system;
              username = machineConfig.username;
              lite = machineConfig.lite or false;
              isDesktop = machineConfig.isDesktop or false;
              alwaysOn = machineConfig.alwaysOn or false;
              unattendedSudo = machineConfig.unattendedSudo or false;
              dailyRebuild = !(builtins.elem (machineConfig.hostname or "") autoRebuildExcludedHosts);
              presets = machineConfig.presets or [ ];
            };
          };

      packages = forAllSystems (
        system:
        let
          pkgs = import nixpkgs {
            inherit system;
            config.allowUnfree = true;
            overlays = sharedOverlays;
          };
        in
        {
          # Separate outputs keep unavailable editors and optional tools from
          # failing the core generation. Reuse the same overlays and pins.
          locked-down-bun = pkgs.bun;
          locked-down-tuckr = pkgs.tuckr;
          locked-down-helix = pkgs.helix;
          locked-down-neovim = pkgs.neovim;
          locked-down-codex = pkgs.codex;
          locked-down-githubCli = pkgs.gh;
          locked-down-claudeCode = pkgs.claude-code;
          locked-down-nodejs = pkgs.nodejs;
          locked-down-pnpm = inputs.ifiokjr-nixpkgs.packages.${system}.pnpm;
          ci-nushell = pkgs.nushell;
          # CI lint tools as one env so ci.yml installs them from this flake's
          # locked nixpkgs instead of fetching a github:NixOS/nixpkgs/<rev>
          # tarball, which GitHub's API serves unreliably for lock revisions.
          ci-lint-tools = pkgs.buildEnv {
            name = "ci-lint-tools";
            paths = with pkgs; [
              shellcheck
              dprint
              nushell
              shfmt
              nixfmt
              kdlfmt
              nufmt
              taplo
              racket
            ];
          };
          ci-gitleaks = pkgs.gitleaks;
        }
        // lib.optionalAttrs pkgs.stdenv.hostPlatform.isDarwin {
          # Builds the overlaid Darwin release artifact in CI so a stale hash
          # fails here instead of during a fleet rebuild. Linux package
          # outputs stay free of this attr.
          ci-starship = pkgs.starship;
        }
      );

      # Formatter for `nix fmt`
      formatter = forAllSystems (
        system:
        let
          pkgs = import nixpkgs {
            inherit system;
            config.allowUnfree = true;
            overlays = sharedOverlays;
          };
        in
        pkgs.nixfmt
      );
    };
}

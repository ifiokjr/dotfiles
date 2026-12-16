/**
 * `dotfiles completion` — Generate shell completion providers.
 */

import { Command } from "@jsr/cliffy__command";

import { isLockedDown } from "./locked_down.ts";

const locked = isLockedDown();
const commands = locked
	? [
		"setup",
		"rebuild",
		"status",
		"packages",
		"doctor",
		"completion",
		"version",
		"help",
	]
	: [
		"status",
		"packages",
		"setup",
		"rebuild",
		"fleet",
		"reload",
		"doctor",
		"groups",
		"machine",
		"nix",
		"env",
		"pnpm",
		"uninstall",
		"reset",
		"self",
		"version",
		"help",
		"completion",
	];

const optionsByCommand: Record<string, string[]> = {
	completion: ["--help"],
	doctor: locked ? ["--help"] : ["--help", "--verify"],
	fleet: ["--help"],
	rebuild: locked ? ["--help", "--update", "--dry-run"] : [
		"--help",
		"--groups",
		"--skip-check",
		"--update",
		"--brew",
		"--lite",
		"--no-lite",
		"--desktop",
		"--no-desktop",
		"--latest",
		"--force",
		"--rebuild-os",
		"--always-on",
		"--no-always-on",
		"--add-preset",
		"--remove-preset",
		"--dry-run",
	],
	reload: ["--help", "--force", "--no-hooks", "--dry-run"],
	self: ["--help"],
	setup: [
		"--help",
		"--locked-down",
		"--doctor",
		"--dry-run",
		"--list-groups",
		"--resume",
		"--validate-metadata",
		"--no-confirm",
		"--groups",
		"--only",
		"--from",
		"--cwd",
		"--explain-group",
		...(locked ? [] : ["--preset", "--skip-nix", "--lite"]),
	],
};

const subcommandsByCommand: Record<string, string[]> = {
	completion: ["bash", "nushell"],
	env: ["doctor", "secrets", "template"],
	fleet: ["rebuild"],
	groups: ["list", "info", "deploy", "undeploy"],
	machine: [
		"config",
		"set-lite",
		"set-desktop",
		"set-always-on",
		"add-preset",
		"remove-preset",
		"regenerate",
	],
	nix: ["doctor", "flake", "machine"],
	pnpm: ["sync", "update", "list", "status"],
	self: ["install"],
};

const optionsBySubcommand: Record<string, Record<string, string[]>> = {
	fleet: {
		rebuild: [
			"--help",
			"--host",
			"--include-self",
			"--concurrency",
			"--timeout",
			"--dry-run",
			"--json",
			"--plain",
		],
	},
};

export const completionCommand = new Command()
	.description("Generate shell completion providers")
	.arguments("<shell:string>")
	.action((_opts, shell: string) => {
		switch (shell) {
			case "bash":
				console.log(bashCompletion());
				break;
			case "nu":
			case "nushell":
				console.log(nushellCompletion());
				break;
			default:
				console.error("Supported shells: bash, nushell");
				process.exit(1);
		}
	});

function bashCompletion(): string {
	const commandCases = Object.entries(optionsByCommand).filter(([name]) =>
		commands.includes(name)
	).map((
		[command, options],
	) =>
		`    ${command}) COMPREPLY=( $(compgen -W "${
			options.join(" ")
		}" -- "$cur") ) ; return 0 ;;`
	).join("\n");
	const subcommandCases = Object.entries(subcommandsByCommand).filter((
		[name],
	) => commands.includes(name)).map((
		[command, subcommands],
	) => {
		const nested = optionsBySubcommand[command];
		const nestedBranches = nested
			? Object.entries(nested).map(([subcommand, options]) =>
				`      if [[ COMP_CWORD -ge 3 && "\${COMP_WORDS[2]}" == "${subcommand}" ]]; then
        COMPREPLY=( $(compgen -W "${options.join(" ")}" -- "$cur") )
        return 0
      fi`
			).join("\n")
			: "";
		return `    ${command})
      if [[ COMP_CWORD -eq 2 && "$cur" != --* ]]; then
        COMPREPLY=( $(compgen -W "${subcommands.join(" ")} ${
			(optionsByCommand[command] ?? ["--help"]).join(" ")
		}" -- "$cur") )
        return 0
      fi${nestedBranches ? `\n${nestedBranches}` : ""}
      ;;`;
	}).join("\n");

	return `# bash completion for dotfiles / dot
# Install with:
#   mkdir -p ~/.local/share/bash-completion/completions
#   dot completion bash > ~/.local/share/bash-completion/completions/dot
#   dot completion bash > ~/.local/share/bash-completion/completions/dotfiles

_dotfiles_completion() {
  local cur command
  COMPREPLY=()
  cur="${"$"}{COMP_WORDS[COMP_CWORD]}"
  command="${"$"}{COMP_WORDS[1]}"

  if [[ COMP_CWORD -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${
		commands.join(" ")
	} --help --version" -- "$cur") )
    return 0
  fi

  case "$command" in
${subcommandCases}
  esac

  case "$command" in
${commandCases}
  esac
}

complete -F _dotfiles_completion dot
complete -F _dotfiles_completion dotfiles
`;
}

function nushellCompletion(): string {
	return `# Nushell completions for dotfiles / dot
# Install with:
#   mkdir ~/.config/nushell/completions
#   dot completion nushell | save -f ~/.config/nushell/completions/dot-completions.nu
#   use ~/.config/nushell/completions/dot-completions.nu *

export def "nu-complete dot commands" [] {
  ${nuList(commands)}
}

export def "nu-complete dot completion shells" [] {
  [bash nushell]
}

export extern "dot" [
  command?: string@"nu-complete dot commands"
  ...args: string
]

export extern "dotfiles" [
  command?: string@"nu-complete dot commands"
  ...args: string
]

export extern "dot completion" [
  shell?: string@"nu-complete dot completion shells"
]

export extern "dot setup" [
  --locked-down
  --doctor
  --dry-run
  --resume
  --list-groups
  --validate-metadata
  --no-confirm
  --cwd: string
  --explain-group: string
${
		locked ? "" : `  --preset: string
  --lite
  --skip-nix
`
	}  --groups: string
  --only: string
  --from: string
  ...args: string
]

${
		locked
			? `export extern "dot rebuild" [
  --update
  --dry-run
]`
			: `export extern "dot rebuild" [
  --groups: string
  --skip-check
  --update
  --brew
  --lite
  --no-lite
  --desktop
  --no-desktop
  --latest
  --force
  --rebuild-os
  --always-on
  --no-always-on
  --add-preset: string
  --remove-preset: string
  --dry-run
]

export extern "dot fleet rebuild" [
  --host: string
  --include-self
  --concurrency: int
  --timeout: string
  --dry-run
  --json
  --plain
]

export extern "dot reload" [
  --force
  --no-hooks
  --dry-run
]

export extern "dot doctor" [
  --verify
]

export extern "dot self install" [
  --bin-dir: string
]`
	}
`;
}

function nuList(values: string[]): string {
	return `[${values.join(" ")}]`;
}

/**
 * The fleet's canonical project layout.
 *
 * Captured from the MacBook (`bring-the-heat-yo`) and regenerated with
 * `dot projects capture`. One entry per repository: `path` is relative to the
 * machine's project root (`~/Developer` on macOS, `~/code` on Linux), and
 * `origin` is `owner/repo` on github.com.
 *
 * Duplicate checkouts, backups, and upstream reference clones under `os/` are
 * deliberately excluded. Repos with no remote cannot be listed here; `capture`
 * reports them separately so they stay a human decision.
 *
 * `linuxPath` overrides `path` on Linux, where one repository lives under a
 * different layout.
 */

export interface ProjectEntry {
	readonly path: string;
	readonly origin: string;
	/** Linux project roots use a different layout for this one repo. */
	readonly linuxPath?: string;
}

export const PROJECT_MANIFEST: readonly ProjectEntry[] = [
	{ path: ".dotfiles", origin: "ifiokjr/dotfiles", linuxPath: "dotfiles" },
	{ path: "devenv", origin: "ifiokjr/devenv" },
	{ path: "games/arcade", origin: "ifiokjr/arcade" },
	{ path: "games/edu", origin: "ifiokjr/edu" },
	{
		path: "games/experiments/make_your_country",
		origin: "ifiokjr/make-your-country",
	},
	{ path: "games/reapers", origin: "pina-rs/reapers" },
	{ path: "projects/ai3", origin: "ifiokjr/ai3" },
	{ path: "projects/aipi/pi-mono", origin: "badlogic/pi-mono" },
	{ path: "projects/bitflip", origin: "ifiokjr/bitflip" },
	{ path: "projects/canvist", origin: "canvist/canvist" },
	{ path: "projects/canvist-dotgithub", origin: "canvist/.github" },
	{ path: "projects/coding-style-guide", origin: "ifiokjr/coding-style-guide" },
	{ path: "projects/gelx", origin: "ifiokjr/gelx" },
	{ path: "projects/helix/agentic.hx", origin: "ifiokjr/lsp-ai" },
	{
		path: "projects/helix/codecompanion.nvim",
		origin: "olimorris/codecompanion.nvim",
	},
	{ path: "projects/helix/helix-config", origin: "mattwparas/helix-config" },
	{
		path: "projects/helix/helix-file-watcher",
		origin: "mattwparas/helix-file-watcher",
	},
	{ path: "projects/helix/scooter.hx", origin: "ifiokjr/scooter.hx" },
	{ path: "projects/helix/steel", origin: "mattwparas/steel" },
	{ path: "projects/janded/main", origin: "ifiokjr/janded" },
	{ path: "projects/kickjump/leptos", origin: "leptos-rs/leptos" },
	{ path: "projects/kickjump/main", origin: "kickjump/kickjump" },
	{ path: "projects/leptos_aria", origin: "ifiokjr/leptos_aria" },
	{ path: "projects/leptoskit/leptoskit", origin: "leptoskit/leptoskit" },
	{ path: "projects/leptoskit/mediapipe", origin: "leptoskit/mediapipe" },
	{ path: "projects/leptoskit/simbox", origin: "leptoskit/simbox" },
	{ path: "projects/lspee", origin: "ifiokjr/lspee" },
	{ path: "projects/mdt", origin: "ifiokjr/mdt" },
	{ path: "projects/mediapipe", origin: "ifiokjr/mediapipe" },
	{
		path: "projects/monochange-release-benchmark-fixture-rollout",
		origin: "ifiokjr/monochange-release-benchmark-fixture",
	},
	{ path: "projects/monochange/monochange", origin: "monochange/monochange" },
	{ path: "projects/monochange/actions", origin: "monochange/actions" },
	{
		path: "projects/monochange/monochange-profile",
		origin: "monochange/.github",
	},
	{ path: "projects/monopi", origin: "ifiokjr/monopi" },
	{ path: "projects/monosecret", origin: "ifiokjr/monosecret" },
	{ path: "projects/monostyle", origin: "ifiokjr/monostyle" },
	{ path: "projects/nifty/nifty", origin: "ifiokjr/kickjump" },
	{ path: "projects/nifty/wallet-ui", origin: "wallet-ui/wallet-ui" },
	{ path: "projects/nixpkgs", origin: "ifiokjr/nixpkgs" },
	{ path: "projects/openbudget/actual", origin: "actualbudget/actual" },
	{
		path: "projects/openbudget/openbudget",
		origin: "openbudgetfun/openbudget",
	},
	{ path: "projects/openbudget/skribble", origin: "openbudgetfun/skribble" },
	{ path: "projects/pina-rs/.github", origin: "pina-rs/.github" },
	{ path: "projects/pina-rs/amm", origin: "pina-rs/amm" },
	{ path: "projects/pina-rs/bonding_curve", origin: "pina-rs/bonding_curve" },
	{ path: "projects/pina-rs/lootbox", origin: "pina-rs/lootbox" },
	{ path: "projects/pina-rs/multisig_lite", origin: "pina-rs/multisig_lite" },
	{ path: "projects/pina-rs/pina", origin: "pina-rs/pina" },
	{ path: "projects/pina-rs/pinapod", origin: "pina-rs/pinapod" },
	{ path: "projects/pina-rs/solana_kit", origin: "pina-rs/solana_kit" },
	{ path: "projects/plumb", origin: "kickjump/plumb" },
	{ path: "projects/quant", origin: "leptoskit/quant" },
	{ path: "projects/scalez", origin: "0Xflacko/scalez" },
	{ path: "projects/skribble", origin: "ifiokjr/skribble" },
	{ path: "projects/slopper", origin: "slopperday/slopper" },
	{ path: "projects/social", origin: "ifiokjr/socials" },
	{ path: "projects/solana_kit", origin: "openbudgetfun/solana_kit" },
	{ path: "projects/spinnybox/spinnybox", origin: "ifiokjr/spinnybox" },
	{ path: "projects/spinnybox/universe", origin: "spinnybox/universe" },
	{ path: "projects/stix/tamagui", origin: "tamagui/tamagui" },
	{ path: "projects/ux", origin: "ifiokjr/floyo" },
	{ path: "projects/verily.fun/verily", origin: "verilyfun/verily" },
	{ path: "projects/wallet_standard", origin: "pina-rs/wallet_standard" },
	{
		path: "projects/wasm_solana/solana-test-validator-bug",
		origin: "ifiokjr/solana-test-validator-bug",
	},
	{
		path: "projects/wasm_solana/wasm_solana",
		origin: "pina-rs/wasm_solana",
	},
	{ path: "projects/zeropod", origin: "ifiokjr/zeropod" },
	{ path: "slopper", origin: "ifiokjr/slopper" },
	{ path: "stories/fables", origin: "ifiokjr/fables" },
	{
		path: "tools/cursor-talk-to-figma-mcp",
		origin: "sonnylazuardi/cursor-talk-to-figma-mcp",
	},
];

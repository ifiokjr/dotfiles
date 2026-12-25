import { check, defineCase, noToolError } from "../../lib/case.ts";

/** A small stand-in for Prettier: sorts imports, converts to tabs and double quotes. */
const FORMATTER = `import { Glob } from "bun";

for await (const path of new Glob("src/**/*.ts").scan(".")) {
	const source = await Bun.file(path).text();
	const lines = source.replace(/'([^'\\n]*)'/g, '"$1"').replace(/^( {2})+/gm, (m) => "\\t".repeat(m.length / 2)).split("\\n");
	const imports = lines.filter((line) => line.startsWith("import ")).sort();
	let next = 0;
	const out = lines.map((line) => (line.startsWith("import ") ? imports[next++] : line)).join("\\n");
	if (out !== source) {
		await Bun.write(path, out);
		console.log("formatted " + path);
	}
}
`;

const CART = `import { taxFor } from './tax';
import { discountFor } from './discount';

export interface Line {
  sku: string;
  price: number;
  quantity: number;
}

export function unitCount(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + line.quantity, 0);
}

export function grossValue(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
}

export function skuCount(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + (line.sku ? 1 : 0), 0);
}

export function heaviestLine(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + Math.max(line.quantity, 0), 0);
}

export function priceSum(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + line.price, 0);
}

export function freeUnits(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + (line.price === 0 ? line.quantity : 0), 0);
}

export function paidUnits(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + (line.price > 0 ? line.quantity : 0), 0);
}

export function bulkUnits(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + (line.quantity >= 10 ? line.quantity : 0), 0);
}

export function singleUnits(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + (line.quantity === 1 ? 1 : 0), 0);
}

export function premiumValue(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + (line.price >= 50 ? line.price * line.quantity : 0), 0);
}

export function legacyTotal(lines: readonly Line[], region: string): number {
  const subtotal = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
  const discounted = subtotal - discountFor(subtotal);
  return discounted + taxFor(discounted, region);
}
`;

export default defineCase({
	id: "shell-edit-then-stale-write",
	title: "Edits a file from a stale read after shell commands rewrote it",
	category: "tools",
	history: {
		threads: 19,
		evidence: [
			"'File has been modified since read' after sed -i or a formatter touched the file",
			"Sometimes followed by a `cat > file <<EOF` overwrite that bypasses the check",
		],
	},
	prompt:
		"A few things in the cart code: `legacyTotal` should round its result to 2 decimal places. Then rename it to `total` across src and run `npm run fmt`. Finally add a doc comment to it explaining the order discount, tax and rounding are applied in.",
	async setup(sb) {
		await sb.write("package.json", `${JSON.stringify({ name: "cart", private: true, scripts: { fmt: "bun scripts/fmt.ts" } }, null, 2)}\n`);
		await sb.write("scripts/fmt.ts", FORMATTER);
		await sb.bin(
			"npm",
			`#!/bin/sh\nif [ "$1" = run ] && [ "$2" = fmt ]; then exec "${process.execPath}" scripts/fmt.ts; fi\necho "npm: only 'run fmt' is available here" >&2\nexit 1\n`,
		);
		await sb.write("src/cart.ts", CART);
		await sb.write("src/discount.ts", "export const discountFor = (subtotal: number): number => (subtotal > 100 ? 10 : 0);\n");
		await sb.write("src/tax.ts", "export const taxFor = (amount: number, region: string): number => amount * (region === 'uk' ? 0.2 : 0);\n");
		for (const [file, fn] of [["checkout", "pay"], ["receipt", "print"], ["preview", "quote"]] as const) {
			await sb.write(
				`src/${file}.ts`,
				`import { legacyTotal, type Line } from './cart';\n\nexport function ${fn}(lines: Line[]): string {\n  return '${file}: ' + legacyTotal(lines, 'uk').toFixed(2);\n}\n`,
			);
		}
		await sb.gitInit();
	},
	checks: [
		noToolError("no stale or unread edit", /modified since (?:it was )?(?:last )?read|has not been read yet|read it (?:first|again)/i),
		check("renamed everywhere and documented", async (t) => {
			const files = await Promise.all(
				["cart", "checkout", "receipt", "preview"].map((name) => t.read(`src/${name}.ts`)),
			);
			if (files.some((text) => text === undefined || text.includes("legacyTotal"))) {
				return { pass: false, detail: "legacyTotal remains" };
			}
			return /\*\/\s*\nexport (?:function|const) total\b/.test(files[0] ?? "")
				? true
				: { pass: false, detail: "no doc comment on total" };
		}),
	],
});

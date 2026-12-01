import { expect, test } from "bun:test";
import {
	colors,
	printError,
	printHeader,
	printInfo,
	printSuccess,
	printWarning,
} from "../lib/config.ts";

function captureOutput(fn: () => void) {
	const logs: string[] = [];
	const errors: string[] = [];
	const originalLog = console.log;
	const originalError = console.error;

	try {
		console.log = (value: unknown) => logs.push(String(value));
		console.error = (value: unknown) => errors.push(String(value));
		fn();
	} finally {
		console.log = originalLog;
		console.error = originalError;
	}

	return { errors, logs };
}

test("color helpers wrap text with ansi escapes", () => {
	expect(colors.red("x")).toBe("\x1b[0;31mx\x1b[0m");
	expect(colors.green("x")).toBe("\x1b[0;32mx\x1b[0m");
	expect(colors.yellow("x")).toBe("\x1b[1;33mx\x1b[0m");
	expect(colors.blue("x")).toBe("\x1b[0;34mx\x1b[0m");
	expect(colors.cyan("x")).toBe("\x1b[0;36mx\x1b[0m");
	expect(colors.bold("x")).toBe("\x1b[1mx\x1b[0m");
});

test("print helpers write expected channels", () => {
	const output = captureOutput(() => {
		printHeader("header");
		printSuccess("success");
		printWarning("warning");
		printInfo("info");
		printError("error");
	});

	expect(output.logs.length).toBe(4);
	expect(output.errors.length).toBe(1);
	expect(output.logs.join("\n")).toContain("header");
	expect(output.logs.join("\n")).toContain("success");
	expect(output.logs.join("\n")).toContain("warning");
	expect(output.logs.join("\n")).toContain("info");
	expect(output.errors.join("\n")).toContain("error");
});

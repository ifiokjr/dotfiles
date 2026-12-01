import { expect, test } from "bun:test";
import { homeDirectoryMismatch } from "../commands/rebuild.ts";

test("homeDirectoryMismatch reports darwin home mismatches", () => {
	expect(
		homeDirectoryMismatch("aarch64-darwin", "minione", "/Users/mini01"),
	).toBe(
		"\t$HOME (/Users/mini01) does not match machine.nix username minione (expected home: /Users/minione)",
	);
});

test("homeDirectoryMismatch accepts matching darwin home", () => {
	expect(
		homeDirectoryMismatch("aarch64-darwin", "ifiokjr", "/Users/ifiokjr"),
	).toBeNull();
});

test("homeDirectoryMismatch expects /home/<username> on linux", () => {
	expect(
		homeDirectoryMismatch("aarch64-linux", "ifiokjr", "/home/ifiokjr"),
	).toBeNull();

	expect(
		homeDirectoryMismatch("aarch64-linux", "ifiokjr", "/Users/ifiokjr"),
	).toBe(
		"\t$HOME (/Users/ifiokjr) does not match machine.nix username ifiokjr (expected home: /home/ifiokjr)",
	);
});

test("homeDirectoryMismatch tolerates unknown inputs", () => {
	expect(homeDirectoryMismatch("", "", "/Users/ifiokjr")).toBeNull();
	expect(
		homeDirectoryMismatch("aarch64-darwin", "ifiokjr", undefined),
	).toBeNull();
});

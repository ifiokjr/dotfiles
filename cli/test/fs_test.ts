import { expect, test } from "bun:test";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readlink,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	copyDir,
	exists,
	isPermissionError,
	removeTree,
} from "../lib/fs.ts";

test("copyDir preserves relative file, directory, and dangling symlinks verbatim and preserves modes", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "fs-copydir-"));
	const src = join(tempDir, "src");
	const dst = join(tempDir, "dst");

	try {
		await mkdir(join(src, "sub"), { recursive: true });
		await writeFile(join(src, "file.txt"), "hello\n", "utf8");
		await writeFile(join(src, "sub", "nested.txt"), "nested\n", "utf8");
		await writeFile(join(src, "run.sh"), "#!/bin/sh\necho hi\n", "utf8");
		await chmod(join(src, "run.sh"), 0o755);

		await symlink("file.txt", join(src, "rel-file-link"));
		await symlink("sub", join(src, "rel-dir-link"));
		await symlink("missing-target", join(src, "dangling-link"));

		await copyDir(src, dst);

		// Remove the source tree to prove copied links do not point back into src.
		await rm(src, { recursive: true, force: true });

		expect((await lstat(join(dst, "rel-file-link"))).isSymbolicLink()).toBe(
			true,
		);
		expect(await readlink(join(dst, "rel-file-link"))).toBe("file.txt");
		expect(await readFile(join(dst, "rel-file-link"), "utf8")).toBe("hello\n");

		expect((await lstat(join(dst, "rel-dir-link"))).isSymbolicLink()).toBe(
			true,
		);
		expect(await readlink(join(dst, "rel-dir-link"))).toBe("sub");
		expect(
			await readFile(join(dst, "rel-dir-link", "nested.txt"), "utf8"),
		).toBe("nested\n");

		expect((await lstat(join(dst, "dangling-link"))).isSymbolicLink()).toBe(
			true,
		);
		expect(await readlink(join(dst, "dangling-link"))).toBe("missing-target");

		const copiedMode = (await stat(join(dst, "run.sh"))).mode & 0o777;
		expect(copiedMode).toBe(0o755);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("copyDir throws when overwrite is false and destination already exists", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "fs-copydir-exist-"));
	const src = join(tempDir, "src");
	const dst = join(tempDir, "dst");

	try {
		await mkdir(src, { recursive: true });
		await mkdir(dst, { recursive: true });
		await writeFile(join(src, "a.txt"), "src\n", "utf8");
		await writeFile(join(dst, "a.txt"), "dst\n", "utf8");

		await expect(copyDir(src, dst, { overwrite: false })).rejects.toThrow();
		expect(await readFile(join(dst, "a.txt"), "utf8")).toBe("dst\n");
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("removeTree unlinks directory symlinks inside a tree without touching targets", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "fs-remove-symlink-inner-"));
	const outsideDir = join(tempDir, "outside");
	const tree = join(tempDir, "tree");

	try {
		await mkdir(outsideDir, { recursive: true });
		await writeFile(join(outsideDir, "precious.txt"), "keep me\n", "utf8");

		await mkdir(join(tree, "nested"), { recursive: true });
		await writeFile(join(tree, "nested", "trash.txt"), "delete me\n", "utf8");
		await symlink(outsideDir, join(tree, "nested", "link-to-outside"));

		await removeTree(tree);

		expect(await exists(tree)).toBe(false);
		expect(await exists(outsideDir, { isDirectory: true })).toBe(true);
		expect(await readFile(join(outsideDir, "precious.txt"), "utf8")).toBe(
			"keep me\n",
		);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("removeTree unlinks a top-level symlink without touching its target", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "fs-remove-symlink-top-"));
	const targetDir = join(tempDir, "target-dir");
	const targetFile = join(tempDir, "target-file.txt");
	const dirLink = join(tempDir, "dir-link");
	const fileLink = join(tempDir, "file-link");

	try {
		await mkdir(targetDir, { recursive: true });
		await writeFile(join(targetDir, "keep.txt"), "still here\n", "utf8");
		await writeFile(targetFile, "file intact\n", "utf8");
		await symlink(targetDir, dirLink);
		await symlink(targetFile, fileLink);

		await removeTree(dirLink);
		await removeTree(fileLink);

		expect(await exists(dirLink)).toBe(false);
		expect(await exists(fileLink)).toBe(false);
		expect(await readFile(join(targetDir, "keep.txt"), "utf8")).toBe(
			"still here\n",
		);
		expect(await readFile(targetFile, "utf8")).toBe("file intact\n");
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("removeTree surfaces EACCES as a permission error on unwritable directories", async () => {
	if (typeof process.getuid === "function" && process.getuid() === 0) return;

	const tempDir = await mkdtemp(join(tmpdir(), "fs-remove-eacces-"));
	const tree = join(tempDir, "tree");
	const locked = join(tree, "locked");

	try {
		await mkdir(locked, { recursive: true });
		await writeFile(join(locked, "inside.txt"), "locked\n", "utf8");
		await chmod(locked, 0o500);

		let caught: unknown;
		try {
			await removeTree(tree);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeDefined();
		expect(isPermissionError(caught)).toBe(true);
	} finally {
		await chmod(locked, 0o700).catch(() => {});
		await rm(tempDir, { recursive: true, force: true });
	}
});

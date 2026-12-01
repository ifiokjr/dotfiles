/**
 * Small shared filesystem helpers built on node:fs/promises.
 */

import type { Dirent } from "node:fs";
import {
	cp,
	lstat,
	mkdir,
	readdir,
	rmdir,
	stat,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";

/** Extract the POSIX error code from an unknown thrown value, if present. */
export function errorCode(error: unknown): string | undefined {
	if (typeof error === "object" && error !== null && "code" in error) {
		const code = (error as { code?: unknown }).code;
		if (typeof code === "string") return code;
	}
	return undefined;
}

/** Whether an error represents a missing filesystem entry (ENOENT). */
export function isNotFoundError(error: unknown): boolean {
	return errorCode(error) === "ENOENT";
}

/** Whether an error represents a filesystem permission denial (EACCES/EPERM). */
export function isPermissionError(error: unknown): boolean {
	const code = errorCode(error);
	return code === "EACCES" || code === "EPERM";
}

/**
 * Check whether a path exists (following symlinks), optionally filtering by
 * file or directory type.
 */
export async function exists(
	path: string,
	options?: { isFile?: boolean; isDirectory?: boolean },
): Promise<boolean> {
	try {
		const info = await stat(path);
		if (options?.isFile && !info.isFile()) return false;
		if (options?.isDirectory && !info.isDirectory()) return false;
		return true;
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
			return false;
		}
		throw error;
	}
}

/** Create a directory and any missing parent directories. */
export async function ensureDir(path: string): Promise<void> {
	await mkdir(path, { recursive: true });
}

/** Recursively copy a directory, preserving symlinks verbatim. */
export async function copyDir(
	source: string,
	destination: string,
	options?: { overwrite?: boolean },
): Promise<void> {
	const overwrite = options?.overwrite ?? false;
	await cp(source, destination, {
		recursive: true,
		force: overwrite,
		errorOnExist: !overwrite,
		verbatimSymlinks: true,
	});
}

/** Yield regular file paths under `root`, skipping symlinks and directories. */
export async function* walkFiles(root: string): AsyncGenerator<string> {
	const entries = await readdir(root, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		const fullPath = join(root, entry.name);
		if (entry.isDirectory()) {
			yield* walkFiles(fullPath);
		} else if (entry.isFile()) {
			yield fullPath;
		}
	}
}

const REMOVE_FILE_CONCURRENCY = 64;
const REMOVE_TOP_DIR_CONCURRENCY = 8;

interface RemoveState {
	aborted: boolean;
}

function isKnownNonDirectory(entry: Dirent): boolean {
	return (
		entry.isSymbolicLink() ||
		entry.isFile() ||
		entry.isFIFO() ||
		entry.isSocket() ||
		entry.isCharacterDevice() ||
		entry.isBlockDevice()
	);
}

/**
 * Execute `fn` over `items` with at most `concurrency` in-flight calls.
 * On the first error, marks `state.aborted`, stops starting new items, waits
 * for all in-flight workers to settle, and rethrows the first error.
 */
async function runBounded<T>(
	items: readonly T[],
	concurrency: number,
	state: RemoveState,
	fn: (item: T) => Promise<void>,
): Promise<void> {
	if (items.length === 0 || state.aborted) return;
	let nextIndex = 0;
	let hasError = false;
	let firstError: unknown;

	const workerCount = Math.min(concurrency, items.length);
	const workers: Promise<void>[] = [];
	for (let i = 0; i < workerCount; i++) {
		workers.push(
			(async () => {
				while (!state.aborted && !hasError) {
					const index = nextIndex++;
					if (index >= items.length) return;
					try {
						await fn(items[index]!);
					} catch (error) {
						if (!hasError) {
							hasError = true;
							firstError = error;
						}
						state.aborted = true;
						return;
					}
				}
			})(),
		);
	}

	await Promise.all(workers);
	if (hasError) throw firstError;
}

async function removeDirectory(
	dir: string,
	depth: number,
	state: RemoveState,
): Promise<void> {
	if (state.aborted) return;
	const entries = await readdir(dir, { withFileTypes: true });
	const files: string[] = [];
	const subdirs: string[] = [];
	const unknown: string[] = [];

	for (const entry of entries) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			subdirs.push(fullPath);
		} else if (isKnownNonDirectory(entry)) {
			files.push(fullPath);
		} else {
			unknown.push(fullPath);
		}
	}

	if (unknown.length > 0) {
		await runBounded(unknown, REMOVE_FILE_CONCURRENCY, state, async (path) => {
			const info = await lstat(path);
			if (info.isDirectory()) {
				subdirs.push(path);
			} else {
				files.push(path);
			}
		});
	}

	await runBounded(files, REMOVE_FILE_CONCURRENCY, state, async (path) => {
		await unlink(path);
	});

	const dirConcurrency = depth === 0 ? REMOVE_TOP_DIR_CONCURRENCY : 1;
	await runBounded(subdirs, dirConcurrency, state, async (subdir) => {
		await removeDirectory(subdir, depth + 1, state);
	});

	if (!state.aborted) {
		await rmdir(dir);
	}
}

/**
 * Remove a file, symlink, or directory tree without following symlinks.
 *
 * Unlike `fs.rm(..., { recursive: true })` in Bun — which can surface
 * `ENOTEMPTY` after an inner `EACCES` on an unwritable directory — walking
 * bottom-up with `readdir({ withFileTypes: true })` and unlinking directly
 * propagates the original `EACCES`/`EPERM` immediately while avoiding
 * per-entry `lstat` syscalls.
 */
export async function removeTree(target: string): Promise<void> {
	const info = await lstat(target);
	if (!info.isDirectory()) {
		await unlink(target);
		return;
	}
	await removeDirectory(target, 0, { aborted: false });
}

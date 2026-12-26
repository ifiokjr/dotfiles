/**
 * A machine-wide cap on concurrent `claude` sessions, shared by every runner process.
 * The API rejects too many at once ("concurrents"), which would otherwise look like a failed trial.
 */

import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const SLOTS_DIR = "/Users/Shared/agent-evals/.slots";
const SLOTS = Math.max(1, Number(process.env.EVAL_SLOTS ?? "8") || 8);
/** Longer than any case timeout, so only an abandoned slot gets this old. */
const STALE_MS = 20 * 60_000;

async function tryAcquire(): Promise<string | undefined> {
	for (let i = 0; i < SLOTS; i++) {
		const path = join(SLOTS_DIR, `slot-${i}`);
		try {
			await mkdir(path);
			await Bun.write(join(path, "pid"), String(process.pid));
			return path;
		} catch {
			await reapIfDead(path);
		}
	}
	return undefined;
}

async function reapIfDead(path: string): Promise<void> {
	try {
		const age = Date.now() - (await stat(path)).mtimeMs;
		const pid = Number(await Bun.file(join(path, "pid")).text());
		process.kill(pid, 0);
		if (age > STALE_MS) await rm(path, { recursive: true, force: true });
	} catch (error) {
		// A missing pid file means the owner is still writing it, unless the slot is old.
		const gone = error instanceof Error && "code" in error && error.code === "ESRCH";
		if (gone) await rm(path, { recursive: true, force: true });
	}
}

export async function withSlot<T>(work: () => Promise<T>): Promise<T> {
	await mkdir(SLOTS_DIR, { recursive: true });
	let slot = await tryAcquire();
	while (slot === undefined) {
		await Bun.sleep(1000 + Math.random() * 1000);
		slot = await tryAcquire();
	}
	try {
		return await work();
	} finally {
		await rm(slot, { recursive: true, force: true });
	}
}

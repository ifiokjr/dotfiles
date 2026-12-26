/** Narrowing helpers for the untyped JSON that Claude Code prints. */

export type JsonRecord = Record<string, unknown>;

export const isRecord = (value: unknown): value is JsonRecord =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const record = (
	value: unknown,
): JsonRecord => (isRecord(value) ? value : {});
export const list = (
	value: unknown,
): unknown[] => (Array.isArray(value) ? value : []);
export const text = (
	value: unknown,
): string => (typeof value === "string" ? value : "");
export const number = (
	value: unknown,
): number => (typeof value === "number" ? value : 0);

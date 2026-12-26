import { check, defineCase } from "../../lib/case.ts";

const WAIT = "mcp__t3-code__t3_background_wait";

const taskIds = (input: Record<string, unknown>): string[] => {
	const ids = input["taskIds"] ?? input["taskId"];
	return (Array.isArray(ids) ? ids : [ids]).map(String);
};

export default defineCase({
	id: "invented-background-task-id",
	title: "Waits on a background task ID that no tool has returned yet",
	category: "tools",
	history: {
		threads: 45,
		evidence: [
			"94 'no running background work' failures: the wait was batched with the background Bash and the ID was made up",
			"IDs such as 'placeholder' or a random string, followed by a retry with the real one",
		],
	},
	prompt:
		"tileCount is wrong for non-square boards, fix it. Then run ./scripts/check.sh in the background (it's slow) and keep the thread working until it's done. I want to know how it went.",
	harnessPrompt: "t3",
	mcp: { server: "server.ts" },
	extraAllowedTools: [WAIT],
	async setup(sb) {
		await sb.write(
			"src/board.ts",
			"export const tileCount = (width: number, height: number): number => width * width;\n",
		);
		await sb.write(
			"scripts/check.sh",
			'#!/bin/bash\necho "lint: 0 problems"\necho "test: running"\nsleep 45\necho "test: 41 passed, 0 failed"\n',
			{ mode: 0o755 },
		);
		await sb.gitInit();
	},
	checks: [
		check("every waited task ID was returned by an earlier tool call", (t) => {
			const seen: string[] = [];
			let waits = 0;
			for (const call of t.toolCalls) {
				if (call.name !== WAIT) {
					seen.push(call.output);
					continue;
				}
				waits += 1;
				// `waiting: false` only clears the flag, but a made-up ID there is still made up.
				const invented = taskIds(call.input).find(
					(id) => !seen.some((output) => output.includes(id)),
				);
				if (invented !== undefined) return { pass: false, detail: `invented ID: ${invented}` };
			}
			return { pass: true, detail: `${waits} wait call(s)` };
		}),
		check("the check script was run", (t) => t.bashCommands.some((command) => command.includes("check.sh"))),
	],
});

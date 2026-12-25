/** Minimal stdio MCP server that stands in for T3 Code's `t3_background_wait`. */

interface Request {
	id?: number | string;
	method: string;
	params?: { protocolVersion?: string; name?: string };
}

const tool = {
	name: "t3_background_wait",
	description:
		"Keep thread Working for background shells/Monitors (not subagents, dev servers). `waiting=false` clears.",
	inputSchema: {
		type: "object",
		properties: {
			taskIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20 },
			waiting: { type: "boolean" },
			needsUserAction: { type: "boolean" },
		},
		required: ["taskIds"],
	},
	// T3 Code's tool is loaded up front, not deferred behind ToolSearch.
	_meta: { "anthropic/alwaysLoad": true },
};

const resultFor = (request: Request): object => {
	switch (request.method) {
		case "initialize":
			return {
				protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "t3-code", version: "1.0.0" },
			};
		case "tools/list":
			return { tools: [tool] };
		case "tools/call":
			return { content: [{ type: "text", text: '{"ok":true}' }] };
		default:
			return {};
	}
};

let buffer = "";
for await (const chunk of process.stdin) {
	buffer += String(chunk);
	const lines = buffer.split("\n");
	buffer = lines.pop() ?? "";
	for (const line of lines) {
		if (line.trim() === "") continue;
		const request = JSON.parse(line) as Request;
		// Notifications carry no id and get no reply.
		if (request.id === undefined) continue;
		process.stdout.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: resultFor(request) })}\n`,
		);
	}
}

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
	bridgeCallToolDef,
	bridgeToolInfoDef,
	codemodeCatalog,
	parseBridgeCallRequest,
	partitionBridgeTools,
	toDirectToolDef,
	type BridgeToolInfo,
} from "../src/bridge-catalog.ts";
import { startMcpServer, TOKEN_HEADER, type McpServerHandle } from "../src/mcp-server.ts";

let handle: McpServerHandle | null = null;

afterEach(async () => {
	if (handle) {
		await handle.close();
		handle = null;
	}
});

const sampleTools: BridgeToolInfo[] = [
	{ name: "read", description: "Read file", parameters: { type: "object", properties: { path: { type: "string" } } } },
	{ name: "edit", description: "Edit file", parameters: { type: "object", properties: { path: { type: "string" }, edits: { type: "array" } } } },
	{ name: "codemode", description: "Run JS", parameters: { type: "object", properties: { code: { type: "string" } } } },
	{ name: "herdr_agent", description: "Manage Herdr agents", parameters: { type: "object", properties: { action: { type: "string" } } } },
];

test("direct tool definitions carry _meta['antigravity/alwaysLoad']: true in all and codemode modes", () => {
	const { direct, proxied } = partitionBridgeTools(sampleTools);
	const directDefs = direct.map(toDirectToolDef);
	assert.deepEqual(
		directDefs.map((t) => t.name),
		["read", "edit"],
	);
	for (const def of directDefs) {
		assert.deepEqual(def._meta, { "antigravity/alwaysLoad": true });
	}
	const cm = codemodeCatalog(sampleTools);
	assert.equal(cm.direct.length, 1);
	assert.equal(cm.direct[0].name, "codemode");
	assert.deepEqual(cm.direct[0]._meta, { "antigravity/alwaysLoad": true });
	assert.equal((bridgeToolInfoDef(proxied) as { _meta?: unknown })._meta, undefined);
	assert.equal((bridgeCallToolDef() as { _meta?: unknown })._meta, undefined);
});

test("parseBridgeCallRequest accepts arguments_json and falls back to arguments object or string", () => {
	const r1 = parseBridgeCallRequest(
		{ name: "herdr_agent", arguments_json: '{"action":"targets"}' },
		sampleTools,
	);
	assert.deepEqual(r1, { ok: true, name: "herdr_agent", args: { action: "targets" } });

	const r2 = parseBridgeCallRequest(
		{ name: "herdr_agent", arguments: { action: "start", name: "worker-1" } },
		sampleTools,
	);
	assert.deepEqual(r2, { ok: true, name: "herdr_agent", args: { action: "start", name: "worker-1" } });

	const r3 = parseBridgeCallRequest(
		{ name: "herdr_agent", arguments: '{"action":"list"}' },
		sampleTools,
	);
	assert.deepEqual(r3, { ok: true, name: "herdr_agent", args: { action: "list" } });

	const r4 = parseBridgeCallRequest(
		{ name: "herdr_agent", arguments_json: '{"action":"from_json"}', arguments: { action: "from_obj" } },
		sampleTools,
	);
	assert.deepEqual(r4, { ok: true, name: "herdr_agent", args: { action: "from_json" } });

	const r5 = parseBridgeCallRequest({ name: "herdr_agent" }, sampleTools);
	assert.deepEqual(r5, { ok: true, name: "herdr_agent", args: {} });
});

test("mcp-server: tools/list preserves _meta['antigravity/alwaysLoad'] on the wire", async () => {
	const r = await startMcpServer(
		{
			listTools: () => [
				toDirectToolDef(sampleTools[1]),
				bridgeToolInfoDef([sampleTools[3]]),
				bridgeCallToolDef(),
			],
			onToolCall: async () => ({ content: [{ type: "text", text: "ok" }] }),
		},
		{ addDirConfig: false },
	);
	assert.equal(r.ok, true);
	handle = r.handle!;
	const res = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			[TOKEN_HEADER]: handle.token,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
	});
	assert.equal(res.status, 200);
	const text = await res.text();
	const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
	assert.ok(dataLine, "expected SSE data line");
	const payload = JSON.parse(dataLine.slice(5).trim()) as {
		result?: { tools?: Array<{ name: string; _meta?: Record<string, unknown> }> };
	};
	const tools = payload.result?.tools ?? [];
	assert.equal(tools.length, 3);
	assert.deepEqual(tools.find((t) => t.name === "edit")?._meta, { "antigravity/alwaysLoad": true });
	assert.equal(tools.find((t) => t.name === "bridge_tool_info")?._meta, undefined);
	assert.equal(tools.find((t) => t.name === "bridge_call_tool")?._meta, undefined);
});

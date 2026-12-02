// Unit tests for built-in MCP / codemode / tool_search bridging in bridge-catalog.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgedPiTools, isBuiltinMcpTool, type BridgeToolInfo } from "../src/bridge-catalog.ts";

const SAMPLE_TOOLS: BridgeToolInfo[] = [
	{ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" } },
	{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
	{ name: "edit", sourceInfo: { source: "builtin", path: "builtin:edit" } },
	{ name: "codemode", sourceInfo: { source: "builtin", path: "builtin:codemode" } },
	{ name: "tool_search", sourceInfo: { source: "builtin", path: "builtin:tool-search" } },
	{ name: "mcp__suno__generate", sourceInfo: { source: "builtin", path: "builtin:mcp" } },
	{ name: "list_mcp_resources", sourceInfo: { source: "builtin", path: "builtin:mcp" } },
	{ name: "read_mcp_resource", sourceInfo: { source: "builtin", path: "builtin:mcp" } },
	{ name: "seek", sourceInfo: { source: "local", path: "/Users/mommy/.pi/agent/extensions/seek-tool/index.ts" } },
	{ name: "AskAntigravity", sourceInfo: { source: "local", path: "/Users/mommy/.pi/agent/local/pi-antigravity-bridge/extensions/index.ts" } },
	{ name: "legacy_mcp_tool", sourceInfo: { source: "npm:pi-mcp-adapter", path: "/tmp/pi-mcp-adapter" } },
];

const ALL_ACTIVE = SAMPLE_TOOLS.map((t) => t.name);

test("isBuiltinMcpTool identifies builtin:mcp, codemode, tool-search, and excludes file/shell builtins", () => {
	assert.equal(isBuiltinMcpTool({ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" } }), false);
	assert.equal(isBuiltinMcpTool({ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } }), false);
	assert.equal(isBuiltinMcpTool({ name: "codemode", sourceInfo: { source: "builtin", path: "builtin:codemode" } }), true);
	assert.equal(isBuiltinMcpTool({ name: "tool_search", sourceInfo: { source: "builtin", path: "builtin:tool-search" } }), true);
	assert.equal(isBuiltinMcpTool({ name: "mcp__suno__generate", sourceInfo: { source: "builtin", path: "builtin:mcp" } }), true);
	assert.equal(isBuiltinMcpTool({ name: "mcp__zapier__run", sourceInfo: { source: "builtin" } }), true);
	assert.equal(isBuiltinMcpTool({ name: "read_mcp_resource", sourceInfo: { source: "builtin" } }), true);
});

test("bridgedPiTools mode=all exposes builtin MCP/codemode/tool_search and extensions, excludes default builtins and bridge internals", () => {
	const got = bridgedPiTools(SAMPLE_TOOLS, ALL_ACTIVE, "all", new Set()).map((t) => t.name);
	assert.deepEqual(got, [
		"codemode",
		"tool_search",
		"mcp__suno__generate",
		"list_mcp_resources",
		"read_mcp_resource",
		"seek",
		"legacy_mcp_tool",
	]);
});

test("bridgedPiTools mode=mcp exposes builtin MCP/codemode/tool_search and legacy pi-mcp-adapter only", () => {
	const got = bridgedPiTools(SAMPLE_TOOLS, ALL_ACTIVE, "mcp", new Set()).map((t) => t.name);
	assert.deepEqual(got, [
		"codemode",
		"tool_search",
		"mcp__suno__generate",
		"list_mcp_resources",
		"read_mcp_resource",
		"legacy_mcp_tool",
	]);
});

test("bridgedPiTools respects mode=none, active list, and hidden set", () => {
	assert.deepEqual(bridgedPiTools(SAMPLE_TOOLS, ALL_ACTIVE, "none", new Set()), []);
	const got = bridgedPiTools(SAMPLE_TOOLS, ["codemode", "mcp__suno__generate"], "all", new Set(["codemode"])).map((t) => t.name);
	assert.deepEqual(got, ["mcp__suno__generate"]);
});

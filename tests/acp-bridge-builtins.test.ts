// Unit tests for ACP direct builtin catalog admission and ACP_TOOL_NOTE gating
// (fixes agy-bridge-herdr-threads-attribution by exposing pi's bash tool on ACP).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Api, Model, TranscriptContext } from "@earendil-works/pi-ai";
import {
	bridgedPiTools,
	partitionBridgeTools,
	type BridgeToolInfo,
} from "../src/bridge-catalog.ts";
import {
	ACP_TOOL_NOTE,
	TOOL_PRIORITY_NOTE,
	ToolRoundTrips,
	buildFullPrompt,
	createStreamSimple,
} from "../src/provider.ts";
import { SessionStore } from "../src/sessions.ts";
import type { DriverTurnRequest, TurnDriver } from "../src/driver-types.ts";

const SAMPLE_TOOLS: BridgeToolInfo[] = [
	{ name: "read", sourceInfo: { source: "builtin" } },
	{ name: "bash", sourceInfo: { source: "builtin" } },
	{ name: "edit", sourceInfo: { source: "builtin" } },
	{ name: "write", sourceInfo: { source: "builtin" } },
	{ name: "grep", sourceInfo: { source: "builtin" } },
	{ name: "find", sourceInfo: { source: "builtin" } },
	{ name: "ls", sourceInfo: { source: "builtin" } },
	{ name: "codemode", sourceInfo: { source: "builtin" } },
	{ name: "herdr_pane", sourceInfo: { source: "extension" } },
	{ name: "mcp:files", sourceInfo: { source: "pi-mcp-adapter" } },
	{ name: "AskAntigravity", sourceInfo: { source: "extension" } },
];

const ALL_ACTIVE = SAMPLE_TOOLS.map((t) => t.name);

test("bridgedPiTools exposes pi's 7 default builtins directly on ACP when mode=all", () => {
	const exposed = bridgedPiTools(SAMPLE_TOOLS, ALL_ACTIVE, "all", new Set(), "acp");
	const names = exposed.map((t) => t.name);
	assert.deepEqual(names, [
		"read",
		"bash",
		"edit",
		"write",
		"grep",
		"find",
		"ls",
		"herdr_pane",
		"mcp:files",
	]);
	assert.equal(names.includes("codemode"), false, "non-default builtin codemode stays excluded");
	assert.equal(names.includes("AskAntigravity"), false, "internal bridge tools stay excluded");

	const { direct, proxied } = partitionBridgeTools(exposed);
	assert.deepEqual(
		direct.map((t) => t.name),
		["read", "bash", "edit", "write", "grep", "find", "ls"],
	);
	assert.deepEqual(
		proxied.map((t) => t.name),
		["herdr_pane", "mcp:files"],
	);
});

test("bridgedPiTools keeps builtins out on stream-json and on non-all ACP modes", () => {
	assert.deepEqual(
		bridgedPiTools(SAMPLE_TOOLS, ALL_ACTIVE, "all", new Set(), "stream-json").map((t) => t.name),
		["herdr_pane", "mcp:files"],
	);
	assert.deepEqual(
		bridgedPiTools(SAMPLE_TOOLS, ALL_ACTIVE, "all", new Set()).map((t) => t.name),
		["herdr_pane", "mcp:files"],
		"default engine parameter preserves stream-json behavior",
	);
	assert.deepEqual(
		bridgedPiTools(SAMPLE_TOOLS, ALL_ACTIVE, "mcp", new Set(), "acp").map((t) => t.name),
		["mcp:files"],
	);
	assert.deepEqual(
		bridgedPiTools(SAMPLE_TOOLS, ALL_ACTIVE, "none", new Set(), "acp").map((t) => t.name),
		[],
	);
});

test("bridgedPiTools respects hidden and inactive filters for ACP builtins", () => {
	const withoutBash = ALL_ACTIVE.filter((n) => n !== "bash");
	assert.equal(
		bridgedPiTools(SAMPLE_TOOLS, withoutBash, "all", new Set(), "acp").some((t) => t.name === "bash"),
		false,
	);
	assert.equal(
		bridgedPiTools(SAMPLE_TOOLS, ALL_ACTIVE, "all", new Set(["bash"]), "acp").some((t) => t.name === "bash"),
		false,
	);
});

test("buildFullPrompt appends ACP_TOOL_NOTE (including herdr-threads guidance) only when acpToolsDirect=true", () => {
	const withAcp = buildFullPrompt("SYS", "", "hello", { acpToolsDirect: true });
	assert.ok(withAcp.includes(TOOL_PRIORITY_NOTE));
	assert.ok(withAcp.includes(ACP_TOOL_NOTE));
	assert.ok(withAcp.includes("herdr-threads"));
	assert.ok(withAcp.indexOf(ACP_TOOL_NOTE) > withAcp.indexOf(TOOL_PRIORITY_NOTE));

	const withoutAcp = buildFullPrompt("SYS", "", "hello", { acpToolsDirect: false });
	assert.ok(withoutAcp.includes(TOOL_PRIORITY_NOTE));
	assert.equal(withoutAcp.includes(ACP_TOOL_NOTE), false);
});

test("createStreamSimple gates ACP_TOOL_NOTE on engine=acp, bridgeTools=all, and active bash", async () => {
	async function runCase(opts: {
		engine: "acp" | "stream-json";
		bridgeTools: string;
		bashActive: boolean;
	}): Promise<string> {
		const seen: { req?: DriverTurnRequest } = {};
		const makeFakeDriver = () =>
			({
				run: async (req: DriverTurnRequest) => {
					seen.req = req;
					return {
						id: "fake-turn",
						outcome: Promise.resolve({
							status: "OK" as const,
							response: "ok",
							finished: true,
							aborted: false,
							conversationId: "conv-acp-test",
						}),
						next: async () => null,
						pushExternal: () => {},
					};
				},
				reentry: () => null,
			}) as unknown as TurnDriver;
		const fakeStreamDriver = makeFakeDriver();
		const fakeAcpDriver = makeFakeDriver();

		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-builtins-"));
		const prevBridge = process.env.AGY_BRIDGE_TOOLS;
		const prevSys = process.env.AGY_SYSTEM_PROMPT;
		const prevReadOnly = process.env.AGY_READONLY;
		const prevMode = process.env.AGY_MODE;
		process.env.AGY_BRIDGE_TOOLS = opts.bridgeTools;
		process.env.AGY_SYSTEM_PROMPT = "on";
		process.env.AGY_READONLY = "0";
		process.env.AGY_MODE = "accept-edits";

		try {
			const streamSimple = createStreamSimple({
				entries: [{ id: "gemini-4-neon", full: "gemini-4-neon" }],
				store: new SessionStore(path.join(dir, "sessions.json")),
				driver: fakeStreamDriver,
				acpDriver: fakeAcpDriver,
				roundTrips: new ToolRoundTrips(opts.engine === "acp" ? fakeAcpDriver : fakeStreamDriver),
				engine: opts.engine,
				hasActiveTool: (name) => (name === "bash" ? opts.bashActive : true),
			});
			const model = {
				id: "gemini-4-neon",
				name: "gemini-4-neon",
				api: "agy-bridge" as Api,
				provider: "antigravity",
				baseUrl: "agy-bridge://antigravity",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 65_536,
			} as unknown as Model<Api>;
			const context = {
				messages: [
					{ role: "system", content: "You are pi.", timestamp: 1 },
					{ role: "user", content: "run herdr-threads inbox", timestamp: 2 },
				],
			} as unknown as TranscriptContext;
			const stream = streamSimple(model, context, { sessionId: "sess-1" });
			for await (const _ev of stream) {
				// drain
			}
			return seen.req?.prompt ?? "";
		} finally {
			if (prevBridge === undefined) delete process.env.AGY_BRIDGE_TOOLS;
			else process.env.AGY_BRIDGE_TOOLS = prevBridge;
			if (prevSys === undefined) delete process.env.AGY_SYSTEM_PROMPT;
			else process.env.AGY_SYSTEM_PROMPT = prevSys;
			if (prevReadOnly === undefined) delete process.env.AGY_READONLY;
			else process.env.AGY_READONLY = prevReadOnly;
			if (prevMode === undefined) delete process.env.AGY_MODE;
			else process.env.AGY_MODE = prevMode;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	const acpOn = await runCase({ engine: "acp", bridgeTools: "all", bashActive: true });
	assert.ok(acpOn.includes(ACP_TOOL_NOTE), "ACP + all + bash active includes ACP_TOOL_NOTE");

	const bashOff = await runCase({ engine: "acp", bridgeTools: "all", bashActive: false });
	assert.equal(bashOff.includes(ACP_TOOL_NOTE), false, "ACP + bash inactive omits ACP_TOOL_NOTE");

	const mcpOnly = await runCase({ engine: "acp", bridgeTools: "mcp", bashActive: true });
	assert.equal(mcpOnly.includes(ACP_TOOL_NOTE), false, "ACP + mode=mcp omits ACP_TOOL_NOTE");

	const streamEngine = await runCase({ engine: "stream-json", bridgeTools: "all", bashActive: true });
	assert.equal(streamEngine.includes(ACP_TOOL_NOTE), false, "stream-json omits ACP_TOOL_NOTE");
});

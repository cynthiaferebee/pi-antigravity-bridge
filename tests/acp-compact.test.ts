// Unit tests for `/agy compact [focus]` in-place native ACP compaction.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	ACP_COMPACT_FOCUS_GUARD,
	DEFAULT_PI_COMPACTION_RESERVE_TOKENS,
	buildAcpCompactPrompt,
	compactAcpSession,
	evaluateAcpAutoCompact,
	findLatestAssistantMessage,
	formatAcpCompactSummary,
	formatCompactTokens,
	readPiCompactionSettings,
} from "../src/acp/compact.ts";
import { sessionKey } from "../src/provider.ts";
import { SessionStore } from "../src/sessions.ts";
import type {
	DriverActivity,
	DriverSnapshot,
	DriverTurnRequest,
	TurnDriver,
	TurnHandle,
	TurnOutcome,
} from "../src/driver-types.ts";

function fakeDriver(opts: {
	active?: boolean;
	activities?: DriverActivity[];
	outcome?: TurnOutcome;
	throwOnRun?: Error;
}): { driver: TurnDriver; requests: DriverTurnRequest[] } {
	const requests: DriverTurnRequest[] = [];
	const dummyHandle: TurnHandle = {
		id: "active-1",
		outcome: Promise.resolve({
			conversationId: "conv-1",
			status: "OK",
			response: "",
			finished: true,
			aborted: false,
		}),
		next: async () => null,
		pushExternal: () => {},
	};
	const driver: TurnDriver = {
		get state() {
			return opts.active ? "running" : "ready";
		},
		get activeHandle() {
			return opts.active ? dummyHandle : null;
		},
		async run(req) {
			requests.push(req);
			if (opts.throwOnRun) throw opts.throwOnRun;
			const items = [...(opts.activities ?? [])];
			let idx = 0;
			const outcome: TurnOutcome = opts.outcome ?? {
				conversationId: req.conversationId ?? "conv-new",
				status: "OK",
				response: "",
				finished: true,
				aborted: false,
			};
			return {
				id: "compact-1",
				outcome: Promise.resolve(outcome),
				next: async () => (idx < items.length ? items[idx++]! : null),
				pushExternal: () => {},
			};
		},
		reentry() {
			return opts.active ? dummyHandle : null;
		},
		kickIdle() {},
		set onTurnEnd(_fn) {},
		async close() {},
		snapshot(): DriverSnapshot {
			return {
				state: "ready",
				stats: { spawns: 1, turns: 1, reused: 0, recycles: 0, recycleReasons: {} },
				lifecycle: [],
				engine: "acp",
			};
		},
	};
	return { driver, requests };
}

function makeTempStore(): { store: SessionStore; cleanup: () => void } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-compact-test-"));
	return {
		store: new SessionStore(path.join(dir, "sessions.json")),
		cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
	};
}

test("buildAcpCompactPrompt handles bare /compact and focus preserving case with no-tools guard", () => {
	assert.equal(buildAcpCompactPrompt(), "/compact");
	assert.equal(buildAcpCompactPrompt("   "), "/compact");
	assert.equal(
		buildAcpCompactPrompt("  Keep Fact A (AMBER-91) and ticket #42  "),
		`/compact Keep Fact A (AMBER-91) and ticket #42 ${ACP_COMPACT_FOCUS_GUARD}`,
	);
});

test("formatCompactTokens and formatAcpCompactSummary format occupancy drops cleanly", () => {
	assert.equal(formatCompactTokens(950), "950");
	assert.equal(formatCompactTokens(19_598), "19.6K");
	assert.equal(formatCompactTokens(1_048_576), "1.05M");
	assert.equal(
		formatAcpCompactSummary({
			ok: true,
			conversationId: "conv-1",
			beforeTokens: 93_925,
			afterTokens: 19_598,
			savedPct: 79,
			response: "",
		}),
		"93.9K → 19.6K tokens (-79%)",
	);
});

test("compactAcpSession refuses non-ACP engine without invoking driver or onStart", async () => {
	const { store, cleanup } = makeTempStore();
	try {
		const { driver, requests } = fakeDriver({});
		let started = false;
		const res = await compactAcpSession({
			driver,
			store,
			engine: "stream-json",
			sessionId: "sess-1",
			cwd: "/work",
			model: "gemini-4-neon",
			mode: "accept-edits",
			skipPermissions: true,
			onStart: () => {
				started = true;
			},
		});
		assert.equal(res.ok, false);
		if (!res.ok) assert.equal(res.reason, "unsupported-engine");
		assert.equal(started, false);
		assert.equal(requests.length, 0);
	} finally {
		cleanup();
	}
});

test("compactAcpSession refuses when session is busy or driver has an active turn", async () => {
	const { store, cleanup } = makeTempStore();
	try {
		const key = sessionKey({ sessionId: "sess-1" } as never, "/work", "acp");
		store.set(key, { conversationId: "conv-1", lastStepIdx: -1, lastMessageCount: 4 });
		const { driver, requests } = fakeDriver({ active: true });
		const res = await compactAcpSession({
			driver,
			store,
			engine: "acp",
			sessionId: "sess-1",
			cwd: "/work",
			model: "gemini-4-neon",
			mode: "accept-edits",
			skipPermissions: true,
		});
		assert.equal(res.ok, false);
		if (!res.ok) assert.equal(res.reason, "busy");
		assert.equal(requests.length, 0);
	} finally {
		cleanup();
	}
});

test("compactAcpSession refuses when no Antigravity conversation is bound", async () => {
	const { store, cleanup } = makeTempStore();
	try {
		const { driver, requests } = fakeDriver({});
		const res = await compactAcpSession({
			driver,
			store,
			engine: "acp",
			sessionId: "sess-missing",
			cwd: "/work",
			model: "gemini-4-neon",
			mode: "accept-edits",
			skipPermissions: true,
		});
		assert.equal(res.ok, false);
		if (!res.ok) assert.equal(res.reason, "no-session");
		assert.equal(requests.length, 0);
	} finally {
		cleanup();
	}
});

test("compactAcpSession succeeds on bare /compact with empty response and uses usage_update occupancy", async () => {
	const { store, cleanup } = makeTempStore();
	try {
		const key = sessionKey({ sessionId: "sess-1" } as never, "/work", "acp");
		store.set(key, { conversationId: "conv-bound", lastStepIdx: -1, lastMessageCount: 12 });
		const { driver, requests } = fakeDriver({
			activities: [
				{ type: "usage", usage: { total_tokens: 93_925 } },
				{ type: "usage", usage: { total_tokens: 19_598 } },
				// Final PromptResponse.usage billing sum carries input/output and must not overwrite occupancy:
				{
					type: "usage",
					usage: { input_tokens: 22_004, output_tokens: 1_379, cache_read_tokens: 90_140, total_tokens: 113_523 },
				},
			],
			outcome: {
				conversationId: "conv-bound",
				status: "OK",
				response: "",
				usage: { input_tokens: 22_004, output_tokens: 1_379, cache_read_tokens: 90_140, total_tokens: 113_523 },
				finished: true,
				aborted: false,
			},
		});
		let started = false;
		const res = await compactAcpSession({
			driver,
			store,
			engine: "acp",
			sessionId: "sess-1",
			cwd: "/work",
			model: "gemini-4-neon",
			effort: "high",
			mode: "accept-edits",
			skipPermissions: true,
			onStart: () => {
				started = true;
			},
		});
		assert.equal(started, true);
		assert.equal(requests.length, 1);
		assert.equal(requests[0]!.prompt, "/compact");
		assert.equal(requests[0]!.conversationId, "conv-bound");
		assert.equal(res.ok, true);
		if (res.ok) {
			assert.equal(res.conversationId, "conv-bound");
			assert.equal(res.beforeTokens, 93_925);
			assert.equal(res.afterTokens, 19_598);
			assert.equal(res.savedPct, 79);
			assert.equal(res.response, "");
		}
		// Binding stays intact in place:
		assert.equal(store.get(key)?.conversationId, "conv-bound");
	} finally {
		cleanup();
	}
});

test("compactAcpSession falls back to knownContextTokens when only one usage_update arrives", async () => {
	const { store, cleanup } = makeTempStore();
	try {
		const key = sessionKey({ sessionId: "sess-1" } as never, "/work", "acp");
		store.set(key, { conversationId: "conv-bound", lastStepIdx: -1, lastMessageCount: 12 });
		const { driver, requests } = fakeDriver({
			activities: [{ type: "usage", usage: { total_tokens: 21_400 } }],
			outcome: {
				conversationId: "conv-bound",
				status: "OK",
				response: "# Context compacted\nReady.",
				finished: true,
				aborted: false,
			},
		});
		const res = await compactAcpSession({
			driver,
			store,
			engine: "acp",
			sessionId: "sess-1",
			cwd: "/work",
			model: "gemini-4-neon",
			mode: "accept-edits",
			skipPermissions: true,
			focus: "Preserve API contract",
			knownContextTokens: 251_967,
		});
		assert.equal(requests[0]!.prompt, `/compact Preserve API contract ${ACP_COMPACT_FOCUS_GUARD}`);
		assert.equal(res.ok, true);
		if (res.ok) {
			assert.equal(res.beforeTokens, 251_967);
			assert.equal(res.afterTokens, 21_400);
			assert.equal(res.savedPct, 92);
			assert.equal(res.response, "# Context compacted\nReady.");
		}
	} finally {
		cleanup();
	}
});

test("compactAcpSession detects silent fresh-session fallback and reports session-replaced error", async () => {
	const { store, cleanup } = makeTempStore();
	try {
		const key = sessionKey({ sessionId: "sess-1" } as never, "/work", "acp");
		store.set(key, { conversationId: "conv-old", lastStepIdx: -1, lastMessageCount: 8 });
		const { driver } = fakeDriver({
			outcome: {
				conversationId: "conv-fresh-fallback",
				status: "OK",
				response: "",
				finished: true,
				aborted: false,
			},
		});
		const res = await compactAcpSession({
			driver,
			store,
			engine: "acp",
			sessionId: "sess-1",
			cwd: "/work",
			model: "gemini-4-neon",
			mode: "accept-edits",
			skipPermissions: true,
		});
		assert.equal(res.ok, false);
		if (!res.ok) assert.equal(res.reason, "session-replaced");
		assert.equal(store.get(key)?.conversationId, "conv-old");
	} finally {
		cleanup();
	}
});

test("compactAcpSession surfaces driver errors cleanly", async () => {
	const { store, cleanup } = makeTempStore();
	try {
		const key = sessionKey({ sessionId: "sess-1" } as never, "/work", "acp");
		store.set(key, { conversationId: "conv-old", lastStepIdx: -1, lastMessageCount: 8 });
		const { driver } = fakeDriver({
			outcome: {
				conversationId: "conv-old",
				status: "ERROR",
				response: "",
				error: "ACP prompt failed: connection lost",
				finished: true,
				aborted: false,
			},
		});
		const res = await compactAcpSession({
			driver,
			store,
			engine: "acp",
			sessionId: "sess-1",
			cwd: "/work",
			model: "gemini-4-neon",
			mode: "accept-edits",
			skipPermissions: true,
		});
		assert.equal(res.ok, false);
		if (!res.ok) {
			assert.equal(res.reason, "driver-error");
			assert.match(res.message, /connection lost/);
		}
	} finally {
		cleanup();
	}
});

test("readPiCompactionSettings merges global + project settings and respects modelOverrides", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pi-settings-test-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "proj");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	try {
		// Defaults when no files exist:
		assert.deepEqual(readPiCompactionSettings({ agentDir, cwd }), {
			enabled: true,
			reserveTokens: DEFAULT_PI_COMPACTION_RESERVE_TOKENS,
		});

		// Global settings + modelOverride:
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({
				compaction: {
					enabled: true,
					reserveTokens: 50_000,
					modelOverrides: {
						"antigravity/gemini-4-neon": { reserveTokens: 120_000 },
					},
				},
			}),
		);
		assert.deepEqual(
			readPiCompactionSettings({ agentDir, cwd, modelKey: "antigravity/gemini-4-neon" }),
			{ enabled: true, reserveTokens: 120_000 },
		);
		assert.deepEqual(
			readPiCompactionSettings({ agentDir, cwd, modelKey: "antigravity/gemini-3.8-flash" }),
			{ enabled: true, reserveTokens: 50_000 },
		);

		// Project settings override global:
		fs.writeFileSync(
			path.join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				compaction: {
					enabled: false,
					modelOverrides: {
						"antigravity/gemini-4-neon": { reserveTokens: 200_000 },
					},
				},
			}),
		);
		assert.deepEqual(
			readPiCompactionSettings({ agentDir, cwd, modelKey: "antigravity/gemini-4-neon" }),
			{ enabled: false, reserveTokens: 200_000 },
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("evaluateAcpAutoCompact matches pi threshold/overflow rules and deduplicates by watermark", () => {
	const baseMsg = {
		role: "assistant",
		provider: "antigravity",
		stopReason: "stop",
		timestamp: 1000,
		usage: { totalTokens: 985_000, input: 10_000, cacheRead: 975_000 },
	};
	// Crosses 1,000,000 - 16,384 = 983,616 -> triggers threshold:
	assert.deepEqual(
		evaluateAcpAutoCompact({
			enabled: true,
			reserveTokens: 16_384,
			contextWindow: 1_000_000,
			assistantMessage: baseMsg,
		}),
		{ trigger: true, reason: "threshold", contextTokens: 985_000 },
	);
	// Same timestamp already compacted -> deduped (prevents double-compact):
	assert.deepEqual(
		evaluateAcpAutoCompact({
			enabled: true,
			reserveTokens: 16_384,
			contextWindow: 1_000_000,
			assistantMessage: baseMsg,
			lastCompactedTimestamp: 1000,
		}),
		{ trigger: false },
	);
	// Newer turn above threshold -> triggers again:
	assert.deepEqual(
		evaluateAcpAutoCompact({
			enabled: true,
			reserveTokens: 16_384,
			contextWindow: 1_000_000,
			assistantMessage: { ...baseMsg, timestamp: 2000 },
			lastCompactedTimestamp: 1000,
		}),
		{ trigger: true, reason: "threshold", contextTokens: 985_000 },
	);
	// Below threshold -> does not trigger:
	assert.deepEqual(
		evaluateAcpAutoCompact({
			enabled: true,
			reserveTokens: 16_384,
			contextWindow: 1_000_000,
			assistantMessage: { ...baseMsg, usage: { totalTokens: 251_967 } },
		}),
		{ trigger: false, contextTokens: 251_967 },
	);
	// Disabled in settings -> does not trigger:
	assert.deepEqual(
		evaluateAcpAutoCompact({
			enabled: false,
			reserveTokens: 16_384,
			contextWindow: 1_000_000,
			assistantMessage: baseMsg,
		}),
		{ trigger: false },
	);
	// Non-antigravity provider -> does not trigger:
	assert.deepEqual(
		evaluateAcpAutoCompact({
			enabled: true,
			reserveTokens: 16_384,
			contextWindow: 1_000_000,
			assistantMessage: { ...baseMsg, provider: "anthropic" },
		}),
		{ trigger: false },
	);
	// Explicit context-overflow error -> triggers overflow:
	assert.deepEqual(
		evaluateAcpAutoCompact({
			enabled: true,
			reserveTokens: 16_384,
			contextWindow: 1_000_000,
			assistantMessage: {
				role: "assistant",
				provider: "antigravity",
				stopReason: "error",
				timestamp: 3000,
				errorMessage: "maximum context length exceeded",
			},
		}),
		{ trigger: true, reason: "overflow" },
	);
});

test("findLatestAssistantMessage handles both raw messages and session branch entries", () => {
	const m1 = { role: "user", timestamp: 1 };
	const m2 = { role: "assistant", provider: "antigravity", timestamp: 2 };
	assert.equal(findLatestAssistantMessage([m1, m2]), m2);
	assert.equal(
		findLatestAssistantMessage([
			{ type: "message", message: m1 },
			{ type: "message", message: m2 },
			{ type: "custom", customType: "agy-native-event" },
		]),
		m2,
	);
});

test("compactAcpSession respects leanAgent session key scoping", async () => {
	const { store, cleanup } = makeTempStore();
	try {
		const leanKey = sessionKey({ sessionId: "sess-lean" } as never, "/work", "acp", true);
		store.set(leanKey, { conversationId: "conv-lean", lastStepIdx: -1, lastMessageCount: 6 });
		const { driver, requests } = fakeDriver({
			activities: [
				{ type: "usage", usage: { total_tokens: 50_000 } },
				{ type: "usage", usage: { total_tokens: 12_000 } },
			],
			outcome: {
				conversationId: "conv-lean",
				status: "OK",
				response: "",
				finished: true,
				aborted: false,
			},
		});
		// Without leanAgent=true, default key has no binding:
		const miss = await compactAcpSession({
			driver,
			store,
			engine: "acp",
			leanAgent: false,
			sessionId: "sess-lean",
			cwd: "/work",
			model: "gemini-4-neon",
			mode: "accept-edits",
			skipPermissions: true,
		});
		assert.equal(miss.ok, false);
		if (!miss.ok) assert.equal(miss.reason, "no-session");

		// With leanAgent=true, resolves the @acp@lean binding and compacts in place:
		const hit = await compactAcpSession({
			driver,
			store,
			engine: "acp",
			leanAgent: true,
			sessionId: "sess-lean",
			cwd: "/work",
			model: "gemini-4-neon",
			mode: "accept-edits",
			skipPermissions: true,
		});
		assert.equal(hit.ok, true);
		assert.equal(requests.length, 1);
		assert.equal(requests[0]!.conversationId, "conv-lean");
		if (hit.ok) {
			assert.equal(hit.beforeTokens, 50_000);
			assert.equal(hit.afterTokens, 12_000);
			assert.equal(hit.savedPct, 76);
		}
	} finally {
		cleanup();
	}
});

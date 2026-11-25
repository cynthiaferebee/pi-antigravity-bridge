// Unit tests for multi-inference usage normalization and session_compact unbinding.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Api, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { contextCorrectedUsage, toPiUsage, type AgyUsage } from "../src/stream-events.ts";
import { SessionStore } from "../src/sessions.ts";
import {
	SYSTEM_PROMPT_PREAMBLE,
	ToolRoundTrips,
	createStreamSimple,
	sessionKey,
	unbindSessionForCompact,
} from "../src/provider.ts";
import type { DriverActivity, DriverSnapshot, DriverTurnRequest, TurnDriver, TurnHandle, TurnOutcome } from "../src/driver-types.ts";

function emptyPiUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

test("contextCorrectedUsage preserves exact single-inference usage without occupancy frame", () => {
	const raw: AgyUsage = {
		input_tokens: 29_267,
		output_tokens: 3_643,
		cache_read_tokens: 26_887,
		total_tokens: 59_797,
	};
	const fixed = contextCorrectedUsage(raw, { toolBatches: 0 });
	assert.equal(fixed.input_tokens, 29_267);
	assert.equal(fixed.output_tokens, 3_643);
	assert.equal(fixed.cache_read_tokens, 26_887);
	assert.equal(fixed.total_tokens, 59_797);
});

test("contextCorrectedUsage scales multi-inference cacheRead so pi isContextOverflow does not false-fire at 33% ctx", () => {
	const contextWindow = 1_000_000;
	// 4 inferences (3 tool batches) at ~330k context: raw cacheRead sums to 1.32M.
	const raw: AgyUsage = {
		input_tokens: 10_000,
		output_tokens: 2_000,
		cache_read_tokens: 1_320_000,
		total_tokens: 1_332_000,
	};
	const fixed = contextCorrectedUsage(raw, { toolBatches: 3 });
	assert.equal(fixed.cache_read_tokens, 330_000);
	assert.equal(fixed.input_tokens, 10_000);
	assert.equal(fixed.total_tokens, 342_000);

	const piUsage = emptyPiUsage();
	toPiUsage(fixed, piUsage);
	// Mirrors pi-ai isContextOverflow(): stopReason === "stop" && usage.input + usage.cacheRead > contextWindow
	assert.equal(piUsage.input + piUsage.cacheRead > contextWindow, false);
	assert.equal(piUsage.totalTokens, 342_000);
});

test("contextCorrectedUsage clamps input + cacheRead to authoritative contextUsed when occupancy frame is present", () => {
	// Real agy acp 1.5.17 live capture: cold-cache multi-inference turn where raw input alone exceeded contextUsed.
	const raw: AgyUsage = {
		input_tokens: 91_475,
		output_tokens: 12_698,
		cache_read_tokens: 652_373,
		total_tokens: 756_546,
	};
	const fixed = contextCorrectedUsage(raw, { toolBatches: 7, contextUsed: 90_209 });
	assert.equal(fixed.total_tokens, 90_209);
	assert.ok((fixed.input_tokens ?? 0) > 0);
	assert.ok((fixed.cache_read_tokens ?? 0) > 0);
	assert.equal((fixed.input_tokens ?? 0) + (fixed.cache_read_tokens ?? 0), 90_209);
});

test("contextCorrectedUsage still allows genuine >contextWindow overflow to trigger", () => {
	const contextWindow = 1_000_000;
	const raw: AgyUsage = {
		input_tokens: 50_000,
		output_tokens: 2_000,
		cache_read_tokens: 4_000_000,
		total_tokens: 4_052_000,
	};
	const fixed = contextCorrectedUsage(raw, { toolBatches: 3 });
	const piUsage = emptyPiUsage();
	toPiUsage(fixed, piUsage);
	assert.equal(piUsage.input + piUsage.cacheRead, 1_050_000);
	assert.equal(piUsage.input + piUsage.cacheRead > contextWindow, true);
});

test("contextCorrectedUsage preserves absent cache_read_tokens when clamping input to contextUsed", () => {
	const raw: AgyUsage = {
		input_tokens: 120_000,
		output_tokens: 1_000,
		total_tokens: 121_000,
	};
	const fixed = contextCorrectedUsage(raw, { toolBatches: 2, contextUsed: 80_000 });
	assert.equal(fixed.input_tokens, 80_000);
	assert.equal(fixed.cache_read_tokens, undefined);
	assert.equal(fixed.total_tokens, 80_000);
});

test("unbindSessionForCompact deletes only the compacted session key and preserves sibling sessions on disk", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-compact-test-"));
	const storeFile = path.join(dir, "sessions.json");
	try {
		const store = new SessionStore(storeFile);
		const keyA = sessionKey({ sessionId: "sess-a" } as never, "/work", "acp");
		const keyB = sessionKey({ sessionId: "sess-b" } as never, "/work", "acp");
		const keyAStream = sessionKey({ sessionId: "sess-a" } as never, "/work", "stream-json");

		store.set(keyA, { conversationId: "conv-a", lastStepIdx: -1, lastMessageCount: 20 });
		store.set(keyB, { conversationId: "conv-b", lastStepIdx: -1, lastMessageCount: 15 });
		store.set(keyAStream, { conversationId: "conv-a-stream", lastStepIdx: -1, lastMessageCount: 10 });
		await store.flush();

		const res = unbindSessionForCompact({ store, sessionId: "sess-a", cwd: "/work", engine: "acp" });
		assert.deepEqual(res, { key: keyA, unboundConversationId: "conv-a" });
		assert.equal(store.get(keyA), null);
		assert.equal(store.get(keyB)?.conversationId, "conv-b");
		assert.equal(store.get(keyAStream)?.conversationId, "conv-a-stream");

		// Unbinding an already-unbound session is a safe no-op.
		const noop = unbindSessionForCompact({ store, sessionId: "sess-none", cwd: "/work", engine: "acp" });
		assert.equal(noop.unboundConversationId, null);

		await store.flush();
		const reloaded = new SessionStore(storeFile);
		assert.equal(reloaded.get(keyA), null);
		assert.equal(reloaded.get(keyB)?.conversationId, "conv-b");
		assert.equal(reloaded.get(keyAStream)?.conversationId, "conv-a-stream");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("next turn after session_compact unbind starts fresh conversation with system prompt and compaction summary", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-compact-e2e-"));
	const storeFile = path.join(dir, "sessions.json");
	try {
		const store = new SessionStore(storeFile);
		const seenRequests: DriverTurnRequest[] = [];
		let turnNum = 0;

		const fakeAcpDriver: TurnDriver = {
			state: "ready",
			activeHandle: null,
			onTurnEnd: undefined,
			pushExternal() {},
			kickIdle() {},
			reentry() {
				return null;
			},
			async close() {},
			snapshot(): DriverSnapshot {
				return {
					state: "ready",
					stats: { spawns: 1, turns: turnNum, reused: 0, recycles: 0, recycleReasons: {} },
					lifecycle: [],
				};
			},
			async run(req: DriverTurnRequest): Promise<TurnHandle> {
				seenRequests.push(req);
				turnNum += 1;
				const convId = req.conversationId ?? `conv-fresh-${turnNum}`;
				const activities: DriverActivity[] = [{ type: "text", delta: `reply ${turnNum}` }];
				const outcome: TurnOutcome = {
					conversationId: convId,
					status: "OK",
					response: `reply ${turnNum}`,
					finished: true,
					aborted: false,
				};
				return {
					id: `turn-${turnNum}`,
					outcome: Promise.resolve(outcome),
					async next() {
						return activities.shift() ?? null;
					},
					pushExternal() {},
				};
			},
		};

		const roundTrips = new ToolRoundTrips(() => fakeAcpDriver);
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-4-neon", full: "Gemini 4 Neon", contextWindow: 1_000_000 }],
			store,
			acpDriver: fakeAcpDriver,
			roundTrips,
			engine: "acp",
		});

		const model = {
			id: "gemini-4-neon",
			name: "Gemini 4 Neon",
			api: "agy-bridge",
			provider: "antigravity",
			baseUrl: "agy-bridge://antigravity",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
		} as unknown as Model<Api>;

		const drain = async (s: ReturnType<typeof streamSimple>) => {
			for await (const _ev of s) { /* consume */ }
		};

		// Turn 1: initial turn binds conv-fresh-1.
		const ctx1: TranscriptContext = {
			messages: [
				{ role: "system", content: "You are helpful.", timestamp: 1 } as never,
				{ role: "user", content: "first question", timestamp: 2 },
			],
		};
		await drain(streamSimple(model, ctx1, { sessionId: "sess-1", cwd: "/work" } as never));
		assert.equal(seenRequests[0]!.conversationId, null);
		assert.equal(store.get(sessionKey({ sessionId: "sess-1" } as never, "/work", "acp"))?.conversationId, "conv-fresh-1");

		// Simulate pi session_compact firing for sess-1.
		const unbound = unbindSessionForCompact({ store, sessionId: "sess-1", cwd: "/work", engine: "acp" });
		assert.equal(unbound.unboundConversationId, "conv-fresh-1");

		// Turn 2: post-compaction transcript with compaction summary + new user message.
		const ctx2: TranscriptContext = {
			messages: [
				{ role: "system", content: "You are helpful.", timestamp: 1 } as never,
				{
					role: "user",
					content: "The conversation history before this point was compacted into the following summary:\n<summary>\nKey decision: keep A.\n</summary>",
					timestamp: 3,
				},
				{ role: "user", content: "continue work", timestamp: 4 },
			],
		};
		await drain(streamSimple(model, ctx2, { sessionId: "sess-1", cwd: "/work" } as never));

		assert.equal(seenRequests.length, 2);
		assert.equal(seenRequests[1]!.conversationId, null);
		assert.match(seenRequests[1]!.prompt, new RegExp(SYSTEM_PROMPT_PREAMBLE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.match(seenRequests[1]!.contextBlock?.text ?? "", /\[pi compaction summary\]/);
		assert.match(seenRequests[1]!.contextBlock?.text ?? "", /Key decision: keep A\./);
		assert.equal(store.get(sessionKey({ sessionId: "sess-1" } as never, "/work", "acp"))?.conversationId, "conv-fresh-2");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

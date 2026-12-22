// Unit tests for fast-failing pi-bridge tool calls, approvals, and polls when
// no streamSimple turn consumer is active (e.g. during out-of-band ACP compaction).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { compactAcpSession } from "../src/acp/compact.ts";
import { startMcpServer, TOKEN_HEADER, type McpServerHandle } from "../src/mcp-server.ts";
import {
	POLL_TOOL_NAME,
	ToolRoundTrips,
	answerPoll,
	sessionKey,
} from "../src/provider.ts";
import { SessionStore } from "../src/sessions.ts";
import type {
	DriverActivity,
	DriverSnapshot,
	TurnDriver,
	TurnHandle,
	TurnOutcome,
} from "../src/driver-types.ts";

let mcpHandle: McpServerHandle | null = null;

afterEach(async () => {
	if (mcpHandle) {
		await mcpHandle.close();
		mcpHandle = null;
	}
});

interface ControlledTurn {
	handle: TurnHandle;
	pushed: DriverActivity[];
	finish: (outcome?: Partial<TurnOutcome>) => void;
}

function createControlledDriver(): {
	driver: TurnDriver;
	setTurn: (id?: string) => ControlledTurn;
	clearTurn: () => void;
} {
	let active: TurnHandle | null = null;

	const makeTurn = (id = "turn-1"): ControlledTurn => {
		const pushed: DriverActivity[] = [];
		let resolveOutcome!: (o: TurnOutcome) => void;
		const outcome = new Promise<TurnOutcome>((r) => {
			resolveOutcome = r;
		});
		const handle: TurnHandle = {
			id,
			outcome,
			next: async () => null,
			pushExternal: (activity) => {
				pushed.push(activity);
			},
		};
		active = handle;
		return {
			handle,
			pushed,
			finish: (partial) => {
				if (active?.id === id) active = null;
				resolveOutcome({
					conversationId: "conv-1",
					status: "OK",
					response: "",
					finished: true,
					aborted: false,
					...partial,
				});
			},
		};
	};

	const driver: TurnDriver = {
		get state() {
			return active ? "running" : "ready";
		},
		get activeHandle() {
			return active;
		},
		async run() {
			throw new Error("not implemented in controlled driver");
		},
		reentry() {
			return active;
		},
		kickIdle() {},
		set onTurnEnd(_fn: ((outcome: TurnOutcome) => void) | undefined) {},
		async close() {
			active = null;
		},
		snapshot(): DriverSnapshot {
			return {
				state: active ? "running" : "ready",
				stats: { spawns: 1, turns: 1, reused: 0, recycles: 0, recycleReasons: {} },
				lifecycle: [],
				engine: "acp",
			};
		},
	};

	return {
		driver,
		setTurn: makeTurn,
		clearTurn: () => {
			active = null;
		},
	};
}

test("ToolRoundTrips fails fast when activeHandle has no attached streamSimple turn consumer", async () => {
	const { driver, setTurn } = createControlledDriver();
	const turn = setTurn("non-turn-1");
	const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 50 });

	const startedAt = Date.now();
	await assert.rejects(
		roundTrips.onToolCall("call-1", "read", { path: "/tmp/handoff.md" }, new AbortController().signal),
		(err: unknown) => {
			assert.ok(err instanceof Error);
			assert.match(err.message, /no active pi turn consumer/i);
			assert.match(err.message, /stop and finish immediately/i);
			assert.match(err.message, new RegExp(POLL_TOOL_NAME));
			return true;
		},
	);
	assert.ok(Date.now() - startedAt < 50, "must fail fast without waiting for escalation");
	assert.equal(turn.pushed.length, 0, "must not push bridge_call into an unattached handle");
	assert.equal(roundTrips.pendingIds.length, 0);
	assert.equal(roundTrips.poll("call-1"), undefined);
	turn.finish();
});

test("ToolRoundTrips allows calls while turn consumer is attached and fails fast again once turn settles", async () => {
	const { driver, setTurn } = createControlledDriver();
	const turn = setTurn("stream-turn-1");
	const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 5_000 });

	roundTrips.attachTurn(turn.handle);
	assert.equal(roundTrips.unavailableReason(), null);

	const callPromise = roundTrips.onToolCall("call-ok", "read", { path: "/tmp/a.txt" }, new AbortController().signal);
	assert.equal(turn.pushed.length, 1);
	assert.equal(turn.pushed[0]?.type, "bridge_call");

	const resolved = roundTrips.resolve("call-ok", "file body", false);
	assert.equal(resolved, true);
	const result = await callPromise;
	assert.equal("escalated" in result, false);
	if (!("escalated" in result)) {
		assert.equal(result.isError, false);
		assert.deepEqual(result.content, [{ type: "text", text: "file body" }]);
	}

	// Settling outcome automatically detaches the handle id.
	turn.finish();
	await new Promise((r) => setTimeout(r, 10));
	assert.match(roundTrips.unavailableReason() ?? "", /no active antigravity turn/i);
});

test("ToolRoundTrips.suspend rejects tool calls, approvals, and polls immediately even on an attached turn", async () => {
	const { driver, setTurn } = createControlledDriver();
	const turn = setTurn("stream-turn-2");
	const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 25 });
	roundTrips.attachTurn(turn.handle);

	// Escalate one call while active so a running entry exists in the poll registry.
	const escalated = await roundTrips.onToolCall(
		"call-esc",
		"bash",
		{ command: "sleep 10" },
		new AbortController().signal,
	);
	assert.equal("escalated" in escalated, true);
	assert.equal(roundTrips.poll("call-esc")?.state, "running");

	// Wire approval park to verify fail-closed immediate denial under suspension.
	const decisions: Array<{ ticket: string; allow: boolean; reason?: string }> = [];
	roundTrips.approvalPark = {
		has: () => true,
		resolve: (ticket, decision) => {
			decisions.push({ ticket, ...decision });
			return true;
		},
	};

	const release = roundTrips.suspend("compaction is in progress");
	try {
		const t0 = Date.now();
		await assert.rejects(
			roundTrips.onToolCall("call-during-compact", "read", { path: "/tmp/x" }, new AbortController().signal),
			/compaction is in progress/i,
		);
		// answerPoll must NOT block for POLL_WAIT_MS (110s) even though call-esc is "running"!
		const pollRes = await answerPoll(roundTrips, "call-esc", new AbortController().signal);
		assert.equal(pollRes.isError, true);
		assert.match(pollRes.content[0]?.text ?? "", /compaction is in progress/i);
		assert.match(pollRes.content[0]?.text ?? "", /stop and finish immediately/i);
		assert.ok(Date.now() - t0 < 100, "answerPoll and onToolCall must both fail fast");

		// onApproval must deny fail-closed without pushing into the handle.
		const pushedBefore = turn.pushed.length;
		roundTrips.onApproval("ticket-1", {
			toolCall: { name: "write_file", args: { path: "/tmp/x" } },
		});
		assert.equal(turn.pushed.length, pushedBefore);
		assert.equal(decisions.length, 1);
		assert.equal(decisions[0]?.allow, false);
		assert.match(decisions[0]?.reason ?? "", /compaction is in progress/i);
	} finally {
		release();
		// Idempotent second release is safe.
		release();
		// Clean up the pending escalated call so timers do not keep the test open.
		roundTrips.resolve("call-esc", "done", false);
		turn.finish();
	}
	assert.equal(roundTrips.suspendedReason, undefined);
});

test("compactAcpSession suspends ToolRoundTrips during compaction and releases on completion or error", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-compact-fastfail-"));
	try {
		const store = new SessionStore(path.join(dir, "sessions.json"));
		const key = sessionKey({ sessionId: "sess-1" } as never, "/work", "acp");
		store.set(key, { conversationId: "conv-1", lastStepIdx: -1, lastMessageCount: 5 });

		let liveHandle: TurnHandle | null = null;
		const observed: {
			onToolCallErr: unknown;
			pollResult: { isError?: boolean; text: string } | null;
			mcpError: { isError?: boolean; text: string } | null;
		} = {
			onToolCallErr: null,
			pollResult: null,
			mcpError: null,
		};

		const driver: TurnDriver = {
			get state() {
				return liveHandle ? "running" : "ready";
			},
			get activeHandle() {
				return liveHandle;
			},
			async run(req) {
				let step = 0;
				let resolveOutcome!: (o: TurnOutcome) => void;
				const outcome = new Promise<TurnOutcome>((r) => {
					resolveOutcome = r;
				});
				const handle: TurnHandle = {
					id: "compact-handle-1",
					outcome,
					pushExternal: () => {
						throw new Error("pushExternal must never be called during compaction");
					},
					next: async () => {
						if (step === 0) {
							step++;
							// Simulate agy calling mcp_pi-bridge_read + bridge_poll_result + MCP HTTP tools/call
							// mid-compaction while activeHandle is non-null.
							try {
								await roundTrips.onToolCall(
									"mid-read",
									"read",
									{ path: "/tmp/pi-handoff.md" },
									new AbortController().signal,
								);
							} catch (e) {
								observed.onToolCallErr = e;
							}
							const p = await answerPoll(roundTrips, "fake-id", new AbortController().signal);
							observed.pollResult = { isError: p.isError, text: p.content[0]?.text ?? "" };

							if (mcpHandle) {
								const res = await fetch(`http://127.0.0.1:${mcpHandle.port}/mcp`, {
									method: "POST",
									headers: {
										"content-type": "application/json",
										accept: "application/json, text/event-stream",
										[TOKEN_HEADER]: mcpHandle.token,
									},
									body: JSON.stringify({
										jsonrpc: "2.0",
										id: 99,
										method: "tools/call",
										params: { name: "read", arguments: { path: "/tmp/pi-handoff.md" } },
									}),
								});
								const body = await res.text();
								const dataLine = body.split("\n").find((l) => l.startsWith("data:"));
								const parsed = JSON.parse((dataLine ?? "").slice(5).trim()) as {
									result?: { isError?: boolean; content?: Array<{ text?: string }> };
								};
								observed.mcpError = {
									isError: parsed.result?.isError,
									text: parsed.result?.content?.[0]?.text ?? "",
								};
							}

							return { type: "usage", usage: { total_tokens: 320_000 } };
						}
						if (step === 1) {
							step++;
							return { type: "usage", usage: { total_tokens: 45_000 } };
						}
						liveHandle = null;
						resolveOutcome({
							conversationId: req.conversationId ?? "conv-1",
							status: "OK",
							response: "",
							finished: true,
							aborted: false,
						});
						return null;
					},
				};
				liveHandle = handle;
				return handle;
			},
			reentry: () => liveHandle,
			kickIdle() {},
			set onTurnEnd(_fn: ((outcome: TurnOutcome) => void) | undefined) {},
			async close() {
				liveHandle = null;
			},
			snapshot: () => ({
				state: liveHandle ? "running" : "ready",
				stats: { spawns: 1, turns: 1, reused: 0, recycles: 0, recycleReasons: {} },
				lifecycle: [],
				engine: "acp",
			}),
		};

		const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 50 });
		const srv = await startMcpServer(
			{
				listTools: () => [],
				onToolCall: (callId, name, args, signal) =>
					roundTrips.onToolCall(callId, name, args, signal).then((r) => {
						if ("escalated" in r) throw new Error("unexpected escalation during compaction");
						return r;
					}),
			},
			{ addDirConfig: false },
		);
		assert.equal(srv.ok, true);
		mcpHandle = srv.handle!;

		const res = await compactAcpSession({
			driver,
			store,
			engine: "acp",
			sessionId: "sess-1",
			cwd: "/work",
			model: "gemini-4-neon",
			mode: "accept-edits",
			skipPermissions: true,
			roundTrips,
		});

		assert.equal(res.ok, true);
		assert.ok(observed.onToolCallErr instanceof Error, "onToolCall must reject during compaction");
		assert.match(observed.onToolCallErr.message, /compaction is in progress/i);
		assert.equal(observed.pollResult?.isError, true);
		assert.match(observed.pollResult?.text ?? "", /compaction is in progress/i);
		assert.equal(observed.mcpError?.isError, true);
		assert.match(observed.mcpError?.text ?? "", /compaction is in progress/i);
		assert.equal(roundTrips.suspendedReason, undefined, "suspension must release after compaction");

		// Also verify suspension releases when driver.run throws.
		const failingDriver: TurnDriver = {
			...driver,
			async run() {
				assert.equal(roundTrips.suspendedReason, "compaction is in progress");
				throw new Error("boom");
			},
		};
		const failed = await compactAcpSession({
			driver: failingDriver,
			store,
			engine: "acp",
			sessionId: "sess-1",
			cwd: "/work",
			model: "gemini-4-neon",
			mode: "accept-edits",
			skipPermissions: true,
			roundTrips,
		});
		assert.equal(failed.ok, false);
		assert.equal(roundTrips.suspendedReason, undefined, "suspension must release even when driver.run throws");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

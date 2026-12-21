import assert from "node:assert/strict";
import test from "node:test";
import { formatWarnToast } from "../src/warn-toast.js";

test("formatWarnToast formats both ACP bare and stream-json prefixed stall/timeout events", () => {
	assert.equal(formatWarnToast("stall", { sessionId: "s1" }), "Antigravity stalled with no output; the turn was stopped");
	assert.equal(formatWarnToast("stall:5m"), "Antigravity stalled with no output; the turn was stopped");
	assert.equal(formatWarnToast("timeout", { sessionId: "s1" }), "Antigravity turn timed out");
	assert.equal(formatWarnToast("timeout:10m"), "Antigravity turn timed out");
});

test("formatWarnToast suppresses redundant turn-end, abort, and connection-exited warnings", () => {
	assert.equal(formatWarnToast("turn-end", { status: "ERROR", error: "ACP stalled for 5m with no output" }), null);
	assert.equal(formatWarnToast("abort:signal"), null);
	assert.equal(formatWarnToast("connection-exited", { code: 1 }), null);
});

test("formatWarnToast preserves existing warning formatting for other events", () => {
	assert.equal(
		formatWarnToast("round-trip-fail", { name: "bash", reason: "timed out" }),
		"Bridge tool call failed: bash (timed out)",
	);
	assert.equal(formatWarnToast("exit:1"), "Antigravity process exited unexpectedly");
	assert.equal(formatWarnToast("exit:0"), "Antigravity warning: exit:0");
	assert.equal(formatWarnToast("turn-error", { reason: "quota" }), "Antigravity turn issue: quota");
	assert.equal(formatWarnToast("mode-apply-failed"), "Antigravity warning: mode-apply-failed");
});

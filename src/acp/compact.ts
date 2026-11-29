// In-place native ACP compaction (`/agy compact [focus]`).
//
// Antigravity ACP Server (>= 1.5.20) advertises `compact` in
// `available_commands_update` and executes server-side compaction in place when
// `/compact` (or `/compact <focus>`) is sent via `session/prompt` on a bound
// conversation. This bypasses pi's `keepRecentTokens` chat-only estimator, which
// ignores Antigravity's native tool calls and refuses `/compact` on tool-heavy
// sessions whose pi-side chat text stays under 20k chars/4 tokens.

import type { AgyMode, Engine } from "../config.js";
import type { TurnDriver } from "../driver-types.js";
import { sessionKey } from "../provider.js";
import type { SessionStore } from "../sessions.js";

export interface AcpCompactParams {
	driver: TurnDriver;
	store: SessionStore;
	engine: Engine;
	sessionId: string | undefined;
	cwd: string;
	model: string;
	effort?: string;
	mode: AgyMode;
	skipPermissions: boolean;
	timeoutMin?: number;
	inactivityMin?: number;
	focus?: string;
	knownContextTokens?: number;
	isBusy?: boolean;
	signal?: AbortSignal;
	onStart?: () => void;
}

export type AcpCompactFailureReason =
	| "unsupported-engine"
	| "busy"
	| "no-session"
	| "aborted"
	| "session-replaced"
	| "driver-error";

export type AcpCompactResult =
	| {
			ok: true;
			conversationId: string;
			beforeTokens?: number;
			afterTokens?: number;
			savedPct?: number;
			response: string;
	  }
	| {
			ok: false;
			reason: AcpCompactFailureReason;
			message: string;
	  };

/** Build the ACP prompt text for native server-side compaction. */
export function buildAcpCompactPrompt(focus?: string): string {
	const trimmed = focus?.trim();
	return trimmed ? `/compact ${trimmed}` : "/compact";
}

/** Compact human-readable token count (e.g. 93925 → "93.9K", 950 → "950"). */
export function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
	return String(tokens);
}

/** One-line summary suitable for both pi toast notifications and collapsed entry cards. */
export function formatAcpCompactSummary(result: Extract<AcpCompactResult, { ok: true }>): string {
	const { beforeTokens, afterTokens, savedPct } = result;
	if (beforeTokens !== undefined && afterTokens !== undefined) {
		const delta =
			savedPct !== undefined && savedPct > 0
				? ` (-${savedPct}%)`
				: "";
		return `${formatCompactTokens(beforeTokens)} → ${formatCompactTokens(afterTokens)} tokens${delta}`;
	}
	if (afterTokens !== undefined) {
		return `now ${formatCompactTokens(afterTokens)} tokens`;
	}
	return "done";
}

/** Compact the bound Antigravity ACP conversation in place.
 *  Empty response text is normal on bare `/compact` and counts as success.
 *  Occupancy is read from `usage_update` frames rather than PromptResponse.usage
 *  because the compaction turn's billing total includes both the pre-compact
 *  summarization call and any post-compact reply. */
export async function compactAcpSession(params: AcpCompactParams): Promise<AcpCompactResult> {
	if (params.engine !== "acp") {
		return {
			ok: false,
			reason: "unsupported-engine",
			message: `/agy compact requires the ACP engine (current engine: ${params.engine}).`,
		};
	}
	if (params.isBusy || params.driver.activeHandle !== null) {
		return {
			ok: false,
			reason: "busy",
			message: "Wait for the current turn to finish before running /agy compact.",
		};
	}
	const key = sessionKey(
		params.sessionId ? { sessionId: params.sessionId } : undefined,
		params.cwd,
		"acp",
	);
	const existing = params.store.get(key);
	if (!existing?.conversationId) {
		return {
			ok: false,
			reason: "no-session",
			message: "No active Antigravity conversation bound to this session — nothing to compact.",
		};
	}

	const occupancyReadings: number[] = [];
	params.onStart?.();
	let handle;
	try {
		handle = await params.driver.run({
			cwd: params.cwd,
			model: params.model,
			effort: params.effort,
			mode: params.mode,
			skipPermissions: params.skipPermissions,
			timeoutMin: params.timeoutMin,
			inactivityMin: params.inactivityMin,
			conversationId: existing.conversationId,
			prompt: buildAcpCompactPrompt(params.focus),
			signal: params.signal,
		});
	} catch (err) {
		return {
			ok: false,
			reason: "driver-error",
			message: `Antigravity compaction failed: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	// Drain streamed activities to capture `usage_update` occupancy frames
	// (emitted by AcpDriver as `{ type: "usage", usage: { total_tokens: used } }`
	// without input_tokens/output_tokens).
	for (;;) {
		const activity = await handle.next();
		if (activity === null) break;
		if (
			activity.type === "usage" &&
			typeof activity.usage.total_tokens === "number" &&
			activity.usage.total_tokens > 0 &&
			activity.usage.input_tokens === undefined &&
			activity.usage.output_tokens === undefined
		) {
			occupancyReadings.push(activity.usage.total_tokens);
		}
	}

	const outcome = await handle.outcome;
	if (outcome.aborted) {
		return {
			ok: false,
			reason: "aborted",
			message: "Antigravity compaction cancelled.",
		};
	}
	if (outcome.status !== "OK") {
		return {
			ok: false,
			reason: "driver-error",
			message: outcome.error || "Antigravity compaction failed.",
		};
	}
	if (outcome.conversationId && outcome.conversationId !== existing.conversationId) {
		return {
			ok: false,
			reason: "session-replaced",
			message:
				"Bound Antigravity conversation could not be reloaded; compaction did not run on the prior context.",
		};
	}

	const knownBefore =
		typeof params.knownContextTokens === "number" && params.knownContextTokens > 0
			? params.knownContextTokens
			: undefined;

	let beforeTokens: number | undefined;
	let afterTokens: number | undefined;
	if (occupancyReadings.length >= 2) {
		beforeTokens = occupancyReadings[0];
		afterTokens = occupancyReadings[occupancyReadings.length - 1];
	} else if (occupancyReadings.length === 1) {
		beforeTokens = knownBefore;
		afterTokens = occupancyReadings[0];
	} else {
		beforeTokens = knownBefore;
		afterTokens = outcome.usage?.total_tokens;
	}

	const savedPct =
		beforeTokens !== undefined && afterTokens !== undefined && beforeTokens > 0
			? Math.round(((beforeTokens - afterTokens) / beforeTokens) * 100)
			: undefined;

	return {
		ok: true,
		conversationId: existing.conversationId,
		beforeTokens,
		afterTokens,
		savedPct,
		response: (outcome.response ?? "").trim(),
	};
}

// In-place native ACP compaction (`/agy compact [focus]`).
//
// Antigravity ACP Server (>= 1.5.20) advertises `compact` in
// `available_commands_update` and executes server-side compaction in place when
// `/compact` (or `/compact <focus>`) is sent via `session/prompt` on a bound
// conversation. This bypasses pi's `keepRecentTokens` chat-only estimator, which
// ignores Antigravity's native tool calls and refuses `/compact` on tool-heavy
// sessions whose pi-side chat text stays under 20k chars/4 tokens.

import fs from "node:fs";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgyMode, Engine } from "../config.js";
import type { TurnDriver } from "../driver-types.js";
import { sessionKey, type ToolRoundTrips } from "../provider.js";
import type { SessionStore } from "../sessions.js";

/** Matches pi-coding-agent's DEFAULT_COMPACTION_SETTINGS.reserveTokens. */
export const DEFAULT_PI_COMPACTION_RESERVE_TOKENS = 16_384;

export interface PiCompactionSettings {
	enabled: boolean;
	reserveTokens: number;
}

/** EventBus payload for `"antigravity:compact"` (used by `/compact-resume` and
 *  other extensions to trigger native in-place ACP compaction without falling
 *  through to pi's chat-only `prepareCompaction()`). */
export interface AcpCompactEventRequest {
	sessionId?: string;
	cwd: string;
	focus?: string;
	modelId?: string;
	thinkingLevel?: string;
	knownContextTokens?: number;
	handled?: boolean;
	promise?: Promise<AcpCompactResult>;
}

interface RawCompactionBlock {
	enabled?: unknown;
	reserveTokens?: unknown;
	modelOverrides?: Record<string, { reserveTokens?: unknown } | undefined>;
}

function readSettingsCompaction(filePath: string): RawCompactionBlock | undefined {
	try {
		if (!fs.existsSync(filePath)) return undefined;
		const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { compaction?: unknown };
		if (parsed && typeof parsed.compaction === "object" && parsed.compaction !== null) {
			return parsed.compaction as RawCompactionBlock;
		}
	} catch {
		/* unreadable or invalid JSON: fall back to defaults */
	}
	return undefined;
}

function validTokenInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Resolve pi's effective compaction settings (`enabled` and `reserveTokens`)
 *  from global `<agentDir>/settings.json` merged with optional project
 *  `<cwd>/.pi/settings.json`, matching pi's `SettingsManager` precedence:
 *  modelOverrides[modelKey].reserveTokens → compaction.reserveTokens → 16384. */
export function readPiCompactionSettings(params: {
	modelKey?: string;
	cwd?: string;
	agentDir?: string;
} = {}): PiCompactionSettings {
	const globalDir = params.agentDir ?? getAgentDir();
	const globalBlock = readSettingsCompaction(path.join(globalDir, "settings.json"));
	const projectBlock = params.cwd
		? readSettingsCompaction(path.join(params.cwd, ".pi", "settings.json"))
		: undefined;

	const enabled =
		typeof projectBlock?.enabled === "boolean"
			? projectBlock.enabled
			: typeof globalBlock?.enabled === "boolean"
				? globalBlock.enabled
				: true;

	const ordinary = validTokenInt(projectBlock?.reserveTokens) ?? validTokenInt(globalBlock?.reserveTokens);
	const override = params.modelKey
		? validTokenInt(projectBlock?.modelOverrides?.[params.modelKey]?.reserveTokens) ??
			validTokenInt(globalBlock?.modelOverrides?.[params.modelKey]?.reserveTokens)
		: undefined;

	return {
		enabled,
		reserveTokens: override ?? ordinary ?? DEFAULT_PI_COMPACTION_RESERVE_TOKENS,
	};
}

export interface AssistantMessageLike {
	role?: string;
	provider?: string;
	stopReason?: string;
	timestamp?: number;
	errorMessage?: string;
	usage?: {
		totalTokens?: number;
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
}

const OVERFLOW_ERROR_RE =
	/context[_ ]?(length|window|limit)|too many tokens|token limit|maximum context|exceeds.*context/i;

export interface AutoCompactDecision {
	trigger: boolean;
	reason?: "threshold" | "overflow";
	contextTokens?: number;
}

/** Decide whether an Antigravity ACP turn should auto-compact, using the exact
 *  same threshold rule as pi (`contextTokens > contextWindow - reserveTokens`)
 *  plus watermark deduplication so the same assistant message never triggers
 *  compaction twice. */
export function evaluateAcpAutoCompact(params: {
	enabled: boolean;
	reserveTokens: number;
	contextWindow: number;
	assistantMessage: AssistantMessageLike | undefined;
	lastCompactedTimestamp?: number;
}): AutoCompactDecision {
	if (!params.enabled) return { trigger: false };
	const msg = params.assistantMessage;
	if (!msg || msg.role !== "assistant" || msg.provider !== "antigravity") {
		return { trigger: false };
	}
	if (msg.stopReason === "aborted") return { trigger: false };
	if (
		params.lastCompactedTimestamp !== undefined &&
		typeof msg.timestamp === "number" &&
		msg.timestamp <= params.lastCompactedTimestamp
	) {
		return { trigger: false };
	}
	if (msg.stopReason === "error" && OVERFLOW_ERROR_RE.test(msg.errorMessage ?? "")) {
		return { trigger: true, reason: "overflow" };
	}
	const u = msg.usage;
	const contextTokens = u
		? u.totalTokens && u.totalTokens > 0
			? u.totalTokens
			: (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)
		: 0;
	if (params.contextWindow > 0 && contextTokens > 0) {
		if (contextTokens > params.contextWindow) {
			return { trigger: true, reason: "overflow", contextTokens };
		}
		if (contextTokens > params.contextWindow - params.reserveTokens) {
			return { trigger: true, reason: "threshold", contextTokens };
		}
	}
	return { trigger: false, contextTokens };
}

/** Extract the newest assistant message from either a messages array (`agent_end`)
 *  or session branch entries (`session_before_compact`). */
export function findLatestAssistantMessage(
	items: ReadonlyArray<unknown> | undefined,
): AssistantMessageLike | undefined {
	if (!items) return undefined;
	for (let i = items.length - 1; i >= 0; i--) {
		const raw = items[i] as { type?: string; message?: AssistantMessageLike; role?: string } | undefined;
		if (!raw || typeof raw !== "object") continue;
		const msg = raw.type === "message" ? raw.message : raw;
		if (msg && msg.role === "assistant") return msg;
	}
	return undefined;
}

export interface AcpCompactParams {
	driver: TurnDriver;
	store: SessionStore;
	engine: Engine;
	leanAgent?: boolean;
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
	roundTrips?: Pick<ToolRoundTrips, "suspend">;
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

/** Suffix appended when an explicit focus string is supplied to `/compact`.
 *  Antigravity ACP executes server-side CHECKPOINT compaction and then runs a
 *  post-compact model turn whenever text follows `/compact` (bare `/compact`
 *  skips that extra turn). Telling the post-compact turn not to invoke tools
 *  prevents redundant file reads during compaction. */
export const ACP_COMPACT_FOCUS_GUARD =
	"[Compaction focus only: do not call tools or read files; acknowledge briefly.]";

/** Build the ACP prompt text for native server-side compaction.
 *  Omit `focus` for bare `/compact` (runs CHECKPOINT only with no extra model turn). */
export function buildAcpCompactPrompt(focus?: string): string {
	const trimmed = focus?.trim();
	return trimmed ? `/compact ${trimmed} ${ACP_COMPACT_FOCUS_GUARD}` : "/compact";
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
		Boolean(params.leanAgent),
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
	// Suspend pi-bridge tool execution for the entire compaction turn:
	// compactAcpSession runs outside streamSimple so pi's agent loop is not
	// draining ToolRoundTrips. Failing fast prevents 20s park + 110s poll stalls.
	const releaseBridge = params.roundTrips?.suspend("compaction is in progress");
	let outcome;
	try {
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

		outcome = await handle.outcome;
	} finally {
		releaseBridge?.();
	}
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

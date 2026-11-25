// agy stream-json NDJSON event types + parser.
//
// `agy --input-format stream-json --output-format stream-json` emits one JSON
// object per line on stdout: `init` (conversation binding), `step_update`
// (user_input / agent_response / checkpoint / tool steps), `result` (terminal).
// Shapes captured from live output. Unknown event kinds parse as
// {kind:"unknown"} so a future agy release degrades instead of crashing the
// reader loop.

export interface AgyUsage {
	input_tokens?: number;
	output_tokens?: number;
	thinking_tokens?: number;
	cache_read_tokens?: number;
	total_tokens?: number;
}

export type AgyStepState = "ACTIVE" | "DONE" | "ERROR" | string;
export type AgyStepType = "user_input" | "checkpoint" | "agent_response" | "tool" | (string & {});

export interface AgyToolInfo {
	name?: string;
	parameters?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface AgyStepUpdate {
	step_index?: number;
	state?: AgyStepState;
	step_type?: AgyStepType;
	conversation_id?: string;
	tool_name?: string;
	tool_info?: AgyToolInfo;
	response_text?: string;
	/** Live agy (1.1.13+): agent_response deltas arrive here, not in response_text. */
	text_delta?: string;
	thought_text?: string;
	thinking_tokens?: number;
	thinking_signature?: string;
	duration_seconds?: number;
	error_message?: string;
	usage?: AgyUsage;
	[key: string]: unknown;
}

export interface AgyResult {
	status?: string;
	response?: string;
	error?: string;
	usage?: AgyUsage;
	conversation_id?: string;
	[key: string]: unknown;
}

export type ParsedAgyEvent =
	| { kind: "init"; conversationId?: string; usage?: AgyUsage }
	| { kind: "step"; step: AgyStepUpdate }
	| { kind: "result"; result: AgyResult }
	| { kind: "unknown"; raw: unknown };

/** Parse one stdout line. Never throws; bad JSON / non-objects become "unknown". */
export function parseAgyLine(line: string): ParsedAgyEvent {
	const trimmed = line.trim();
	if (!trimmed) return { kind: "unknown", raw: null };
	let obj: unknown;
	try {
		obj = JSON.parse(trimmed);
	} catch {
		return { kind: "unknown", raw: trimmed.slice(0, 200) };
	}
	if (typeof obj !== "object" || obj === null) return { kind: "unknown", raw: obj };
	const rec = obj as Record<string, unknown>;
	if (rec.event === "init" && typeof rec.init === "object" && rec.init !== null) {
		const init = rec.init as Record<string, unknown>;
		return {
			kind: "init",
			conversationId:
				typeof init.conversation_id === "string" ? init.conversation_id : undefined,
			usage: isUsage(init.usage) ? init.usage : undefined,
		};
	}
	if (rec.event === "step_update" && typeof rec.step_update === "object" && rec.step_update !== null) {
		return { kind: "step", step: rec.step_update as AgyStepUpdate };
	}
	if (rec.event === "result" && typeof rec.result === "object" && rec.result !== null) {
		return { kind: "result", result: rec.result as AgyResult };
	}
	// Tolerate top-level shorthand: some agy builds put the payload at the root.
	if (rec.event === "init") {
		return {
			kind: "init",
			conversationId: typeof rec.conversation_id === "string" ? rec.conversation_id : undefined,
			usage: isUsage(rec.usage) ? (rec.usage as AgyUsage) : undefined,
		};
	}
	if (typeof rec.step_type === "string") return { kind: "step", step: rec as AgyStepUpdate };
	if (typeof rec.status === "string") return { kind: "result", result: rec as AgyResult };
	return { kind: "unknown", raw: obj };
}

function isUsage(u: unknown): u is AgyUsage {
	return typeof u === "object" && u !== null;
}

/** Normalize a multi-inference turn's billing usage into single-inference context
 *  occupancy so pi's gauge (`totalTokens`) and `isContextOverflow()`
 *  (`input + cacheRead > contextWindow`) never see summed multi-inference counts.
 *
 *  - `toolBatches`: number of tool-call inference batches in this turn (0 = single
 *    inference, divisor = 1). `cache_read_tokens` is divided by `toolBatches + 1`.
 *  - `contextUsed`: authoritative context occupancy from an ACP `usage_update`
 *    frame when available; wins over the derived total.
 *  - Invariant: `input_tokens + cache_read_tokens <= total_tokens` whenever
 *    `total_tokens` is non-negative (scaling `input_tokens` and `cache_read_tokens`
 *    proportionally if their sum still exceeds `contextUsed`). */
export function contextCorrectedUsage(
	usage: AgyUsage,
	opts: { toolBatches?: number; contextUsed?: number } = {},
): AgyUsage {
	const rawInput = usage.input_tokens ?? 0;
	const rawOutput = usage.output_tokens ?? 0;
	const rawCacheRead = usage.cache_read_tokens ?? 0;
	const divisor = Math.max(1, (opts.toolBatches ?? 0) + 1);

	let cacheRead = rawCacheRead > 0 ? Math.ceil(rawCacheRead / divisor) : rawCacheRead;
	let input = rawInput;
	const derivedTotal = input + rawOutput + cacheRead;
	const total = opts.contextUsed ?? derivedTotal;

	if (total >= 0 && input + cacheRead > total) {
		const sum = input + cacheRead;
		if (sum > 0) {
			cacheRead = Math.floor((cacheRead * total) / sum);
			input = total - cacheRead;
		}
	}

	return {
		...usage,
		...(usage.input_tokens !== undefined ? { input_tokens: input } : {}),
		...(usage.cache_read_tokens !== undefined ? { cache_read_tokens: cacheRead } : {}),
		total_tokens: total,
	};
}

/** Map agy usage onto pi-ai's Usage (cost stays zero: subscription quota). */
export function toPiUsage(
	u: AgyUsage | undefined,
	piUsage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		totalTokens: number;
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	},
): void {
	if (!u) return;
	piUsage.input = u.input_tokens ?? piUsage.input;
	piUsage.output = u.output_tokens ?? piUsage.output;
	piUsage.cacheRead = u.cache_read_tokens ?? piUsage.cacheRead;
	piUsage.totalTokens = u.total_tokens ?? piUsage.input + piUsage.output;
}

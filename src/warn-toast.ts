/** Format a warn-level bridge log event into a user-facing UI toast, or return
 *  null to suppress redundant/internal events from the UI while still writing
 *  them to the daily file log. */
export function formatWarnToast(event: string, data?: unknown): string | null {
	if (event.startsWith("abort:") || event === "connection-exited" || event === "turn-end") return null;
	const d = (data ?? {}) as Record<string, unknown>;
	if (event === "round-trip-fail") {
		return `Bridge tool call failed: ${String(d.name ?? "tool")} (${String(d.reason ?? "unknown")})`;
	}
	if (event === "stall" || event.startsWith("stall:")) {
		return "Antigravity stalled with no output; the turn was stopped";
	}
	if (event === "timeout" || event.startsWith("timeout:")) {
		return "Antigravity turn timed out";
	}
	if (event.startsWith("exit:") && event !== "exit:0") {
		return "Antigravity process exited unexpectedly";
	}
	if (event === "turn-error") {
		return `Antigravity turn issue: ${String(d.reason ?? "unknown")}`;
	}
	return `Antigravity warning: ${event}`;
}

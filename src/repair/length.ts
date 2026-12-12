/**
 * Length-stop recovery: when a reply hits the output-token limit before making a tool call
 * (usually a long stretch of thinking), pi would end the run there with nothing done. Instead,
 * send one short message back and continue, up to `repair.lengthRecovery` times per prompt.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EventBus } from "../events.ts";
import type { Settings } from "../settings.ts";

export const LENGTH_MESSAGE_TYPE = "featherweight-length";

/** A reply cut off by the output limit that holds no tool call. */
export function isCutOffWithoutAction(message: unknown): boolean {
	const m = message as { role?: string; stopReason?: string; content?: unknown };
	if (m?.role !== "assistant" || m.stopReason !== "length") return false;
	const parts = Array.isArray(m.content) ? (m.content as { type?: string }[]) : [];
	return !parts.some((p) => p?.type === "toolCall");
}

export function registerLengthRecovery(pi: ExtensionAPI, settings: Settings, bus?: EventBus): void {
	const max = settings.repair.enabled ? settings.repair.lengthRecovery : 0;
	if (!(max > 0)) return;
	let used = 0;
	pi.on("before_agent_start", () => {
		used = 0;
	});
	pi.on("turn_end", (event, ctx) => {
		if (event.outcome !== "completed" || !isCutOffWithoutAction(event.message) || ctx.signal?.aborted)
			return undefined;
		if (ctx.hasPendingMessages() || used >= max) return undefined;
		used++;
		bus?.emit("repair", { kind: "length_recovery", tool: "" });
		return {
			entries: [
				{
					type: "custom_message" as const,
					customType: LENGTH_MESSAGE_TYPE,
					content:
						"[Output limit] Your last reply was cut off at the output limit before you did anything. Don't restate your reasoning: think briefly and make your next tool call now, or give your answer if you are done.",
					display: true,
					details: { round: used },
				},
			],
			continue: true,
		};
	});
}

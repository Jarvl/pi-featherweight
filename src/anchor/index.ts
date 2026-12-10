/** Tail anchor module: the anchor itself (context hook) and the `plan` tool. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type UnreadTracker, unreadLine } from "../caps/unread.ts";
import { charsFor, type Settings, windowFor } from "../settings.ts";
import { buildAnchor, PLAN_TOOL_NAME, parsePlan } from "./anchor.ts";

export const PLAN_DESCRIPTION =
	"Write or update your plan for the task. Send every step each time, marking each one todo, doing or done. " +
	"The plan is shown back to you at the end of every message.";

export function registerAnchor(pi: ExtensionAPI, settings: Settings, unread?: UnreadTracker): void {
	const cfg = settings.anchor;
	if (!cfg.enabled) return;

	if (cfg.planTool) {
		pi.registerTool({
			name: PLAN_TOOL_NAME,
			label: PLAN_TOOL_NAME,
			description: PLAN_DESCRIPTION,
			promptSnippet: "Write or update the plan for the task",
			parameters: Type.Object({
				steps: Type.Array(
					Type.Object({
						text: Type.String(),
						status: Type.Union([Type.Literal("todo"), Type.Literal("doing"), Type.Literal("done")]),
					}),
				),
			}),
			async execute(_id, params) {
				const steps = parsePlan(params) ?? [];
				if (steps.length === 0) throw new Error("steps must list at least one step");
				const done = steps.filter((s) => s.status === "done").length;
				return {
					content: [{ type: "text", text: `Plan saved (${done}/${steps.length} done).` }],
					details: { steps },
				};
			},
		});
	}

	pi.on("context", (event, ctx) => {
		const maxChars = charsFor(windowFor(settings, ctx.model) * cfg.maxFraction);
		const text = buildAnchor(event.messages, {
			maxChars,
			planTool: cfg.planTool,
			unread: unread ? unreadLine(unread.list()) : undefined,
		});
		if (!text) return undefined;
		const anchor = {
			role: "user" as const,
			content: [{ type: "text" as const, text }],
			timestamp: Date.now(),
		};
		return { messages: [...event.messages, anchor] };
	});
}

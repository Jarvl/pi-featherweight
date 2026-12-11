/** Tail anchor module: the anchor itself (context hook) and the `plan` tool. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type UnreadTracker, unreadLine } from "../caps/unread.ts";
import { charsFor, type Settings, windowFor } from "../settings.ts";
import { buildAnchor, PLAN_TOOL_NAME, parsePlan } from "./anchor.ts";

export const PLAN_DESCRIPTION =
	"Write or update your plan for the task. Send every step each time, marking each one todo, doing or done. " +
	"The plan is shown back to you at the end of every message.";

/** Plan calls in a row, with no other tool between them, before the next one is refused. */
export const PLAN_STREAK_LIMIT = 3;

export function registerAnchor(pi: ExtensionAPI, settings: Settings, unread?: UnreadTracker): void {
	const cfg = settings.anchor;
	if (!cfg.enabled) return;

	if (cfg.planTool) {
		// Small models can get stuck re-sending the plan instead of working. Track the last plan
		// saved and how many plan calls came in a row.
		let saved = "";
		let streak = 0;
		pi.on("session_start", () => {
			saved = "";
			streak = 0;
		});
		pi.on("before_agent_start", () => {
			streak = 0;
		});
		pi.on("tool_execution_end", (event) => {
			if (event.toolName !== PLAN_TOOL_NAME) streak = 0;
		});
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
				streak++;
				if (streak > PLAN_STREAK_LIMIT)
					throw new Error(
						`Not saved: plan was called ${streak} times in a row without any other work. The current plan stands. Do the step marked doing with your other tools now, and update the plan only when a step's status changes.`,
					);
				const done = steps.filter((s) => s.status === "done").length;
				const key = JSON.stringify(steps);
				const doing = steps.find((s) => s.status === "doing") ?? steps.find((s) => s.status === "todo");
				const next = doing ? ` Next: ${doing.text}` : "";
				if (key === saved)
					return {
						content: [
							{
								type: "text",
								text: `Plan unchanged (${done}/${steps.length} done). Do not call plan again until a step's status changes.${next}`,
							},
						],
						details: { steps },
					};
				saved = key;
				return {
					content: [{ type: "text", text: `Plan saved (${done}/${steps.length} done).${next}` }],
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

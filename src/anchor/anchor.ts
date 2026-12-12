/**
 * The tail anchor: a short block that restates the task, the plan and any unread file ranges.
 * It is appended to the newest tool result once the context is past a fill level, and then kept
 * in place on later requests, so it becomes part of the cached prefix (see index.ts).
 */

import {
	ANCHOR_TAG,
	currentPlan,
	currentTask,
	type Message,
	PLAN_TOOL_NAME,
	planProgress,
	renderPlan,
	textOf,
} from "../transcript.ts";

/** The most recent tool result, if it failed (shell exit codes don't count). */
export function lastError(messages: readonly Message[]): { tool: string; text: string } | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role !== "toolResult") continue;
		// A shell command that exits non-zero (grep finding nothing) is a result, not a failure.
		if (m.toolName === "bash" || m.toolName === "powershell") return undefined;
		return m.isError ? { tool: m.toolName ?? "tool", text: textOf(m.content).trim() } : undefined;
	}
	return undefined;
}

/** Keeps the start and end of `text` within `max` characters. */
export function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	if (max < 40) return text.slice(0, Math.max(0, max));
	const marker = " […] ";
	const head = Math.ceil((max - marker.length) * 0.7);
	const tail = max - marker.length - head;
	return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

export interface AnchorOptions {
	/** Character budget for the whole anchor. */
	maxChars: number;
	/** Whether the plan tool exists, so the anchor can point to it. */
	planTool: boolean;
	/** A line about files left partly unread by capped reads. */
	unread?: string;
	/** Most characters of the task to repeat. 0 or absent: the whole budget. */
	taskChars?: number;
	/** Add the last failed tool result. Off when the anchor sits right after that result. */
	lastError?: boolean;
}

/** Builds the anchor text, or undefined when there is nothing to anchor (no user request yet). */
export function buildAnchor(messages: readonly Message[], opts: AnchorOptions): string | undefined {
	const task = currentTask(messages);
	if (!task) return undefined;
	const budget = Math.max(200, opts.maxChars) - `<${ANCHOR_TAG}>\n\n</${ANCHOR_TAG}>`.length;

	const error = opts.lastError === false ? undefined : lastError(messages);
	const errorText = error
		? `Last tool call failed (${error.tool}): ${clip(error.text.replace(/\s+/g, " "), 300)}`
		: "";

	const plan = currentPlan(messages);
	let planText = "";
	if (plan && plan.length > 0) {
		planText = `Plan (${planProgress(plan)}):\n${renderPlan(plan)}`;
	} else if (opts.planTool) {
		planText = `Plan: none yet. For work with several steps, call ${PLAN_TOOL_NAME} first.`;
	}

	// The task gets what is left after the plan and error, but at least half the budget.
	const unreadText = opts.unread ? clip(opts.unread, 400) : "";
	const fixed = planText.length + errorText.length + unreadText.length + 24;
	const roomy = Math.max(Math.floor(budget / 2), budget - fixed);
	const taskBudget = opts.taskChars && opts.taskChars > 0 ? Math.min(roomy, opts.taskChars) : roomy;
	const parts = [`Task: ${clip(task, taskBudget)}`];
	if (planText)
		parts.push(
			clip(planText, Math.max(0, budget - parts[0].length - errorText.length - unreadText.length - 8)),
		);
	if (unreadText) parts.push(unreadText);
	if (errorText) parts.push(errorText);
	return `<${ANCHOR_TAG}>\n${parts.join("\n\n")}\n</${ANCHOR_TAG}>`;
}

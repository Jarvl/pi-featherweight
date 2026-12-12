/**
 * The tail anchor: a short block that restates the task, the plan and any unread file ranges.
 * It is appended to the newest tool result once the context is past a fill level, and then kept
 * in place on later requests, so it becomes part of the cached prefix (see index.ts).
 */

import { isHandoff, notePlan, noteTask } from "../handoff/note.ts";

export const ANCHOR_TAG = "task_anchor";
export const PLAN_TOOL_NAME = "plan";

export type StepStatus = "todo" | "doing" | "done";
export interface PlanStep {
	text: string;
	status: StepStatus;
}

interface MessageLike {
	role: string;
	content?: unknown;
	summary?: unknown;
	toolName?: string;
	isError?: boolean;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as { type?: string; text?: unknown }[])
		.filter((p) => p?.type === "text" && typeof p.text === "string")
		.map((p) => p.text as string)
		.join("\n");
}

/** The text of a handoff compaction summary, if `message` is one. */
function handoffSummary(message: MessageLike): string | undefined {
	return message.role === "compactionSummary" &&
		typeof message.summary === "string" &&
		isHandoff(message.summary)
		? message.summary
		: undefined;
}

export function isAnchor(message: MessageLike): boolean {
	return message.role === "user" && textOf(message.content).startsWith(`<${ANCHOR_TAG}>`);
}

/** Whether a content part is an anchor appended to a tool result. */
export function isAnchorPart(part: unknown): boolean {
	const p = part as { type?: string; text?: unknown } | undefined;
	return p?.type === "text" && typeof p.text === "string" && p.text.startsWith(`<${ANCHOR_TAG}>`);
}

/** Validates plan tool arguments into steps, or undefined if they are not a plan. */
export function parsePlan(args: unknown): PlanStep[] | undefined {
	const steps = (args as { steps?: unknown } | undefined)?.steps;
	if (!Array.isArray(steps)) return undefined;
	const out: PlanStep[] = [];
	for (const s of steps) {
		const text = typeof s === "string" ? s : (s as { text?: unknown })?.text;
		const status = (s as { status?: unknown })?.status;
		if (typeof text !== "string" || !text.trim()) continue;
		out.push({ text: text.trim(), status: status === "done" || status === "doing" ? status : "todo" });
	}
	return out;
}

/** The plan from the latest successful `plan` call in the messages, if any. */
export function latestPlan(messages: readonly MessageLike[]): PlanStep[] | undefined {
	const failed = new Set<string>();
	for (const m of messages) {
		const r = m as MessageLike & { toolCallId?: string };
		if (m.role === "toolResult" && m.toolName === PLAN_TOOL_NAME && m.isError && r.toolCallId)
			failed.add(r.toolCallId);
	}
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		// Older plan calls were compacted away; the handoff note carries the plan.
		const note = m ? handoffSummary(m) : undefined;
		if (note !== undefined) return notePlan(note);
		if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
		const calls = (m.content as { type?: string; name?: string; id?: string; arguments?: unknown }[]).filter(
			(p) => p?.type === "toolCall" && p.name === PLAN_TOOL_NAME && !failed.has(p.id ?? ""),
		);
		const last = calls.at(-1);
		if (last) return parsePlan(last.arguments);
	}
	return undefined;
}

/** The latest user request, skipping anchors. */
export function latestTask(messages: readonly MessageLike[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role === "user" && !isAnchor(m)) {
			const text = textOf(m.content).trim();
			if (text) return text;
		}
		const note = m ? handoffSummary(m) : undefined;
		if (note !== undefined) return noteTask(note);
	}
	return undefined;
}

/** The most recent tool result, if it failed (shell exit codes don't count). */
export function lastError(messages: readonly MessageLike[]): { tool: string; text: string } | undefined {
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

const MARK: Record<StepStatus, string> = { done: "[x]", doing: "[>]", todo: "[ ]" };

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
export function buildAnchor(messages: readonly MessageLike[], opts: AnchorOptions): string | undefined {
	const task = latestTask(messages);
	if (!task) return undefined;
	const budget = Math.max(200, opts.maxChars) - `<${ANCHOR_TAG}>\n\n</${ANCHOR_TAG}>`.length;

	const error = opts.lastError === false ? undefined : lastError(messages);
	const errorText = error
		? `Last tool call failed (${error.tool}): ${clip(error.text.replace(/\s+/g, " "), 300)}`
		: "";

	const plan = latestPlan(messages);
	let planText = "";
	if (plan && plan.length > 0) {
		const done = plan.filter((s) => s.status === "done").length;
		planText = `Plan (${done}/${plan.length} done):\n${plan.map((s) => `${MARK[s.status]} ${s.text}`).join("\n")}`;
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

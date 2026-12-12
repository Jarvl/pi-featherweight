/**
 * Reading a Transcript: the one place that answers what the current Task and Plan are, how many
 * Turns there are, and whether a piece of text is something featherweight wrote (an Anchor, a
 * Handoff note, a Placeholder).
 *
 * It also owns the formats those answers are read back from: the `plan` tool's name and step
 * shape, the Plan's text form, and the Task and Plan sections of a Handoff note. The features
 * that write an Anchor or a Handoff note compose the rest themselves.
 */

/** A message of a Transcript, with only the fields featherweight reads. */
export interface Message {
	role: string;
	content?: unknown;
	/** The text of a `compactionSummary` message. */
	summary?: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
}

/** A tool call part of an assistant message. */
export interface ToolCall {
	type?: string;
	id?: string;
	name?: string;
	arguments?: unknown;
}

/** The text of a message's content: a string as is, or its text parts joined by newlines. */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as { type?: string; text?: unknown }[])
		.filter((p) => p?.type === "text" && typeof p.text === "string")
		.map((p) => p.text as string)
		.join("\n");
}

/** The tool calls an assistant message makes. */
export function toolCalls(message: Message | undefined): ToolCall[] {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
	return (message.content as ToolCall[]).filter((p) => p?.type === "toolCall");
}

/** The number of Turns: one per assistant message. */
export function turnCount(messages: readonly Message[]): number {
	return messages.filter((m) => m.role === "assistant").length;
}

// --- What featherweight wrote ---

export const ANCHOR_TAG = "task_anchor";
export const HANDOFF_TAG = "handoff";
/** How a Placeholder starts, for a tool result that succeeded and for one that failed. */
export const PLACEHOLDER_START = {
	output: "[Output hidden to save context",
	error: "[Error output hidden to save context",
} as const;

const startsAnchor = (text: string) => text.startsWith(`<${ANCHOR_TAG}>`);

/** Whether a message is an Anchor sent as a user message. */
export function isAnchor(message: Message): boolean {
	return message.role === "user" && startsAnchor(textOf(message.content));
}

/** Whether a content part is an Anchor appended to a tool result. */
export function isAnchorPart(part: unknown): boolean {
	const p = part as { type?: string; text?: unknown } | undefined;
	return p?.type === "text" && typeof p.text === "string" && startsAnchor(p.text);
}

/** Whether a compaction summary's text is a Handoff note. */
export function isHandoffNote(summary: string): boolean {
	return summary.startsWith(`<${HANDOFF_TAG}>`);
}

/** The text of a compaction summary message (a Handoff note or pi's own), if `message` is one. */
export function summaryOf(message: Message): string | undefined {
	return message.role === "compactionSummary" && typeof message.summary === "string"
		? message.summary
		: undefined;
}

/** The Handoff note a message carries, if it is one. */
export function handoffNoteOf(message: Message): string | undefined {
	const summary = summaryOf(message);
	return summary !== undefined && isHandoffNote(summary) ? summary : undefined;
}

/** Whether a tool result's text is a Placeholder. */
export function isPlaceholder(text: string): boolean {
	return Object.values(PLACEHOLDER_START).some((p) => text.startsWith(p));
}

// --- The Plan ---

export const PLAN_TOOL_NAME = "plan";

export type StepStatus = "todo" | "doing" | "done";
export interface PlanStep {
	text: string;
	status: StepStatus;
}

/** Validates `plan` tool arguments into steps, or undefined if they are not a Plan. */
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

const MARK: Record<StepStatus, string> = { done: "[x]", doing: "[>]", todo: "[ ]" };
const STATUS_OF = new Map(Object.entries(MARK).map(([status, mark]) => [mark, status as StepStatus]));

/** The Plan as text: one line per step, marked `[x]` done, `[>]` doing or `[ ]` todo. */
export function renderPlan(plan: readonly PlanStep[]): string {
	return plan.map((s) => `${MARK[s.status]} ${s.text}`).join("\n");
}

/** The steps in text written by `renderPlan`. Lines that are not marked steps are skipped. */
export function parsePlanText(text: string): PlanStep[] {
	const steps: PlanStep[] = [];
	for (const line of text.split("\n")) {
		const m = /^(\[.\]) (.+)$/.exec(line.trim());
		const status = m?.[1] ? STATUS_OF.get(m[1]) : undefined;
		if (status && m?.[2]) steps.push({ text: m[2], status });
	}
	return steps;
}

/** How far along a Plan is, as in `1/3 done`. */
export function planProgress(plan: readonly PlanStep[]): string {
	return `${plan.filter((s) => s.status === "done").length}/${plan.length} done`;
}

// --- The Task and Plan sections of a Handoff note ---

const TASK_SECTION = "task";
const PLAN_SECTION = "plan";

const section = (tag: string, body: string) => `<${tag}>\n${body}\n</${tag}>`;
const sectionOf = (note: string, tag: string) =>
	new RegExp(`<${tag}>\\n?([\\s\\S]*?)\\n?</${tag}>`).exec(note)?.[1];

/** The section of a Handoff note that records the Task. */
export function noteTaskSection(task: string): string {
	return section(TASK_SECTION, task);
}

/** The section of a Handoff note that records the Plan. */
export function notePlanSection(plan: readonly PlanStep[]): string {
	return section(PLAN_SECTION, renderPlan(plan));
}

/** The Task recorded in a Handoff note. */
export function noteTask(note: string): string | undefined {
	return sectionOf(note, TASK_SECTION)?.trim() || undefined;
}

/** The Plan recorded in a Handoff note. */
export function notePlan(note: string): PlanStep[] | undefined {
	const steps = parsePlanText(sectionOf(note, PLAN_SECTION) ?? "");
	return steps.length ? steps : undefined;
}

// --- The current Task and Plan ---

/**
 * Looks from the newest message back for the first answer `fromMessage` gives. A Handoff note stands in
 * for everything before it, so the search ends there with what the note recorded. When no message
 * answers, `previousNote` does: the Handoff note of the last Handoff, for callers that hold it
 * apart from the messages.
 */
function latest<T>(
	messages: readonly Message[],
	previousNote: string | undefined,
	fromMessage: (message: Message) => T | undefined,
	fromNote: (note: string) => T | undefined,
): T | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (!m) continue;
		const found = fromMessage(m);
		if (found !== undefined) return found;
		const note = handoffNoteOf(m);
		if (note !== undefined) return fromNote(note);
	}
	return previousNote !== undefined && isHandoffNote(previousNote) ? fromNote(previousNote) : undefined;
}

/**
 * The current Task: the latest user message as written, or what the Handoff note recorded when a
 * Handoff replaced that message.
 */
export function currentTask(messages: readonly Message[], previousNote?: string): string | undefined {
	return latest(
		messages,
		previousNote,
		(m) => (m.role === "user" && !isAnchor(m) ? textOf(m.content).trim() || undefined : undefined),
		noteTask,
	);
}

/**
 * The current Plan: the steps of the latest `plan` call that did not fail, or what the Handoff
 * note recorded when a Handoff replaced that call.
 */
export function currentPlan(messages: readonly Message[], previousNote?: string): PlanStep[] | undefined {
	const failed = new Set(
		messages.filter((m) => m.role === "toolResult" && m.isError && m.toolCallId).map((m) => m.toolCallId),
	);
	return latest(
		messages,
		previousNote,
		(m) => {
			const call = toolCalls(m)
				.filter((c) => c.name === PLAN_TOOL_NAME && !failed.has(c.id))
				.at(-1);
			return call ? parsePlan(call.arguments) : undefined;
		},
		notePlan,
	);
}

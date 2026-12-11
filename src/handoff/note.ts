/**
 * The handoff note that replaces old turns at compaction. The harness writes the parts it knows
 * for certain (the task as the user wrote it, the plan, files touched, tools in use); the model
 * writes status, facts, changes and dead ends.
 */

import { PLAN_TOOL_NAME, type PlanStep, parsePlan } from "../anchor/anchor.ts";

export const HANDOFF_TAG = "handoff";

interface MessageLike {
	role: string;
	content?: unknown;
	summary?: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
}

interface ToolCallLike {
	type?: string;
	id?: string;
	name?: string;
	arguments?: unknown;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as { type?: string; text?: unknown }[])
		.filter((p) => p?.type === "text" && typeof p.text === "string")
		.map((p) => p.text as string)
		.join("\n");
}

function toolCalls(m: MessageLike): ToolCallLike[] {
	if (m.role !== "assistant" || !Array.isArray(m.content)) return [];
	return (m.content as ToolCallLike[]).filter((p) => p?.type === "toolCall");
}

/** Text of a compaction summary message, if this is one. */
export function summaryText(m: MessageLike): string | undefined {
	return m.role === "compactionSummary" && typeof m.summary === "string" ? m.summary : undefined;
}

const section = (note: string, tag: string) => {
	const m = new RegExp(`<${tag}>\\n?([\\s\\S]*?)\\n?</${tag}>`).exec(note);
	return m?.[1];
};

/** The task recorded in a handoff note. */
export function noteTask(note: string): string | undefined {
	return section(note, "task")?.trim() || undefined;
}

/** The plan recorded in a handoff note. */
export function notePlan(note: string): PlanStep[] | undefined {
	const body = section(note, "plan");
	if (!body) return undefined;
	const steps: PlanStep[] = [];
	for (const line of body.split("\n")) {
		const m = /^\[(x| |>)\] (.+)$/.exec(line.trim());
		if (m?.[2]) steps.push({ text: m[2], status: m[1] === "x" ? "done" : m[1] === ">" ? "doing" : "todo" });
	}
	return steps.length ? steps : undefined;
}

/** The latest user request in the messages, as written. */
export function latestRequest(messages: readonly MessageLike[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role !== "user") continue;
		const text = textOf(m.content).trim();
		if (text && !text.startsWith("<task_anchor>")) return text;
	}
	return undefined;
}

/** The plan from the latest successful plan call. */
export function latestPlanIn(messages: readonly MessageLike[]): PlanStep[] | undefined {
	const failed = new Set(
		messages.filter((m) => m.role === "toolResult" && m.isError && m.toolCallId).map((m) => m.toolCallId),
	);
	for (let i = messages.length - 1; i >= 0; i--) {
		const calls = toolCalls(messages[i] as MessageLike).filter(
			(c) => c.name === PLAN_TOOL_NAME && !failed.has(c.id ?? ""),
		);
		const last = calls.at(-1);
		if (last) return parsePlan(last.arguments);
	}
	return undefined;
}

const PATH_TOOLS_READ = new Set(["read"]);
const PATH_TOOLS_CHANGE = new Set(["edit", "write"]);

/** Files read and changed through pi's file tools, most recent first. */
export function filesTouched(messages: readonly MessageLike[]): { read: string[]; changed: string[] } {
	const ok = new Set(
		messages.filter((m) => m.role === "toolResult" && !m.isError && m.toolCallId).map((m) => m.toolCallId),
	);
	const read: string[] = [];
	const changed: string[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		for (const c of toolCalls(messages[i] as MessageLike).reverse()) {
			if (!ok.has(c.id ?? "")) continue;
			const path = (c.arguments as { path?: unknown } | undefined)?.path;
			if (typeof path !== "string") continue;
			const list = PATH_TOOLS_CHANGE.has(c.name ?? "")
				? changed
				: PATH_TOOLS_READ.has(c.name ?? "")
					? read
					: undefined;
			if (list && !list.includes(path)) list.push(path);
		}
	}
	return { read: read.filter((p) => !changed.includes(p)), changed };
}

export interface ToolInfo {
	name: string;
	parameters?: unknown;
}

/** `name(a, b?)` from a JSON schema's properties. */
export function signature(tool: ToolInfo): string {
	const schema = tool.parameters as { properties?: Record<string, unknown>; required?: string[] } | undefined;
	const required = new Set(schema?.required ?? []);
	const args = Object.keys(schema?.properties ?? {}).map((k) => (required.has(k) ? k : `${k}?`));
	return `${tool.name}(${args.join(", ")})`;
}

/**
 * Tools outside the allowlist with at least one successful call, most recent first, as
 * signatures. Built by the harness so the model can keep using them after the handoff.
 */
export function toolsInUse(
	messages: readonly MessageLike[],
	allowed: ReadonlySet<string>,
	tools: readonly ToolInfo[],
	max = 8,
): string[] {
	const ok = new Set(
		messages.filter((m) => m.role === "toolResult" && !m.isError && m.toolCallId).map((m) => m.toolCallId),
	);
	const byName = new Map(tools.map((t) => [t.name, t]));
	const names: string[] = [];
	for (let i = messages.length - 1; i >= 0 && names.length < max; i--) {
		for (const c of toolCalls(messages[i] as MessageLike).reverse()) {
			const name = c.name ?? "";
			if (!name || allowed.has(name) || names.includes(name) || !ok.has(c.id ?? "")) continue;
			names.push(name);
			if (names.length >= max) break;
		}
	}
	return names.map((n) => signature(byName.get(n) ?? { name: n }));
}

export const NOTE_SYSTEM_PROMPT = `You write handoff notes. You are not the assistant in the conversation and you do not continue its work. The conversation below is between a user and an AI coding assistant. It is being removed from the assistant's context to free space, and your note is all the assistant will keep. The task, plan, files and tools are added to the note separately, so do not repeat them.

Write exactly these four sections, terse, with file paths and line numbers where they matter:

Status and next step:
(where the user's task stands, and the assistant's next action on that task)

Facts established:
- (findings the task depends on: values, causes, locations)

Changes made:
- (files the assistant edited or created, or commands that changed something, and why. Reading or searching a file is not a change.)

Dead ends:
- (what was tried and failed, so it is not repeated)

Write "none" for an empty section. Only state what the conversation shows; never guess what a file or output contains. Writing this note is not part of the task: never mention the note in it. Do not call tools. Do not continue the conversation.`;

/** Tools that only look at things. A turn that used only these changed nothing. */
export const LOOK_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "plan", "tool_search"]);

/** Whether any successful call might have changed something (an edit, write, bash or other tool). */
export function mayHaveChanged(messages: readonly MessageLike[]): boolean {
	const ok = new Set(
		messages.filter((m) => m.role === "toolResult" && !m.isError && m.toolCallId).map((m) => m.toolCallId),
	);
	return messages.some((m) =>
		toolCalls(m).some((c) => ok.has(c.id ?? "") && !LOOK_ONLY_TOOLS.has(c.name ?? "")),
	);
}

/**
 * The calls of the last assistant message whose results come after it, unread by the model.
 * Returns short labels such as `read src/a.ts`.
 */
export function pendingCalls(messages: readonly MessageLike[]): string[] {
	const last = messages.length - 1;
	if (messages[last]?.role !== "toolResult") return [];
	let i = last;
	while (i >= 0 && messages[i]?.role === "toolResult") i--;
	const assistant = messages[i];
	if (!assistant) return [];
	const done = new Set(messages.slice(i + 1).map((m) => m.toolCallId));
	return toolCalls(assistant)
		.filter((c) => done.has(c.id))
		.map((c) => {
			const a = (c.arguments ?? {}) as Record<string, unknown>;
			const arg = [a.path, a.pattern, a.command, a.query].find((v) => typeof v === "string") as
				| string
				| undefined;
			return arg ? `${c.name} ${arg.length > 60 ? `${arg.slice(0, 57)}...` : arg}` : (c.name ?? "tool");
		});
}

/** Messages without the trailing tool results the model has not read yet. */
export function withoutPending(messages: readonly MessageLike[]): MessageLike[] {
	let end = messages.length;
	while (end > 0 && messages[end - 1]?.role === "toolResult") end--;
	return messages.slice(0, end);
}

const SECTION_HEADS = ["Status and next step:", "Facts established:", "Changes made:", "Dead ends:"];

/**
 * Cleans the model's sections: drops lines about writing the note (small models describe their
 * own job as the next step), and sets "Changes made" to none when nothing could have changed.
 */
export function cleanBody(body: string, opts: { noChanges: boolean }): string {
	const aboutNote = /\b(handoff note|this note|the note sections?|write the (note|sections))\b/i;
	const lines = body.split("\n").filter((l) => !aboutNote.test(l) || SECTION_HEADS.includes(l.trim()));
	let out = lines.join("\n");
	if (opts.noChanges) {
		const at = out.indexOf("Changes made:");
		if (at >= 0) {
			const rest = out.slice(at + "Changes made:".length);
			const next = SECTION_HEADS.map((h) => rest.indexOf(`\n${h}`)).filter((n) => n >= 0);
			const end = next.length ? Math.min(...next) : rest.length;
			const after = rest.slice(end).trim();
			out = `${out.slice(0, at)}Changes made:\nnone${after ? `\n\n${after}` : ""}`;
		}
	}
	return out.trim();
}

const MARK = { done: "[x]", doing: "[>]", todo: "[ ]" } as const;

export interface NoteParts {
	task?: string;
	plan?: PlanStep[];
	/** The model-written sections. */
	body: string;
	files: { read: string[]; changed: string[] };
	tools: string[];
	/** Calls whose results follow the note and the model has not read yet. */
	pending?: string[];
}

const list = (xs: string[], max: number) =>
	xs.length > max ? `${xs.slice(0, max).join(", ")}, and ${xs.length - max} more` : xs.join(", ");

/** Assembles the note. Harness parts go first; the model's sections follow. */
export function buildNote(p: NoteParts): string {
	const parts = [
		"Context was compacted to save space. This note replaces the earlier conversation; the full history is still in the session file.",
	];
	if (p.task) parts.push(`Task (the user's latest request, as written):\n<task>\n${p.task}\n</task>`);
	if (p.plan?.length) {
		const done = p.plan.filter((s) => s.status === "done").length;
		parts.push(
			`Plan (${done}/${p.plan.length} done):\n<plan>\n${p.plan.map((s) => `${MARK[s.status]} ${s.text}`).join("\n")}\n</plan>`,
		);
	}
	parts.push(p.body.trim());
	const files: string[] = [];
	if (p.files.changed.length) files.push(`Files changed: ${list(p.files.changed, 20)}`);
	if (p.files.read.length) files.push(`Files read: ${list(p.files.read, 20)}`);
	if (files.length) parts.push(files.join("\n"));
	if (p.tools.length) parts.push(`Tools in use (call them directly):\n${p.tools.join("\n")}`);
	if (p.pending?.length)
		parts.push(
			`Your last tool calls (${list(p.pending, 8)}) returned the results that follow this note. You have not read them yet: read them before deciding what to do next.`,
		);
	return `<${HANDOFF_TAG}>\n${parts.join("\n\n")}\n</${HANDOFF_TAG}>`;
}

export function isHandoff(summary: string): boolean {
	return summary.startsWith(`<${HANDOFF_TAG}>`);
}

/** Keeps the start (where the task usually is) and most of the end of a long transcript. */
export function clipTranscript(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const marker = "\n\n[... middle of the conversation left out ...]\n\n";
	const head = Math.floor((maxChars - marker.length) * 0.2);
	const tail = maxChars - marker.length - head;
	return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

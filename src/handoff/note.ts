/**
 * The handoff note that replaces old turns at compaction. The harness writes the parts it knows
 * for certain (the task as the user wrote it, the plan, files touched, tools in use); the model
 * writes status, facts, changes and dead ends.
 */

import { clip } from "../anchor/anchor.ts";
import { isAllowed } from "../tools/catalog.ts";
import {
	HANDOFF_TAG,
	type Message,
	noteEarlierSection,
	notePlanSection,
	noteTaskSection,
	PLAN_TOOL_NAME,
	type PlanStep,
	planProgress,
	toolCalls,
} from "../transcript.ts";

const PATH_TOOLS_READ = new Set(["read"]);
const PATH_TOOLS_CHANGE = new Set(["edit", "write"]);

/** Files read and changed through pi's file tools, most recent first. */
export function filesTouched(messages: readonly Message[]): { read: string[]; changed: string[] } {
	const ok = new Set(
		messages.filter((m) => m.role === "toolResult" && !m.isError && m.toolCallId).map((m) => m.toolCallId),
	);
	const read: string[] = [];
	const changed: string[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		for (const c of toolCalls(messages[i] as Message).reverse()) {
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
 * Loaded tools outside the allowlist (matched by pattern) with at least one successful call,
 * most recent first, as signatures. Unloaded tools are left out: the model cannot call them.
 * Built by the harness so the model can keep using them after the handoff.
 */
export function toolsInUse(
	messages: readonly Message[],
	allow: readonly string[],
	tools: readonly ToolInfo[],
	active: ReadonlySet<string>,
	max = 8,
): string[] {
	const ok = new Set(
		messages.filter((m) => m.role === "toolResult" && !m.isError && m.toolCallId).map((m) => m.toolCallId),
	);
	const byName = new Map(tools.map((t) => [t.name, t]));
	const names: string[] = [];
	for (let i = messages.length - 1; i >= 0 && names.length < max; i--) {
		for (const c of toolCalls(messages[i] as Message).reverse()) {
			const name = c.name ?? "";
			if (!name || !active.has(name) || isAllowed(name, allow) || names.includes(name) || !ok.has(c.id ?? ""))
				continue;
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
export const LOOK_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", PLAN_TOOL_NAME, "tool_search"]);

/** Whether any successful call might have changed something (an edit, write, bash or other tool). */
export function mayHaveChanged(messages: readonly Message[]): boolean {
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
export function pendingCalls(messages: readonly Message[]): string[] {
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
export function withoutPending(messages: readonly Message[]): Message[] {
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

export interface NoteParts {
	task?: string;
	/** Requests before the Task, oldest first. Shown clipped, newest kept, within `taskChars`. */
	earlier?: string[];
	/** Most characters the whole Task section may take. No limit when unset. */
	taskChars?: number;
	plan?: PlanStep[];
	/** The model-written sections. */
	body: string;
	files: { read: string[]; changed: string[] };
	tools: string[];
	/** Calls whose results follow the note and the model has not read yet. */
	pending?: string[];
	/** Most characters the Plan may take before done steps are left out and step text is shortened. No limit when unset. */
	planChars?: number;
	/** Most characters each file list may take; later files are clipped past it. No limit when unset. */
	fileChars?: number;
}

/** The first `max` items, and no more than `chars` characters of them, with a count of the rest. */
const list = (xs: string[], max: number, chars = Number.POSITIVE_INFINITY) => {
	let n = 0;
	let used = 0;
	while (n < xs.length && n < max && (n === 0 || used + (xs[n] as string).length + 2 <= chars)) {
		used += (xs[n] as string).length + 2;
		n++;
	}
	return n < xs.length ? `${xs.slice(0, n).join(", ")}, and ${xs.length - n} more` : xs.join(", ");
};

/** What a Plan line costs beyond its text: the status mark, the space after it and the line break, with a little slack. */
const STEP_MARKUP_CHARS = 6;
/** Step text is never shortened below this many characters. */
const MIN_STEP_CHARS = 40;

/**
 * The Plan section. A Plan longer than `chars` is cut by collapsing the done steps first (left out,
 * with a count), then by shortening the text of the steps that are left. A step that is not done is
 * never dropped: the Plan of record is read back from this section, so a dropped step would be lost.
 * If the steps not done exceed `chars` even at the shortest, they are all kept anyway.
 */
function planSection(plan: PlanStep[], chars: number | undefined): string {
	const cost = (steps: readonly PlanStep[]) =>
		steps.reduce((sum, s) => sum + s.text.length + STEP_MARKUP_CHARS, 0);
	const heading = `Plan (${planProgress(plan)}):`;
	if (chars === undefined || cost(plan) <= chars) return `${heading}\n${notePlanSection(plan)}`;

	const open = plan.filter((s) => s.status !== "done");
	const collapsed = plan.length - open.length;
	const fits = cost(open) <= chars;
	const each = Math.max(MIN_STEP_CHARS, Math.floor(chars / Math.max(1, open.length)) - STEP_MARKUP_CHARS);
	const shown = fits ? open : open.map((s) => ({ ...s, text: clip(s.text, each) }));
	const said = [
		collapsed ? `${collapsed} done step${collapsed === 1 ? "" : "s"} left out` : "",
		fits ? "" : "long steps shortened",
	].filter(Boolean);
	const note = `(Plan clipped: ${said.join(", ")}; every step not done is kept.)`;
	return shown.length ? `${heading}\n${notePlanSection(shown)}\n${note}` : `${heading}\n${note}`;
}

const TASK_HEAD = "Task (the user's latest request, as written):";
const TASK_HEAD_WITH_EARLIER = "Task (earlier requests first, then the latest request as written):";
/** The longest an earlier request is shown. */
const EARLIER_ITEM_CHARS = 200;

/**
 * The Task section: the latest request as written, under a short clipped list of earlier ones when
 * there are any. The list gets what `taskChars` leaves after the latest request; the newest earlier
 * requests are kept and the count of older ones is given.
 */
function taskSection(task: string, earlier: readonly string[], taskChars: number | undefined): string {
	const latest = noteTaskSection(task);
	if (!earlier.length) return `${TASK_HEAD}\n${latest}`;
	const overhead = TASK_HEAD_WITH_EARLIER.length + noteEarlierSection([]).length + latest.length + 4;
	const omit = (n: number) => `(${n} older request${n === 1 ? "" : "s"} left out)\n`;
	let room = (taskChars ?? Number.POSITIVE_INFINITY) - overhead;
	const shown: string[] = [];
	for (let i = earlier.length - 1; i >= 0; i--) {
		const reserve = i > 0 ? omit(i).length : 0;
		const item = clip(earlier[i] as string, Math.min(EARLIER_ITEM_CHARS, room - reserve - 3));
		if (room - reserve < 30 || item.length + 3 > room - reserve) break;
		shown.unshift(item);
		room -= item.length + 3;
	}
	if (!shown.length) return `${TASK_HEAD}\n${latest}`;
	const left = earlier.length - shown.length;
	return `${TASK_HEAD_WITH_EARLIER}\n${left ? omit(left) : ""}${noteEarlierSection(shown)}\n${latest}`;
}

/** Assembles the note. Harness parts go first; the model's sections follow. */
export function buildNote(p: NoteParts): string {
	const parts = [
		"Context was compacted to save space. This note replaces the earlier conversation; the full history is still in the session file.",
	];
	if (p.task) parts.push(taskSection(p.task, p.earlier ?? [], p.taskChars));
	if (p.plan?.length) parts.push(planSection(p.plan, p.planChars));
	parts.push(p.body.trim());
	const files: string[] = [];
	if (p.files.changed.length) files.push(`Files changed: ${list(p.files.changed, 20, p.fileChars)}`);
	if (p.files.read.length) files.push(`Files read: ${list(p.files.read, 20, p.fileChars)}`);
	if (files.length) parts.push(files.join("\n"));
	if (p.tools.length) parts.push(`Tools in use (call them directly):\n${p.tools.join("\n")}`);
	if (p.pending?.length)
		parts.push(
			`Your last tool calls (${list(p.pending, 8)}) returned the results that follow this note. You have not read them yet: read them before deciding what to do next.`,
		);
	return `<${HANDOFF_TAG}>\n${parts.join("\n\n")}\n</${HANDOFF_TAG}>`;
}

/** Keeps the start (where the task usually is) and most of the end of a long transcript. */
export function clipTranscript(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const marker = "\n\n[... middle of the conversation left out ...]\n\n";
	const head = Math.floor((maxChars - marker.length) * 0.2);
	const tail = maxChars - marker.length - head;
	return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

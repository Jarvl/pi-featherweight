/**
 * Splits a request transcript into context slots and estimates each slot's size.
 *
 * Sizes are counted in characters, then scaled so the slots add up to the
 * provider's reported prompt token count. The system prompt and the tool
 * declarations are counted exactly with llama.cpp's /tokenize when they change;
 * the other slots share the rest in proportion to their characters.
 */

import { tokensForChars } from "../budget/index.ts";
import { HANDOFF_TAG, isAnchor, isAnchorPart, type Message, textOf } from "../transcript.ts";

export type SlotName = "system" | "skills" | "memory" | "tools" | "turns" | "handoff" | "anchor";
type LaterSlot = "skills" | "memory" | "handoff" | "anchor";
/** The slots added after records were first written (`anchor`, then the skill index, project memory and Handoff note) are absent in older records. */
export type SlotSizes = Record<Exclude<SlotName, LaterSlot>, number> & Partial<Record<LaterSlot, number>>;

/** In the order of the budget table in `docs/architecture.md`. */
export const SLOT_NAMES: readonly SlotName[] = [
	"system",
	"skills",
	"memory",
	"tools",
	"turns",
	"handoff",
	"anchor",
];
const NAMES = SLOT_NAMES;

/** The system message sections pi builds for the skill index and for AGENTS.md (project memory). */
const SKILLS_SECTION = "skills";
const MEMORY_SECTION = "project_context";
/** How pi wraps a compaction summary when it sends it to the model as a user message. */
const SUMMARY_WRAPPER_START = "<summary>\n";

/** Whether a message is a Handoff note: pi's compaction summary message, or that summary as sent to the model. */
function isHandoffMessage(msg: RequestMessage): boolean {
	if (msg.role === "compactionSummary")
		return typeof msg.summary === "string" && msg.summary.startsWith(`<${HANDOFF_TAG}>`);
	if (msg.role !== "user") return false;
	const text = textOf(msg.content);
	const at = text.indexOf(SUMMARY_WRAPPER_START);
	return (
		at !== -1 &&
		text.startsWith("The conversation history before", 0) &&
		text.startsWith(`<${HANDOFF_TAG}>`, at + SUMMARY_WRAPPER_START.length)
	);
}

/** A message of a Request as the `context_with_system` hook sees it, system prompt included. */
interface RequestMessage extends Partial<Message> {
	sections?: Record<string, string | null>;
	toolsAdded?: unknown[];
}

function textLength(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (Array.isArray(content)) {
		let total = 0;
		for (const part of content) {
			if (typeof part === "string") total += part.length;
			else if (part && typeof part === "object") {
				const p = part as Record<string, unknown>;
				if (typeof p.text === "string") total += p.text.length;
				else if (typeof p.thinking === "string") total += p.thinking.length;
				else total += JSON.stringify(p).length;
			}
		}
		return total;
	}
	if (content && typeof content === "object") return JSON.stringify(content).length;
	return 0;
}

/** Character counts per slot for a full transcript (as seen by the `context_with_system` hook). */
export function measureSlots(messages: readonly unknown[]): SlotSizes {
	const sizes: Required<SlotSizes> = {
		system: 0,
		skills: 0,
		memory: 0,
		tools: 0,
		turns: 0,
		handoff: 0,
		anchor: 0,
	};
	for (const raw of messages) {
		const msg = (raw ?? {}) as RequestMessage;
		if (msg.role === "system") {
			sizes.system += textLength(msg.content);
			for (const [name, section] of Object.entries(msg.sections ?? {})) {
				if (typeof section !== "string") continue;
				if (name === SKILLS_SECTION) sizes.skills += section.length;
				else if (name === MEMORY_SECTION) sizes.memory += section.length;
				else sizes.system += section.length;
			}
			if (msg.toolsAdded?.length) sizes.tools += JSON.stringify(msg.toolsAdded).length;
		} else if (isHandoffMessage(msg)) {
			sizes.handoff +=
				msg.role === "compactionSummary" ? String(msg.summary).length : textLength(msg.content);
		} else if (isAnchor({ role: msg.role ?? "", content: msg.content })) {
			sizes.anchor += textLength(msg.content);
		} else if (Array.isArray(msg.content) && msg.content.some(isAnchorPart)) {
			// An anchor appended to a tool result.
			const parts = msg.content as unknown[];
			sizes.anchor += textLength(parts.filter(isAnchorPart));
			sizes.turns += textLength(parts.filter((p) => !isAnchorPart(p)));
		} else {
			sizes.turns += textLength(msg.content);
		}
	}
	return sizes;
}

/** Slots that change only when the system prompt or tool set changes, so they can be counted exactly. */
export type ExactSlot = "system" | "skills" | "memory" | "tools";
export const EXACT_SLOTS: readonly ExactSlot[] = ["system", "skills", "memory", "tools"];

/** The text of the system prompt, skill index, project memory and declared tools in a transcript, as `measureSlots` counts them. */
export function fixedTexts(messages: readonly unknown[]): Record<ExactSlot, string> {
	let system = "";
	let skills = "";
	let memory = "";
	let tools = "";
	for (const raw of messages) {
		const msg = (raw ?? {}) as RequestMessage;
		if (msg.role !== "system") continue;
		const c = msg.content;
		if (typeof c === "string") system += c;
		else if (Array.isArray(c))
			for (const p of c) system += typeof p === "string" ? p : ((p as { text?: string })?.text ?? "");
		for (const [name, section] of Object.entries(msg.sections ?? {})) {
			if (typeof section !== "string") continue;
			if (name === SKILLS_SECTION) skills += section;
			else if (name === MEMORY_SECTION) memory += section;
			else system += section;
		}
		if (msg.toolsAdded?.length) tools += JSON.stringify(msg.toolsAdded);
	}
	return { system, skills, memory, tools };
}

/**
 * Scales character counts to tokens so they sum to `totalTokens`.
 * Without a total, falls back to roughly 4 characters per token.
 * Slots in `exact` (token counts of the system prompt, skill index, project memory and tool declarations) are used as is,
 * and only the other slots share the rest, so they don't move when a tool result with a
 * different characters-per-token ratio changes the total.
 */
export function slotsToTokens(
	chars: SlotSizes,
	totalTokens?: number,
	exact: Partial<Record<ExactSlot, number>> = {},
): Required<SlotSizes> {
	const c = (name: SlotName) => chars[name] ?? 0;
	const out: Required<SlotSizes> = {
		system: 0,
		skills: 0,
		memory: 0,
		tools: 0,
		turns: 0,
		handoff: 0,
		anchor: 0,
	};
	const fixedNames = NAMES.filter((n) => exact[n as ExactSlot] !== undefined);
	if (!totalTokens || NAMES.reduce((n, name) => n + c(name), 0) === 0) {
		for (const name of NAMES) out[name] = exact[name as ExactSlot] ?? tokensForChars(c(name));
		return out;
	}
	let rest = totalTokens;
	for (const name of fixedNames) {
		out[name] = Math.min(exact[name as ExactSlot] ?? 0, rest);
		rest -= out[name];
	}
	const names = NAMES.filter((n) => !fixedNames.includes(n));
	const sumChars = names.reduce((n, name) => n + c(name), 0);
	if (sumChars === 0) {
		out[fixedNames[0] ?? "turns"] += rest;
		return out;
	}
	let assigned = 0;
	for (const name of names) {
		out[name] = Math.floor((c(name) / sumChars) * rest);
		assigned += out[name];
	}
	// Give the rounding remainder to the largest slot so the parts sum exactly.
	const largest = names.reduce((a, b) => (c(a) >= c(b) ? a : b));
	out[largest] += rest - assigned;
	return out;
}

/** The whole prompt at 4 characters per token. */
export function estimateTokens(chars: SlotSizes): number {
	return tokensForChars(NAMES.reduce((n, name) => n + (chars[name] ?? 0), 0));
}

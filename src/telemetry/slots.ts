/**
 * Splits a request transcript into context slots and estimates each slot's size.
 *
 * Sizes are counted in characters, then scaled so the slots add up to the
 * provider's reported prompt token count. The system prompt is counted exactly
 * with llama.cpp's /tokenize when it changes; the other slots share the rest
 * in proportion to their characters.
 */

import { isAnchor } from "../anchor/anchor.ts";

export type SlotName = "system" | "tools" | "turns" | "anchor";
/** `anchor` is absent in records written before the tail anchor existed. */
export type SlotSizes = Record<Exclude<SlotName, "anchor">, number> & { anchor?: number };

const NAMES: SlotName[] = ["system", "tools", "turns", "anchor"];

interface MessageLike {
	role?: string;
	content?: unknown;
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
	const sizes: Required<SlotSizes> = { system: 0, tools: 0, turns: 0, anchor: 0 };
	for (const raw of messages) {
		const msg = (raw ?? {}) as MessageLike;
		if (msg.role === "system") {
			sizes.system += textLength(msg.content);
			for (const section of Object.values(msg.sections ?? {})) {
				if (typeof section === "string") sizes.system += section.length;
			}
			if (msg.toolsAdded?.length) sizes.tools += JSON.stringify(msg.toolsAdded).length;
		} else if (isAnchor({ role: msg.role ?? "", content: msg.content })) {
			sizes.anchor += textLength(msg.content);
		} else {
			sizes.turns += textLength(msg.content);
		}
	}
	return sizes;
}

/** The system prompt's text in a transcript, as `measureSlots` counts it. */
export function systemText(messages: readonly unknown[]): string {
	let text = "";
	for (const raw of messages) {
		const msg = (raw ?? {}) as MessageLike;
		if (msg.role !== "system") continue;
		const c = msg.content;
		if (typeof c === "string") text += c;
		else if (Array.isArray(c))
			for (const p of c) text += typeof p === "string" ? p : ((p as { text?: string })?.text ?? "");
		for (const section of Object.values(msg.sections ?? {})) if (typeof section === "string") text += section;
	}
	return text;
}

/**
 * Scales character counts to tokens so they sum to `totalTokens`.
 * Without a total, falls back to roughly 4 characters per token.
 * `systemTokens`, an exact count of the system prompt, is used as is, and only the other
 * slots share the rest, so the system slot doesn't move when a tool result with a different
 * characters-per-token ratio changes the total.
 */
export function slotsToTokens(
	chars: SlotSizes,
	totalTokens?: number,
	systemTokens?: number,
): Required<SlotSizes> {
	const c = (name: SlotName) => chars[name] ?? 0;
	const out: Required<SlotSizes> = { system: 0, tools: 0, turns: 0, anchor: 0 };
	if (!totalTokens || NAMES.reduce((n, name) => n + c(name), 0) === 0) {
		for (const name of NAMES) out[name] = Math.round(c(name) / 4);
		if (systemTokens !== undefined) out.system = systemTokens;
		return out;
	}
	const fixed = systemTokens !== undefined ? Math.min(systemTokens, totalTokens) : undefined;
	const names = fixed !== undefined ? NAMES.filter((n) => n !== "system") : NAMES;
	const rest = totalTokens - (fixed ?? 0);
	if (fixed !== undefined) out.system = fixed;
	const sumChars = names.reduce((n, name) => n + c(name), 0);
	if (sumChars === 0) {
		out.system += rest;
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
	return Math.round(NAMES.reduce((n, name) => n + (chars[name] ?? 0), 0) / 4);
}

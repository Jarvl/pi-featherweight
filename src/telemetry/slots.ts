/**
 * Splits a request transcript into context slots and estimates each slot's size.
 *
 * Sizes are counted in characters, then scaled so the slots add up to the
 * provider's reported prompt token count. This avoids a tokenizer call per
 * request while keeping the split proportional.
 */

export type SlotName = "system" | "tools" | "turns";
export type SlotSizes = Record<SlotName, number>;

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
	const sizes: SlotSizes = { system: 0, tools: 0, turns: 0 };
	for (const raw of messages) {
		const msg = (raw ?? {}) as MessageLike;
		if (msg.role === "system") {
			sizes.system += textLength(msg.content);
			for (const section of Object.values(msg.sections ?? {})) {
				if (typeof section === "string") sizes.system += section.length;
			}
			if (msg.toolsAdded?.length) sizes.tools += JSON.stringify(msg.toolsAdded).length;
		} else {
			sizes.turns += textLength(msg.content);
		}
	}
	return sizes;
}

/**
 * Scales character counts to tokens so they sum to `totalTokens`.
 * Without a total, falls back to roughly 4 characters per token.
 */
export function slotsToTokens(chars: SlotSizes, totalTokens?: number): SlotSizes {
	const sumChars = chars.system + chars.tools + chars.turns;
	const names: SlotName[] = ["system", "tools", "turns"];
	if (!totalTokens || sumChars === 0) {
		return {
			system: Math.round(chars.system / 4),
			tools: Math.round(chars.tools / 4),
			turns: Math.round(chars.turns / 4),
		};
	}
	const out: SlotSizes = { system: 0, tools: 0, turns: 0 };
	let assigned = 0;
	for (const name of names) {
		out[name] = Math.floor((chars[name] / sumChars) * totalTokens);
		assigned += out[name];
	}
	// Give the rounding remainder to the largest slot so the parts sum exactly.
	const largest = names.reduce((a, b) => (chars[a] >= chars[b] ? a : b));
	out[largest] += totalTokens - assigned;
	return out;
}

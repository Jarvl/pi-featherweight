/**
 * How full the context is, for modules that act only past a fill level (masking, the anchor).
 *
 * The best measure is the usage pi recorded for the latest reply: prompt tokens (cached or not)
 * plus the reply itself, which now sits in the history. Messages after that reply (tool results,
 * a follow-up) are estimated at 4 characters per token. Without any usage, everything is estimated.
 */

import { tokensForChars } from "./budget/index.ts";
import type { Message } from "./transcript.ts";

interface UsageLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

export interface MessageLike extends Message {
	usage?: UsageLike;
}

/** Characters a message contributes to the prompt: text, thinking and tool-call arguments. */
export function messageChars(message: MessageLike): number {
	const content = message.content;
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let n = 0;
	for (const part of content as {
		type?: string;
		text?: unknown;
		thinking?: unknown;
		arguments?: unknown;
		name?: unknown;
	}[]) {
		if (typeof part?.text === "string") n += part.text.length;
		else if (part?.type === "thinking" && typeof part.thinking === "string") n += part.thinking.length;
		else if (part?.type === "toolCall") {
			try {
				n += JSON.stringify(part.arguments ?? {}).length + String(part.name ?? "").length;
			} catch {
				// Unserializable arguments count as nothing.
			}
		}
	}
	return n;
}

/** Tokens recorded for an assistant reply's prompt plus the reply, or undefined without usage. */
export function usageTokens(message: MessageLike): number | undefined {
	const u = message.usage;
	if (message.role !== "assistant" || !u) return undefined;
	const total = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0);
	return total > 0 ? total : undefined;
}

/** Estimated prompt tokens the next request will carry for these messages. */
export function contextTokens(messages: readonly MessageLike[]): number {
	let after = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as MessageLike;
		const used = usageTokens(m);
		if (used !== undefined) return used + tokensForChars(after);
		after += messageChars(m);
	}
	return tokensForChars(after);
}

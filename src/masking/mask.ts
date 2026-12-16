/**
 * Masking: replace tool results the model has already replied to with a one-line Placeholder,
 * largest first, and strip the thinking of older Turns.
 *
 * What is masked changes only in a Masking batch (see `planBatch`), so the Request is identical
 * from one batch to the next. A "turn" is one assistant message; a tool result belongs to the
 * assistant message that called it.
 */

import { tokensForChars } from "../budget/index.ts";
import { isPlaceholder, type Message, PLACEHOLDER_START, textOf, turnCount } from "../transcript.ts";

export interface MaskOptions {
	minChars: number;
	/** Tool names whose results are never masked. */
	keepTools: ReadonlySet<string>;
	/** Also drop the thinking of Turns before `MaskState.thinkingBefore`. */
	stripThinking?: boolean;
}

/** What is masked between two Masking batches. */
export interface MaskState {
	/** The masked tool results, by `resultKey`. */
	masked: ReadonlySet<string>;
	/** Thinking is stripped from Turns before this index. */
	thinkingBefore: number;
}

/** What identifies a tool result of Turn `turn` across Requests. */
export function resultKey(message: Message, turn: number): string {
	return message.toolCallId ?? `turn${turn}`;
}

export interface HiddenOutput {
	toolCallId: string;
	toolName: string;
	text: string;
	/** Characters removed from the context (original text minus placeholder). */
	savedChars: number;
}

/** A tool result's text and how many images it carries. */
export function resultText(content: unknown): { text: string; images: number } {
	const images = Array.isArray(content)
		? (content as { type?: string }[]).filter((p) => p?.type === "image").length
		: 0;
	return { text: textOf(content), images };
}

export function placeholder(
	text: string,
	images: number,
	savedPath: string | undefined,
	isError: boolean,
): string {
	const lines = text ? text.split("\n").length : 0;
	const what = [
		`${lines} line${lines === 1 ? "" : "s"}`,
		images ? `${images} image${images === 1 ? "" : "s"}` : "",
	]
		.filter(Boolean)
		.join(", ");
	const start = isError ? PLACEHOLDER_START.error : PLACEHOLDER_START.output;
	const where = savedPath ? ` Full text saved to ${savedPath}; read that file if you need it again.` : "";
	return `${start} (${what}).${where}]`;
}

/** The characters of thinking an assistant message carries. */
function thinkingChars(message: Message): number {
	if (!Array.isArray(message.content)) return 0;
	let n = 0;
	for (const p of message.content as { type?: string; thinking?: unknown }[])
		if (p?.type === "thinking" && typeof p.thinking === "string") n += p.thinking.length;
	return n;
}

/**
 * Returns a copy of `messages` with the results in `state.masked` replaced and, with
 * `stripThinking`, the thinking of Turns before `state.thinkingBefore` dropped, or
 * `changed: false` when nothing is. `save` stores the full text and returns where it went.
 */
export function maskMessages<M extends Message>(
	messages: readonly M[],
	state: MaskState,
	opts: Pick<MaskOptions, "stripThinking">,
	save: (toolCallId: string, text: string) => string | undefined,
): { messages: M[]; changed: boolean; hidden: HiddenOutput[]; thinkingChars: number } {
	const hidden: HiddenOutput[] = [];
	let stripped = 0;
	if (state.masked.size === 0 && state.thinkingBefore <= 0)
		return { messages: [...messages], changed: false, hidden, thinkingChars: stripped };

	let turn = -1;
	const out = messages.map((m) => {
		if (m.role === "assistant") {
			turn++;
			if (!opts.stripThinking || turn >= state.thinkingBefore || !Array.isArray(m.content)) return m;
			const parts = m.content as { type?: string }[];
			const kept = parts.filter((p) => p?.type !== "thinking");
			if (kept.length === parts.length) return m;
			stripped += thinkingChars(m);
			return { ...m, content: kept };
		}
		if (m.role !== "toolResult" || turn < 0) return m;
		const id = resultKey(m, turn);
		if (!state.masked.has(id)) return m;
		const { text, images } = resultText(m.content);
		const note = placeholder(text, images, text ? save(id, text) : undefined, Boolean(m.isError));
		hidden.push({
			toolCallId: id,
			toolName: m.toolName ?? "tool",
			text,
			savedChars: Math.max(0, text.length - note.length),
		});
		return { ...m, content: [{ type: "text", text: note }] };
	});
	return { messages: out, changed: hidden.length > 0 || stripped > 0, hidden, thinkingChars: stripped };
}

/** What one Masking batch adds to the `MaskState`. */
export interface BatchPlan {
	/** The results the batch masks, by `resultKey`, largest first. */
	results: string[];
	/** Where `MaskState.thinkingBefore` moves to. */
	thinkingBefore: number;
	/** Estimated tokens the batch removes, the thinking it strips included. */
	saved: number;
	/** Estimated tokens of thinking the batch strips. */
	thinking: number;
}

/** A Placeholder's rough length, taken off a result's size when estimating what masking it saves. */
const PLACEHOLDER_CHARS = 120;

/**
 * The Masking batch due for the Request built from `messages`, or undefined when none is.
 *
 * A batch is due when the context is past `start` of the window. It strips the thinking of
 * every Turn older than the newest `keepTurns`, then masks results, largest first, until the
 * context is estimated at `target` of the window or no candidate is left. A candidate is a
 * result the model has replied to (an assistant message follows it) that is outside the newest
 * `keepTurns` Turns, at least `minChars` long and not from a `keepTools` tool. A batch that
 * would remove fewer than `minSaving` tokens is not worth the prompt rebuild it causes.
 */
export function planBatch(
	messages: readonly Message[],
	args: {
		state: MaskState;
		keepTurns: number;
		tokens: number;
		window: number;
		start: number;
		target: number;
		minSaving?: number;
		opts: MaskOptions;
	},
): BatchPlan | undefined {
	const { state, opts } = args;
	if (args.tokens < args.start * args.window) return undefined;
	const aged = turnCount(messages) - Math.max(0, args.keepTurns);
	const thinkingBefore = Math.max(state.thinkingBefore, aged);
	const lastReply = messages.map((m) => m.role).lastIndexOf("assistant");

	let thinking = 0;
	const candidates: { key: string; chars: number }[] = [];
	let turn = -1;
	messages.forEach((m, i) => {
		if (m.role === "assistant") {
			turn++;
			if (opts.stripThinking && turn >= state.thinkingBefore && turn < thinkingBefore)
				thinking += thinkingChars(m);
			return;
		}
		if (m.role !== "toolResult" || turn < 0 || turn >= aged || i > lastReply) return;
		const key = resultKey(m, turn);
		if (state.masked.has(key) || opts.keepTools.has(m.toolName ?? "tool")) return;
		const { text, images } = resultText(m.content);
		if (isPlaceholder(text) || (text.length < opts.minChars && images === 0)) return;
		candidates.push({ key, chars: Math.max(0, text.length - PLACEHOLDER_CHARS) });
	});
	// The sort is stable, so of two results the same size the older one goes first.
	candidates.sort((a, b) => b.chars - a.chars);

	const goal = args.target * args.window;
	const results: string[] = [];
	let chars = thinking;
	for (const c of candidates) {
		if (args.tokens - tokensForChars(chars) <= goal) break;
		results.push(c.key);
		chars += c.chars;
	}
	const saved = tokensForChars(chars);
	if (saved <= 0 || saved < (args.minSaving ?? 0)) return undefined;
	return { results, thinkingBefore, saved, thinking: tokensForChars(thinking) };
}

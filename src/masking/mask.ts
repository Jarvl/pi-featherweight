/**
 * Observation masking: hide old tool output behind a one-line placeholder.
 *
 * Which turns are masked depends only on how many assistant turns the context holds, so the
 * masked prefix is identical on every call between batches and after a resume. A "turn" is one
 * assistant message; a tool result belongs to the assistant message that called it.
 */

import { tokensForChars } from "../budget/index.ts";

export interface MaskOptions {
	keepTurns: number;
	batchTurns: number;
	minChars: number;
	/** Tool names whose results are never masked. */
	keepTools: ReadonlySet<string>;
	/** Also drop the thinking of masked turns. */
	stripThinking?: boolean;
	/**
	 * Mask turns before this index instead of the turn-count boundary. Fill-based masking picks
	 * it (see `planBoundary`).
	 */
	boundary?: number;
}

/**
 * Tool results owned by assistant turns before this index are masked. It advances in steps of
 * `batchTurns` once more than `keepTurns` turns exist.
 */
export function maskBoundary(assistantTurns: number, keepTurns: number, batchTurns: number): number {
	const old = assistantTurns - Math.max(0, keepTurns);
	if (old <= 0) return 0;
	const step = Math.max(1, batchTurns);
	return Math.floor(old / step) * step;
}

interface MessageLike {
	role: string;
	content?: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
}

export const PLACEHOLDER_PREFIXES = [
	"[Output hidden to save context",
	"[Error output hidden to save context",
];

export interface HiddenOutput {
	toolCallId: string;
	toolName: string;
	text: string;
	/** Characters removed from the context (original text minus placeholder). */
	savedChars: number;
}

export function countAssistantTurns(messages: readonly MessageLike[]): number {
	return messages.filter((m) => m.role === "assistant").length;
}

export function resultText(content: unknown): { text: string; images: number } {
	if (typeof content === "string") return { text: content, images: 0 };
	if (!Array.isArray(content)) return { text: "", images: 0 };
	let text = "";
	let images = 0;
	for (const part of content as { type?: string; text?: unknown }[]) {
		if (part?.type === "text" && typeof part.text === "string") text += (text ? "\n" : "") + part.text;
		else if (part?.type === "image") images++;
	}
	return { text, images };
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
	const kind = isError ? "Error output" : "Output";
	const where = savedPath ? ` Full text saved to ${savedPath}; read that file if you need it again.` : "";
	return `[${kind} hidden to save context (${what}).${where}]`;
}

/**
 * Returns a copy of `messages` with old tool output replaced, or `changed: false` when nothing
 * qualifies. `save` stores the full text and returns where it went.
 */
export function maskMessages<M extends MessageLike>(
	messages: readonly M[],
	opts: MaskOptions,
	save: (toolCallId: string, text: string) => string | undefined,
): { messages: M[]; changed: boolean; boundary: number; hidden: HiddenOutput[]; thinkingChars: number } {
	const boundary =
		opts.boundary ?? maskBoundary(countAssistantTurns(messages), opts.keepTurns, opts.batchTurns);
	const hidden: HiddenOutput[] = [];
	let thinkingChars = 0;
	if (boundary === 0) return { messages: [...messages], changed: false, boundary, hidden, thinkingChars };

	let turn = -1;
	const out = messages.map((m) => {
		if (m.role === "assistant") {
			turn++;
			if (!opts.stripThinking || turn >= boundary || !Array.isArray(m.content)) return m;
			const parts = m.content as { type?: string; thinking?: unknown }[];
			const kept = parts.filter((p) => p?.type !== "thinking");
			if (kept.length === parts.length) return m;
			for (const p of parts)
				if (p?.type === "thinking" && typeof p.thinking === "string") thinkingChars += p.thinking.length;
			return { ...m, content: kept };
		}
		if (m.role !== "toolResult" || turn < 0 || turn >= boundary) return m;
		const toolName = m.toolName ?? "tool";
		if (opts.keepTools.has(toolName)) return m;
		const { text, images } = resultText(m.content);
		if (text.length < opts.minChars && images === 0) return m;
		const id = m.toolCallId ?? `turn${turn}`;
		const note = placeholder(text, images, text ? save(id, text) : undefined, Boolean(m.isError));
		hidden.push({ toolCallId: id, toolName, text, savedChars: Math.max(0, text.length - note.length) });
		return { ...m, content: [{ type: "text", text: note }] };
	});
	return { messages: out, changed: hidden.length > 0 || thinkingChars > 0, boundary, hidden, thinkingChars };
}

/** Whether a tool result's text is a masking placeholder. */
export function isPlaceholder(text: string): boolean {
	return PLACEHOLDER_PREFIXES.some((p) => text.startsWith(p));
}

/**
 * Tokens that masking turns `from` to `to` (exclusive) would remove: their maskable tool output
 * and, with `stripThinking`, their thinking, estimated from characters.
 */
export function savingsByTurn(messages: readonly MessageLike[], opts: MaskOptions): number[] {
	// Characters are summed per Turn and rounded once, so a Turn's estimate is off by under a token.
	const out: number[] = [];
	let turn = -1;
	for (const m of messages) {
		if (m.role === "assistant") {
			turn++;
			out[turn] = 0;
			if (opts.stripThinking && Array.isArray(m.content))
				for (const p of m.content as { type?: string; thinking?: unknown }[])
					if (p?.type === "thinking" && typeof p.thinking === "string") out[turn] += p.thinking.length;
			continue;
		}
		if (m.role !== "toolResult" || turn < 0) continue;
		if (opts.keepTools.has(m.toolName ?? "tool")) continue;
		const { text, images } = resultText(m.content);
		if (isPlaceholder(text) || (text.length < opts.minChars && images === 0)) continue;
		out[turn] += Math.max(0, text.length - 120);
	}
	return out.map(tokensForChars);
}

/**
 * The boundary fill-based masking should move to, or `current` when no batch is due.
 *
 * A batch is due when the context is past `start` of the window and turns older than
 * `keepTurns` are still unmasked. It masks the fewest turns that bring the context down to
 * `target`, or every old turn if that is not enough.
 */
export function planBoundary(args: {
	current: number;
	assistantTurns: number;
	keepTurns: number;
	tokens: number;
	window: number;
	start: number;
	target: number;
	savings: readonly number[];
}): number {
	const max = Math.max(0, args.assistantTurns - Math.max(0, args.keepTurns));
	if (max <= args.current || args.tokens < args.start * args.window) return args.current;
	const goal = args.target * args.window;
	let tokens = args.tokens;
	let b = args.current;
	while (b < max && tokens > goal) {
		tokens -= args.savings[b] ?? 0;
		b++;
	}
	return b;
}

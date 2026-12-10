/**
 * Observation masking: hide old tool output behind a one-line placeholder.
 *
 * Which turns are masked depends only on how many assistant turns the context holds, so the
 * masked prefix is identical on every call between batches and after a resume. A "turn" is one
 * assistant message; a tool result belongs to the assistant message that called it.
 */

export interface MaskOptions {
	keepTurns: number;
	batchTurns: number;
	minChars: number;
	/** Tool names whose results are never masked. */
	keepTools: ReadonlySet<string>;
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
): { messages: M[]; changed: boolean; boundary: number; hidden: HiddenOutput[] } {
	const boundary = maskBoundary(countAssistantTurns(messages), opts.keepTurns, opts.batchTurns);
	const hidden: HiddenOutput[] = [];
	if (boundary === 0) return { messages: [...messages], changed: false, boundary, hidden };

	let turn = -1;
	const out = messages.map((m) => {
		if (m.role === "assistant") turn++;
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
	return { messages: out, changed: hidden.length > 0, boundary, hidden };
}

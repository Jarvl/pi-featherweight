/** Pure helpers for capping tool output and project instruction files. */

export interface CappedText {
	text: string;
	/** Lines kept from the start of the original. */
	keptLines: number;
	totalLines: number;
	totalChars: number;
}

/**
 * Keeps whole lines from the start of `text` within `maxChars` (a single over-long first line is
 * cut). Returns undefined when the text already fits.
 */
export function capHead(text: string, maxChars: number): CappedText | undefined {
	if (text.length <= maxChars) return undefined;
	const lines = text.split("\n");
	let used = 0;
	let kept = 0;
	for (const line of lines) {
		const cost = line.length + (kept > 0 ? 1 : 0);
		if (used + cost > maxChars) break;
		used += cost;
		kept++;
	}
	const head = kept > 0 ? lines.slice(0, kept).join("\n") : text.slice(0, Math.max(0, maxChars));
	return { text: head, keptLines: kept, totalLines: lines.length, totalChars: text.length };
}

/**
 * Keeps whole lines from the end of `text` within `maxChars` (a single over-long last line is
 * cut to its end). `keptLines` counts lines kept from the end. Returns undefined when it fits.
 */
export function capTail(text: string, maxChars: number): CappedText | undefined {
	if (text.length <= maxChars) return undefined;
	const lines = text.split("\n");
	let used = 0;
	let kept = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const cost = (lines[i]?.length ?? 0) + (kept > 0 ? 1 : 0);
		if (used + cost > maxChars) break;
		used += cost;
		kept++;
	}
	const tail =
		kept > 0 ? lines.slice(lines.length - kept).join("\n") : text.slice(text.length - Math.max(0, maxChars));
	return { text: tail, keptLines: kept, totalLines: lines.length, totalChars: text.length };
}

const size = (c: CappedText) => `${c.text.length} of ${c.totalChars} characters`;

/** Note for a capped head: points to the saved copy of the whole output. */
export function outputNote(c: CappedText, savedPath: string | undefined): string {
	const shown =
		c.keptLines > 0
			? `lines 1-${c.keptLines} of ${c.totalLines}`
			: `the first part of line 1 of ${c.totalLines}`;
	const rest = savedPath
		? ` Full output saved to ${savedPath}. To see more, call read with path "${savedPath}" and offset ${c.keptLines + 1}.`
		: "";
	return `[Output truncated to save context: showing ${shown} (${size(c)}).${rest}]`;
}

/** Note for a capped `read` of a file: points back to the file itself. */
export function readNote(c: CappedText, path: string, startLine: number): string {
	const last = startLine + Math.max(c.keptLines, 1) - 1;
	return `[Output truncated to save context: showing lines ${startLine}-${last} of ${path} (${size(c)}). To see more, call read with path "${path}" and offset ${last + 1}.]`;
}

/** Note for a capped tail (bash): goes before the kept end of the output. */
export function tailNote(c: CappedText, savedPath: string | undefined): string {
	const shown =
		c.keptLines > 0
			? `the last ${c.keptLines} of ${c.totalLines} lines`
			: `the end of the last line of ${c.totalLines}`;
	const rest = savedPath
		? ` Full output saved to ${savedPath}. To see the start, call read with path "${savedPath}".`
		: "";
	return `[Output truncated to save context: showing ${shown} (${size(c)}).${rest}]`;
}

export interface ContextFile {
	path: string;
	content: string;
}

/**
 * Fits project instruction files into `maxChars` in total. Each file keeps its share, in order,
 * and a cut file ends with a pointer to the full file. Returns the files and how many were cut.
 */
export function capContextFiles(
	files: readonly ContextFile[],
	maxChars: number,
): { files: ContextFile[]; cut: number } {
	let left = maxChars;
	let cut = 0;
	const out = files.map((file, i) => {
		const share = Math.floor(left / (files.length - i));
		const capped = capHead(file.content, Math.max(0, share - 120));
		if (!capped) {
			left -= file.content.length;
			return file;
		}
		cut++;
		const note = `\n[Truncated to save context: first ${capped.keptLines} of ${capped.totalLines} lines. Read ${file.path} for the rest.]`;
		left -= capped.text.length + note.length;
		return { ...file, content: capped.text + note };
	});
	return { files: out, cut };
}

export type Cutter = (text: string, maxChars: number) => CappedText | undefined;
export type Counter = (text: string) => Promise<number | undefined>;

export interface TokenFit {
	/** The cut text, or undefined when the whole text fits. */
	capped?: CappedText;
	/** Real tokens before and after the cut. */
	fromTokens: number;
	toTokens: number;
}

/**
 * Cuts `text` with `cut` until the real token count is within `maxTokens`, counting with
 * `count`. Returns undefined if counting fails, so the caller can fall back to characters.
 */
export async function fitTokens(
	text: string,
	maxTokens: number,
	count: Counter,
	cut: Cutter,
): Promise<TokenFit | undefined> {
	const total = await count(text);
	if (total === undefined) return undefined;
	if (total <= maxTokens) return { fromTokens: total, toTokens: total };

	// Characters per token can vary through the text, so check each cut and tighten until it fits.
	let charsPerToken = text.length / total;
	let last: CappedText | undefined;
	for (let attempt = 0; attempt < 4; attempt++) {
		const margin = 1 - 0.05 * attempt;
		last = cut(text, Math.floor(maxTokens * charsPerToken * margin));
		if (!last) return { fromTokens: total, toTokens: total };
		const n = await count(last.text);
		if (n === undefined) return undefined;
		if (n <= maxTokens) return { capped: last, fromTokens: total, toTokens: n };
		charsPerToken = last.text.length / n;
	}
	// Still over after four tries: take a clearly smaller cut without counting again.
	const capped = cut(text, Math.floor(maxTokens * charsPerToken * 0.7)) ?? last;
	return { capped, fromTokens: total, toTokens: Math.min(maxTokens, Math.round(maxTokens * 0.75)) };
}

/** Room left for the note appended to a cut file, in tokens. */
const NOTE_TOKENS = 60;

/**
 * Token version of `capContextFiles`: the files share `maxTokens`, counted with `count`.
 * Returns undefined if counting fails.
 */
export async function capContextFilesTokens(
	files: readonly ContextFile[],
	maxTokens: number,
	count: Counter,
): Promise<{ files: ContextFile[]; cut: number } | undefined> {
	let left = maxTokens;
	let cut = 0;
	const out: ContextFile[] = [];
	for (const [i, file] of files.entries()) {
		const share = Math.floor(left / (files.length - i));
		const fit = await fitTokens(file.content, Math.max(0, share - NOTE_TOKENS), count, capHead);
		if (!fit) return undefined;
		if (!fit.capped) {
			left -= fit.toTokens;
			out.push(file);
			continue;
		}
		cut++;
		const c = fit.capped;
		const note = `\n[Truncated to save context: first ${c.keptLines} of ${c.totalLines} lines. Read ${file.path} for the rest.]`;
		left -= fit.toTokens + NOTE_TOKENS;
		out.push({ ...file, content: c.text + note });
	}
	return { files: out, cut };
}

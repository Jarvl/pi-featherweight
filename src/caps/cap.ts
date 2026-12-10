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

export function outputNote(c: CappedText, savedPath: string | undefined): string {
	const shown =
		c.keptLines > 0
			? `lines 1-${c.keptLines} of ${c.totalLines}`
			: `the first part of line 1 of ${c.totalLines}`;
	const rest = savedPath
		? ` Full output saved to ${savedPath}. To see more, call read with path "${savedPath}" and offset ${c.keptLines + 1}.`
		: "";
	return `[Output truncated to save context: showing ${shown} (${c.text.length} of ${c.totalChars} characters).${rest}]`;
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

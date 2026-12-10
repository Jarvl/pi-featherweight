/**
 * A map of a file too big to read whole: its size, an outline with line numbers, and its first
 * lines, plus a hint to grep or read a section. Steers the model to search instead of paging.
 */

export interface MapOptions {
	/** How the model named the file, shown back in the hint. */
	path: string;
	/** Whole file text, read from disk. */
	text: string;
	/** Estimated tokens for the whole file. */
	tokens: number;
	/** The output cap in tokens, for the message. */
	capTokens: number;
	/** Character budget for the outline and head together. */
	maxChars: number;
}

export interface FileMap {
	text: string;
	/** Last line shown in the head. */
	shownTo: number;
	totalLines: number;
}

const HEADING = /^#{1,6}\s+\S/;
const CODE_DEF =
	/^(export\s+)?(default\s+)?(async\s+)?(function|class|interface|type|enum|const|let|var|def|fn|pub\s+fn|pub\s+struct|struct|impl|func|module|namespace)\b/;
const TOP_KEY = /^["']?[A-Za-z_][\w.-]*["']?\s*[:=]/;
const INI_SECTION = /^\[[^\]]+\]\s*$/;

function isMarkdown(path: string) {
	return /\.(md|markdown|mdx|txt|rst)$/i.test(path);
}

/** Lines worth listing in an outline, as "line: text". */
export function outline(path: string, lines: readonly string[], maxEntries = 40): string[] {
	const md = isMarkdown(path);
	const out: string[] = [];
	let inFence = false;
	for (const [i, raw] of lines.entries()) {
		const line = raw.replace(/\s+$/, "");
		if (md && /^(```|~~~)/.test(line)) inFence = !inFence;
		if (inFence) continue;
		const hit = md ? HEADING.test(line) : CODE_DEF.test(line) || INI_SECTION.test(line) || TOP_KEY.test(line);
		if (!hit) continue;
		out.push(`${i + 1}: ${line.length > 100 ? `${line.slice(0, 97)}...` : line}`);
		if (out.length >= maxEntries) {
			out.push("...");
			break;
		}
	}
	return out;
}

const fmt = (n: number) => n.toLocaleString("en-US");

export function buildFileMap(o: MapOptions): FileMap {
	const lines = o.text.split("\n");
	const total = lines.length;
	const entries = outline(o.path, lines);

	// The outline gets up to half the budget; the head gets the rest.
	const outlineLines: string[] = [];
	let used = 0;
	for (const e of entries) {
		if (used + e.length + 3 > o.maxChars / 2) {
			outlineLines.push("...");
			break;
		}
		outlineLines.push(`  ${e}`);
		used += e.length + 3;
	}
	const headBudget = o.maxChars - used - 600;
	const head: string[] = [];
	let headChars = 0;
	for (const line of lines.slice(0, 80)) {
		if (headChars + line.length + 1 > headBudget) break;
		head.push(line);
		headChars += line.length + 1;
	}
	const shownTo = Math.max(head.length, 0);

	const parts = [
		`[File too big to read whole: ${o.path} has ${fmt(total)} lines (about ${fmt(o.tokens)} tokens), over the ${fmt(o.capTokens)}-token output limit. ` +
			`To find something specific, use grep on this file first. To read a section, call read with path "${o.path}", an offset and a limit (for example offset ${shownTo + 1}, limit 200). ` +
			`Below is an outline and lines 1-${shownTo}; the rest of the file is not shown.]`,
	];
	if (outlineLines.length) parts.push(`Outline (line: text):\n${outlineLines.join("\n")}`);
	parts.push(`Lines 1-${shownTo}:\n${head.join("\n")}`);
	return { text: parts.join("\n\n"), shownTo, totalLines: total };
}

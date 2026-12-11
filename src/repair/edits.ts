/** Checks on `edit` calls: duplicated boundary lines, and hints when the old text is not found. */

export interface EditPair {
	oldText: string;
	newText: string;
}

/** The edits of an `edit` call, in pi's current shape or the older single-edit shape. */
export function editsOf(input: Record<string, unknown>): EditPair[] {
	const out: EditPair[] = [];
	let edits = input.edits;
	if (typeof edits === "string") {
		try {
			edits = JSON.parse(edits);
		} catch {
			edits = undefined;
		}
	}
	const list = Array.isArray(edits) ? edits : edits && typeof edits === "object" ? [edits] : [];
	for (const e of list as Record<string, unknown>[])
		if (typeof e?.oldText === "string" && typeof e?.newText === "string")
			out.push({ oldText: e.oldText, newText: e.newText });
	if (typeof input.oldText === "string" && typeof input.newText === "string")
		out.push({ oldText: input.oldText, newText: input.newText });
	return out;
}

const lines = (s: string) => s.replace(/\r\n?/g, "\n").split("\n");
const same = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && a.every((l, i) => l.trimEnd() === (b[i] ?? "").trimEnd());
/** Enough content to count as duplicated code, not just a closing brace or blank lines. */
const substantial = (block: readonly string[]) =>
	block.filter((l) => l.trim() !== "").length >= 2 && block.join("").replace(/\s/g, "").length >= 20;

export interface Duplicate {
	/** Where the repeated block sits in the file: the edit's new text end, or start. */
	side: "after" | "before";
	/** 1-based line numbers of the copy inside the new text and of the neighbouring copy. */
	inEdit: [number, number];
	neighbour: [number, number];
	block: string[];
}

/**
 * Finds lines at the end (or start) of an edit's new text that repeat the lines right after (or
 * before) it in the edited file, when the old text did not already end (or start) that way. This
 * is how a small model usually duplicates code: it includes neighbouring lines it did not replace.
 */
export function findDuplicate(fileText: string, edit: EditPair, maxLines = 12): Duplicate | undefined {
	const at = fileText.indexOf(edit.newText);
	if (at < 0 || edit.newText.trim() === "") return undefined;
	const file = lines(fileText);
	const startLine = fileText.slice(0, at).split("\n").length - 1; // 0-based
	let newLines = lines(edit.newText);
	// A trailing newline in the new text ends the last line rather than starting another.
	if (newLines.length > 1 && newLines.at(-1) === "") newLines = newLines.slice(0, -1);
	const endLine = startLine + newLines.length - 1; // 0-based, inclusive
	const oldLines = lines(edit.oldText);

	for (let k = Math.min(maxLines, newLines.length); k >= 1; k--) {
		const tail = newLines.slice(-k);
		const next = file.slice(endLine + 1, endLine + 1 + k);
		if (next.length === k && same(tail, next) && substantial(tail) && !same(oldLines.slice(-k), next))
			return trimBlank({
				side: "after",
				inEdit: [endLine - k + 2, endLine + 1],
				neighbour: [endLine + 2, endLine + 1 + k],
				block: tail,
			});
	}
	for (let k = Math.min(maxLines, newLines.length); k >= 1; k--) {
		if (startLine - k < 0) continue;
		const head = newLines.slice(0, k);
		const prev = file.slice(startLine - k, startLine);
		if (same(head, prev) && substantial(head) && !same(oldLines.slice(0, k), prev))
			return trimBlank({
				side: "before",
				inEdit: [startLine + 1, startLine + k],
				neighbour: [startLine - k + 1, startLine],
				block: head,
			});
	}
	return undefined;
}

/** Drops blank lines at the edges of a duplicated block, keeping the line ranges in step. */
function trimBlank(d: Duplicate): Duplicate {
	const block = [...d.block];
	const inEdit: [number, number] = [...d.inEdit];
	const neighbour: [number, number] = [...d.neighbour];
	while (block.length && (block[0] ?? "").trim() === "") {
		block.shift();
		inEdit[0]++;
		neighbour[0]++;
	}
	while (block.length && (block.at(-1) ?? "").trim() === "") {
		block.pop();
		inEdit[1]--;
		neighbour[1]--;
	}
	return { ...d, block, inEdit, neighbour };
}

/** Numbered lines `from`..`to` (1-based, inclusive) of a file. */
export function numbered(fileText: string, from: number, to: number): string {
	const all = lines(fileText);
	const a = Math.max(1, from);
	const b = Math.min(all.length, to);
	const width = String(b).length;
	const out: string[] = [];
	for (let n = a; n <= b; n++) out.push(`${String(n).padStart(width)}  ${all[n - 1]}`);
	return out.join("\n");
}

export function duplicateWarning(path: string, d: Duplicate): string {
	const where = d.side === "after" ? "last" : "first";
	const next = d.side === "after" ? "right after it" : "right before it";
	return `Warning: the ${where} ${d.block.length} lines of your new text in ${path} (lines ${d.inEdit[0]}-${d.inEdit[1]}) are the same as the ${d.block.length} lines ${next} (lines ${d.neighbour[0]}-${d.neighbour[1]}), so they are probably duplicated now:\n\`\`\`\n${d.block.join("\n")}\n\`\`\`\nIf only one copy should be there, remove the other with another edit.`;
}

/**
 * When an edit's old text is not in the file: the file's real lines where the old text's first
 * line appears, so the model can copy them exactly.
 */
export function notFoundHint(fileText: string, oldText: string, maxLines = 30): string {
	const want = lines(oldText)
		.find((l) => l.trim() !== "")
		?.trim();
	if (!want) return "";
	const file = lines(fileText);
	const hits: number[] = [];
	file.forEach((l, i) => {
		if (l.trim() === want) hits.push(i + 1);
	});
	if (hits.length === 0)
		return `The first line of your oldText (\`${want.slice(0, 120)}\`) is not in the file either. Use grep or read to find the current text before editing again.`;
	const span = Math.min(maxLines, lines(oldText).length + 2);
	const shown = hits
		.slice(0, 2)
		.map(
			(h) =>
				`Lines ${Math.max(1, h - 1)}-${h - 1 + span}:\n\`\`\`\n${numbered(fileText, h - 1, h - 1 + span)}\n\`\`\``,
		);
	const more = hits.length > 2 ? `\n(${hits.length - 2} more places start with the same line.)` : "";
	return `Your oldText's first line appears in the file here. Copy the text exactly from these lines (without the line numbers):\n${shown.join("\n")}${more}`;
}

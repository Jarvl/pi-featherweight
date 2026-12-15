/** Hints for a failed `edit` call: where its old text really is. */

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

/**
 * When an edit's old text is not in the file: the file's real text where the old text's first
 * line appears, without line numbers, so the model can copy it exactly.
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
	const shown = hits.slice(0, 2).map((h) => {
		const from = Math.max(1, h - 1);
		const to = Math.min(file.length, h - 1 + span);
		return `Lines ${from}-${to}, exactly as they are in the file:\n\`\`\`\n${file.slice(from - 1, to).join("\n")}\n\`\`\``;
	});
	const more = hits.length > 2 ? `\n(${hits.length - 2} more places start with the same line.)` : "";
	const diff = firstDifference(file, hits[0] as number, oldText);
	return `${diff ?? "Your oldText's first line is in the file, but the text after it differs."} Copy oldText from here, keeping the indentation exactly:\n${shown.join("\n")}${more}`;
}

/**
 * The first line where the old text differs from the file, lined up from `start` (1-based) by
 * trimmed content, with both versions and the first differing character.
 */
export function firstDifference(file: readonly string[], start: number, oldText: string): string | undefined {
	const old = lines(oldText);
	const first = old.findIndex((l) => l.trim() !== "");
	if (first < 0) return undefined;
	let f = start - 1;
	for (let j = first; j < old.length; j++, f++) {
		const want = (old[j] ?? "").trim();
		const have = (file[f] ?? "").trim();
		if (want === have) continue;
		if (f >= file.length) return `Your oldText runs past the end of the file at its line ${j + 1}.`;
		let c = 0;
		while (c < want.length && want[c] === have[c]) c++;
		const at = (t: string) => (t.length > 160 ? `${t.slice(Math.max(0, c - 60), c + 60)}` : t);
		return `Your oldText differs from the file at line ${f + 1}, from character ${c + 1} of the trimmed line:\nfile:    ${at(have)}\noldText: ${at(want)}`;
	}
	return undefined;
}

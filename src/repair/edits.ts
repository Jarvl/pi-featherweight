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

export function duplicateWarning(path: string, d: Duplicate): RepairNote {
	const where = d.side === "after" ? "last" : "first";
	const next = d.side === "after" ? "right after it" : "right before it";
	return {
		headline: `Warning: the ${where} ${d.block.length} lines of your new text in ${path} (lines ${d.inEdit[0]}-${d.inEdit[1]}) are the same as the ${d.block.length} lines ${next} (lines ${d.neighbour[0]}-${d.neighbour[1]}), so they are probably duplicated now. If only one copy should be there, remove the other with another edit.`,
		excerpt: fenced(`The duplicated lines (lines ${d.inEdit[0]}-${d.inEdit[1]} of ${path}):`, d.block),
	};
}

/** One thing repair tells the model about an edit or write that went through. */
export interface RepairNote {
	/** One line that says what happened or what is wrong. */
	headline: string;
	/** Lines of the file that go with the headline, under a label that says which lines they are. */
	excerpt?: string;
}

/** An excerpt: a label, then the lines without numbers, so the model can copy from them. */
export const fenced = (label: string, block: readonly string[]) =>
	`${label}\n\`\`\`\n${block.join("\n")}\n\`\`\``;

/**
 * The text of several notes: every headline, then every excerpt. Tool results over their Budget
 * keep their start, so a cut takes excerpts before it takes a headline.
 */
export function formatNotes(notes: readonly RepairNote[]): string {
	const excerpts = notes.flatMap((n) => (n.excerpt ? [n.excerpt] : []));
	return [notes.map((n) => n.headline).join("\n"), ...excerpts].join("\n\n");
}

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

const indentOf = (l: string) => /^[ \t]*/.exec(l)?.[0] ?? "";

/**
 * Repairs an edit whose old text differs from the file only in indentation or trailing spaces,
 * which small models often get wrong (spaces for tabs, a level too deep). The old text is replaced
 * by the file's own lines when they match uniquely line by line with whitespace trimmed, and the
 * new text is re-indented the same way. Returns undefined when there is no unique match.
 */
export function repairIndentation(
	fileText: string,
	edit: EditPair,
): (EditPair & { from: number; to: number }) | undefined {
	if (fileText.includes(edit.oldText)) return undefined;
	let old = lines(edit.oldText);
	let lead = 0;
	let trail = 0;
	while (old.length && (old[0] ?? "").trim() === "") {
		old = old.slice(1);
		lead++;
	}
	while (old.length && (old.at(-1) ?? "").trim() === "") {
		old = old.slice(0, -1);
		trail++;
	}
	if (old.length === 0 || old.join("").trim().length < 8) return undefined;
	const file = lines(fileText);
	const want = old.map((l) => l.trim());
	const starts: number[] = [];
	for (let i = 0; i + want.length <= file.length; i++) {
		let ok = true;
		for (let j = 0; j < want.length && ok; j++) ok = (file[i + j] ?? "").trim() === want[j];
		if (ok) starts.push(i);
		if (starts.length > 1) return undefined;
	}
	const at = starts[0];
	if (at === undefined) return undefined;
	const matched = file.slice(at, at + want.length);

	// Map the old text's indentation to the file's, line by line.
	const map = new Map<string, string>();
	for (let j = 0; j < old.length; j++) {
		if ((old[j] ?? "").trim() === "") continue;
		const from = indentOf(old[j] ?? "");
		const to = indentOf(matched[j] ?? "");
		if (map.has(from) && map.get(from) !== to) return undefined;
		map.set(from, to);
	}
	// For indentation the old text never used, convert by units (for example 4 spaces to a tab).
	// One unit is the step between two mapped indentations, the shortest there is.
	const pairs = [...map].sort((x, y) => x[0].length - y[0].length);
	let unit: [old: string, file: string] | undefined;
	for (const [i, [shallow, shallowTo]] of pairs.entries())
		for (const [deep, deepTo] of pairs.slice(i + 1)) {
			if (!deep.startsWith(shallow) || !deepTo.startsWith(shallowTo) || deepTo === shallowTo) continue;
			const step = deep.slice(shallow.length);
			if (!unit || step.length < unit[0].length) unit = [step, deepTo.slice(shallowTo.length)];
		}
	// With one indentation mapped there is no step. If the old text's indentation and the file's
	// differ only by an offset, the model nests the way the file does and no unit is needed: that
	// is when one starts with the other and the old one is whole levels of the file. Otherwise the
	// old indentation is taken as the model's one level, and the file's as its conversion.
	const [onlyOld, onlyFile] = pairs.length === 1 && pairs[0] ? pairs[0] : ["", ""];
	const level = file
		.map(indentOf)
		.filter(Boolean)
		.sort((x, y) => x.length - y.length)[0];
	const offsetOnly =
		(onlyFile.startsWith(onlyOld) || onlyOld.startsWith(onlyFile)) &&
		(!level || onlyOld.length % level.length === 0);
	if (onlyOld && onlyFile && !offsetOnly) unit = [onlyOld, onlyFile];
	const reindent = (l: string) => {
		if (l.trim() === "") return l;
		const ind = indentOf(l);
		const mapped = map.get(ind);
		if (mapped !== undefined) return mapped + l.slice(ind.length);
		// Count units from the deepest mapped indentation this one extends, so the line keeps the
		// offset of the matched block; from nothing when it extends none.
		const [from, to] = pairs.filter(([k]) => ind.startsWith(k)).at(-1) ?? ["", ""];
		const extra = ind.slice(from.length);
		const rest = l.slice(ind.length);
		if (!unit) return to + extra + rest;
		const units = extra.length / unit[0].length;
		if (Number.isInteger(units) && extra === unit[0].repeat(units)) return to + unit[1].repeat(units) + rest;
		return l;
	};
	// Blank lines dropped around the old text are dropped around the new text too.
	let next = lines(edit.newText);
	for (let k = 0; k < lead && next.length && (next[0] ?? "").trim() === ""; k++) next = next.slice(1);
	for (let k = 0; k < trail && next.length && (next.at(-1) ?? "").trim() === ""; k++)
		next = next.slice(0, -1);
	const newText = next.map(reindent).join("\n");
	return { oldText: matched.join("\n"), newText, from: at + 1, to: at + want.length };
}

/**
 * Remembers which parts of files the model has not seen after a capped read, so the tail anchor
 * can remind it. A range clears once a later read reaches it or the model searches the file.
 */

import nodePath from "node:path";

/** The path functions the tracker uses; tests pass `path.win32` to check Windows behaviour. */
export type PathImpl = Pick<typeof nodePath, "resolve" | "sep" | "basename">;

export interface UnreadRange {
	/** The path as the model wrote it. */
	path: string;
	from: number;
	to: number;
}

export class UnreadTracker {
	private ranges = new Map<string, UnreadRange>();

	constructor(
		private readonly maxShown = 3,
		private readonly paths: PathImpl = nodePath,
	) {}

	clear(): void {
		this.ranges.clear();
	}

	/** One key per file: resolved against the working folder, and case-insensitive on Windows. */
	private key(path: string, cwd: string): string {
		const full = this.paths.resolve(cwd, path);
		return this.paths.sep === "\\" ? full.toLowerCase() : full;
	}

	/** Records that lines from..to of a file were not shown. */
	markUnread(path: string, cwd: string, from: number, to: number): void {
		if (to < from) return;
		this.ranges.set(this.key(path, cwd), { path, from, to });
	}

	/** A read showed lines start..end of a file: anything it covered is no longer unread. */
	markRead(path: string, cwd: string, start: number, end: number): void {
		const k = this.key(path, cwd);
		const r = this.ranges.get(k);
		if (!r) return;
		if (start <= r.from && end >= r.from) r.from = end + 1;
		if (r.from > r.to) this.ranges.delete(k);
	}

	/** A search touched these paths or file names: their unread ranges no longer need a reminder. */
	markSearched(targets: { path?: string; text?: string }, cwd: string): void {
		for (const [k, r] of [...this.ranges.entries()]) {
			const p = targets.path ? this.key(targets.path, cwd) : undefined;
			const inPath =
				p !== undefined &&
				(p === k || k.startsWith(p.endsWith(this.paths.sep) ? p : `${p}${this.paths.sep}`));
			const named = targets.text?.includes(this.paths.basename(r.path)) ?? false;
			if (inPath || named) this.ranges.delete(k);
		}
	}

	/** Most recent ranges first, at most `maxShown`. */
	list(): UnreadRange[] {
		return [...this.ranges.values()].reverse().slice(0, this.maxShown);
	}
}

const fmt = (n: number) => n.toLocaleString("en-US");

/** The anchor line, or undefined when nothing is unread. */
export function unreadLine(ranges: readonly UnreadRange[]): string | undefined {
	if (ranges.length === 0) return undefined;
	const items = ranges.map((r) => `${r.path} lines ${fmt(r.from)}-${fmt(r.to)}`).join("; ");
	return `Unread: ${items}. Grep or read these before answering from them.`;
}

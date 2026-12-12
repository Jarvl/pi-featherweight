/**
 * Caps: one tool result may use at most `toolOutputFraction` of the window, and project
 * instruction files at most `contextFilesFraction` together.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { charsForTokens, type MakeCounter, tokenBudget, tokensForChars } from "../budget/index.ts";
import type { EventBus } from "../events.ts";
import type { Settings } from "../settings.ts";
import {
	type CappedText,
	capContextFiles,
	capContextFilesTokens,
	capHead,
	capTail,
	fitTokens,
	outputNote,
	readNote,
	tailNote,
} from "./cap.ts";
import { buildFileMap } from "./filemap.ts";
import { UnreadTracker } from "./unread.ts";

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "unknown";

/** Tools whose output ends with what matters most. */
const TAIL_TOOLS = new Set(["bash", "powershell"]);

/** Shell commands that search or slice files. */
const SEARCH_COMMAND = /\b(grep|rg|findstr|select-string|sls|sed|awk|head|tail|get-content)\b/i;

/** Files bigger than this are not read from disk for a map; the capped output is used instead. */
const MAX_MAP_BYTES = 20 * 1024 * 1024;

const positiveInt = (v: unknown) => {
	const n = Number(v);
	return Number.isInteger(n) && n > 0 ? n : undefined;
};

const fmt = (n: number) => n.toLocaleString("en-US");

function partialWarning(path: string, start: number, end: number, to: number, fileLines?: number): string {
	const size = fileLines !== undefined ? ` (the file has ${fmt(fileLines)} lines)` : "";
	const missing = to > end ? ` Lines ${fmt(end + 1)}-${fmt(to)} were not shown.` : "";
	return `[Partial read: showing lines ${fmt(start)}-${fmt(end)} of ${path}${size}.${missing} Grep the file or read from offset ${end + 1} before answering from the part not shown.]`;
}

const withNote = (c: CappedText, note: string, tail: boolean) =>
	tail ? `${note}\n${c.text}` : `${c.text}\n${note}`;

export interface CapsOptions {
	/** Builds the token counter for a model; tests replace it. */
	counter?: MakeCounter;
	/** Shared with the tail anchor, which lists what is still unread. */
	unread?: UnreadTracker;
}

export function registerCaps(
	pi: ExtensionAPI,
	settings: Settings,
	bus?: EventBus,
	opts: CapsOptions = {},
): void {
	const cfg = settings.caps;
	if (!cfg.enabled) return;
	let session = "unknown";
	const unread = opts.unread ?? new UnreadTracker();

	pi.on("session_start", (_event, ctx) => {
		session = ctx.sessionManager.getSessionId();
		unread.clear();
	});

	pi.on("tool_result", async (event, ctx) => {
		const cwd = ctx.cwd ?? process.cwd();
		const input = (event.input ?? {}) as Record<string, unknown>;
		const isRead = event.toolName === "read" && typeof input.path === "string" && input.path !== "";
		const readPath = isRead ? (input.path as string) : "";
		const offset = positiveInt(input.offset);
		const limit = positiveInt(input.limit);
		if (!event.isError) noteSearch(event.toolName, input, cwd);

		const budget = tokenBudget(settings, ctx, opts);
		const maxTokens = budget.tokens(cfg.toolOutputFraction);
		const texts = event.content.filter((p) => p.type === "text");
		const full = texts.map((p) => (p as { text: string }).text).join("\n");
		// A token is at least one character, so shorter text always fits and is never counted.
		if (full.length <= maxTokens) {
			if (isRead && !event.isError) noteRead(readPath, cwd, offset ?? 1, full);
			return undefined;
		}

		// Errors and pi's pointer to the full log are at the end of bash output, so keep the end.
		const tail = TAIL_TOOLS.has(event.toolName);
		const cut = tail ? capTail : capHead;
		// Count real tokens with llama.cpp; if that fails, fall back to 4 characters per token.
		const fit = await fitTokens(full, maxTokens, budget.count, cut);
		const capped = fit ? fit.capped : cut(full, charsForTokens(maxTokens));
		if (!capped) {
			if (isRead && !event.isError) noteRead(readPath, cwd, offset ?? 1, full);
			return undefined;
		}
		const images = event.content.filter((p) => p.type !== "text");
		// With a real count, sizes follow this text's own characters per token; otherwise the estimate.
		const charsPerToken = fit ? full.length / Math.max(1, fit.fromTokens) : undefined;
		const report = (toChars: number, toTokens?: number) =>
			bus?.emit("cap", {
				tool: event.toolName,
				fromChars: full.length,
				toChars,
				fromTokens: fit?.fromTokens,
				toTokens,
			});

		// A whole-file read that is too big becomes a map of the file, steering the model to grep.
		const fileText = isRead ? readFile(readPath, cwd) : undefined;
		if (isRead && offset === undefined && limit === undefined && fileText !== undefined && cfg.fileMap) {
			const map = buildFileMap({
				path: readPath,
				text: fileText,
				tokens: charsPerToken ? Math.round(fileText.length / charsPerToken) : tokensForChars(fileText.length),
				capTokens: maxTokens,
				maxChars: charsPerToken
					? Math.floor(maxTokens * charsPerToken * 0.5)
					: charsForTokens(maxTokens * 0.5),
			});
			unread.markUnread(readPath, cwd, map.shownTo + 1, map.totalLines);
			report(map.text.length);
			return { content: [{ type: "text" as const, text: map.text }, ...images] };
		}

		let text: string;
		if (isRead) {
			// A partial read warns at the top and points back to the file itself.
			const start = offset ?? 1;
			const end = start + Math.max(capped.keptLines, 1) - 1;
			const fileLines = fileText?.split("\n").length;
			const wanted = limit !== undefined ? start + limit - 1 : (fileLines ?? capped.totalLines + start - 1);
			const to = fileLines !== undefined ? Math.min(wanted, fileLines) : wanted;
			const warning = partialWarning(readPath, start, end, to, fileLines);
			text = `${warning}\n${capped.text}\n${readNote(capped, readPath, start)}`;
			// The warning and note can cost more than the cut saves; then the read stays whole.
			if (text.length >= full.length) {
				if (!event.isError) noteRead(readPath, cwd, start, full);
				return undefined;
			}
			unread.markRead(readPath, cwd, start, end);
			unread.markUnread(readPath, cwd, end + 1, to);
		} else {
			const savedPath = savedPathFor(event.toolCallId);
			const withPointer = (to: string | undefined) =>
				withNote(capped, tail ? tailNote(capped, to) : outputNote(capped, to), tail);
			text = withPointer(savedPath);
			// The note can cost more than the cut saves; then the result stays whole and nothing is saved.
			if (text.length >= full.length) return undefined;
			if (!saveFull(savedPath, full)) text = withPointer(undefined);
		}
		report(capped.text.length, fit?.toTokens);
		return { content: [{ type: "text" as const, text }, ...images] };
	});

	/** Records the lines a read showed, from pi's own range note when it truncated. */
	function noteRead(path: string, cwd: string, start: number, text: string) {
		const shown = /\[Showing lines (\d+)-(\d+) of \d+/.exec(text);
		if (shown) unread.markRead(path, cwd, Number(shown[1]), Number(shown[2]));
		else unread.markRead(path, cwd, start, start + text.split("\n").length - 1);
	}

	/** A grep, find or search command over a file counts as having looked at it. */
	function noteSearch(tool: string, input: Record<string, unknown>, cwd: string) {
		if (tool === "grep") {
			unread.markSearched({ path: typeof input.path === "string" ? input.path : cwd }, cwd);
		} else if (
			TAIL_TOOLS.has(tool) &&
			typeof input.command === "string" &&
			SEARCH_COMMAND.test(input.command)
		) {
			unread.markSearched({ text: input.command }, cwd);
		}
	}

	function readFile(path: string, cwd: string): string | undefined {
		try {
			const p = path.startsWith("~") ? join(homedir(), path.slice(1)) : resolve(cwd, path);
			if (statSync(p).size > MAX_MAP_BYTES) return undefined;
			return readFileSync(p, "utf8").replace(/\r\n/g, "\n");
		} catch {
			return undefined;
		}
	}

	/** Where the Saved output of a tool call goes. */
	const savedPathFor = (toolCallId: string) =>
		join(settings.masking.outputsDir, safeName(session), `${safeName(toolCallId)}.full.txt`);

	/** Writes the Saved output; false when it could not be written. */
	function saveFull(savedPath: string, full: string): boolean {
		try {
			if (!existsSync(savedPath)) {
				mkdirSync(dirname(savedPath), { recursive: true });
				writeFileSync(savedPath, full, "utf8");
			}
			return true;
		} catch {
			return false;
		}
	}

	pi.on("before_agent_start", async (event, ctx) => {
		const files = event.systemPromptOptions.contextFiles;
		if (files.length === 0) return undefined;
		const budget = tokenBudget(settings, ctx, opts);
		const maxTokens = budget.tokens(cfg.contextFilesFraction);
		const chars = files.reduce((n, f) => n + f.content.length, 0);
		if (chars <= maxTokens) return undefined;
		const result =
			(await capContextFilesTokens(files, maxTokens, budget.count)) ??
			capContextFiles(files, charsForTokens(maxTokens));
		if (result.cut === 0) return undefined;
		// Collections are mutable; pi rebuilds the prompt sections from them.
		files.splice(0, files.length, ...result.files);
		return undefined;
	});
}

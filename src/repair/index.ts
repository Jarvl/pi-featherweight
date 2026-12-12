/**
 * Tool-call repair and the loop guard.
 *
 * - Edit checks: warn when an edit duplicates neighbouring lines; parse the file after edit and
 *   write, and undo a change that leaves a syntax error the file did not have.
 * - Hints on errors: edit text not found, unknown or switched-off tools, arguments the schema
 *   rejects. pi reports the last two without calling `tool_result`, so they are added in
 *   `message_end`.
 * - Loop guard: a last resort that stops the run when the same call, with the same arguments,
 *   comes `stopAt` times in a row. Repeats before that run normally.
 */

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EventBus, RepairKind } from "../events.ts";
import type { Settings } from "../settings.ts";
import {
	duplicateWarning,
	editsOf,
	fenced,
	findDuplicate,
	formatNotes,
	notFoundHint,
	type RepairNote,
	repairIndentation,
} from "./edits.ts";
import { missingPathHint, noChangeHint, schemaHint, unknownToolHint } from "./hints.ts";
import { checkSyntax, type SyntaxChecker } from "./syntax.ts";

export interface RepairOptions {
	syntax?: SyntaxChecker;
}

const FILE_TOOLS = new Set(["edit", "write"]);
const MAX_FILE = 1_000_000;

type Text = { type: "text"; text: string };
const textOf = (content: unknown): string =>
	Array.isArray(content)
		? (content as { type?: string; text?: string }[])
				.filter((p) => p?.type === "text")
				.map((p) => p.text ?? "")
				.join("\n")
		: typeof content === "string"
			? content
			: "";

function pathOf(input: Record<string, unknown>, cwd: string): string | undefined {
	const raw =
		typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : "";
	if (!raw) return undefined;
	const p = raw.startsWith("@") ? raw.slice(1) : raw;
	return isAbsolute(p) ? p : resolve(cwd, p);
}

function readSmall(path: string): string | undefined {
	try {
		if (!existsSync(path) || statSync(path).size > MAX_FILE) return undefined;
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

export function registerRepair(
	pi: ExtensionAPI,
	settings: Settings,
	bus?: EventBus,
	opts: RepairOptions = {},
): void {
	const cfg = settings.repair;
	if (!cfg.enabled) return;
	const syntax = opts.syntax ?? checkSyntax;
	const report = (kind: RepairKind, tool: string) => bus?.emit("repair", { kind, tool });
	// File contents before each edit or write, by tool call id.
	const before = new Map<string, string | undefined>();

	// Notes for the result of a call whose arguments were repaired, by tool call id.
	const repaired = new Map<string, string>();

	pi.on("tool_call", (event, ctx) => {
		if (!FILE_TOOLS.has(event.toolName)) return undefined;
		const input = event.input as Record<string, unknown>;
		const path = pathOf(input, ctx.cwd);
		if (!path) return undefined;
		const file = readSmall(path);
		if (cfg.syntaxCheck || cfg.duplicateCheck) before.set(event.toolCallId, file);
		if (!cfg.fixIndentation || event.toolName !== "edit" || file === undefined || !Array.isArray(input.edits))
			return undefined;
		// pi lets tool_call handlers fix arguments in place.
		const fixed: string[] = [];
		for (const e of input.edits as Record<string, unknown>[]) {
			if (typeof e?.oldText !== "string" || typeof e?.newText !== "string") continue;
			const r = repairIndentation(file, { oldText: e.oldText, newText: e.newText });
			if (!r) continue;
			e.oldText = r.oldText;
			e.newText = r.newText;
			fixed.push(`${r.from}-${r.to}`);
		}
		if (fixed.length) {
			report("indent_fixed", event.toolName);
			repaired.set(
				event.toolCallId,
				`Note: your oldText did not match the file's indentation exactly, so it was matched to lines ${fixed.join(", ")} and your newText was re-indented to match. Copy indentation exactly from the file next time.`,
			);
		}
		return undefined;
	});

	pi.on("tool_result", async (event, ctx) => {
		if (cfg.hints && event.isError && event.toolName === "read") {
			const input = (event.input ?? {}) as Record<string, unknown>;
			const path = pathOf(input, ctx.cwd);
			if (!path || !/ENOENT|no such file/i.test(textOf(event.content))) return undefined;
			const hint = missingPathHint(ctx.cwd, path);
			if (!hint) return undefined;
			report("path_hint", event.toolName);
			return { content: [...event.content, { type: "text", text: hint } as Text] };
		}
		if (!FILE_TOOLS.has(event.toolName)) return undefined;
		const had = before.get(event.toolCallId);
		before.delete(event.toolCallId);
		const fixNote = repaired.get(event.toolCallId);
		repaired.delete(event.toolCallId);
		const input = (event.input ?? {}) as Record<string, unknown>;
		const path = pathOf(input, ctx.cwd);
		if (!path) return undefined;
		const shown = typeof input.path === "string" ? input.path : path;
		const append = (text: string, isError?: boolean) => ({
			content: [...event.content, { type: "text", text } as Text],
			...(isError !== undefined ? { isError } : {}),
		});

		if (event.isError) {
			if (!cfg.hints || event.toolName !== "edit") return undefined;
			if (/^No changes made to /.test(textOf(event.content).trim())) {
				const file = readSmall(path);
				if (file === undefined) return undefined;
				report("edit_hint", event.toolName);
				return append(noChangeHint(file, editsOf(input)));
			}
			const m = /Could not find (?:edits\[(\d+)\]|the exact text)/.exec(textOf(event.content));
			if (!m) return undefined;
			const edit = editsOf(input)[m[1] === undefined ? 0 : Number(m[1])];
			const file = readSmall(path);
			if (!edit || file === undefined) return undefined;
			const hint = notFoundHint(file, edit.oldText);
			if (!hint) return undefined;
			report("edit_hint", event.toolName);
			return append(hint);
		}

		const now = readSmall(path);
		if (now === undefined) return undefined;
		const notes: RepairNote[] = [];

		if (cfg.syntaxCheck) {
			const after = await syntax(path, now, ctx.cwd);
			if (after && !after.ok) {
				const wasOk = had !== undefined ? (await syntax(path, had, ctx.cwd))?.ok === true : false;
				const where = after.line ? ` at line ${after.line}` : "";
				const message = after.message.replace(/[.\s]+$/, "");
				// Unnumbered, so the model can copy from it without line numbers ending up in an edit.
				const all = now.split("\n");
				const a = after.line ? Math.max(1, after.line - 3) : 0;
				const b = after.line ? Math.min(all.length, after.line + 3) : 0;
				const lines = after.line
					? ` (lines ${a}-${b} shown)\n\`\`\`\n${all.slice(a - 1, b).join("\n")}\n\`\`\``
					: "";
				if (wasOk && cfg.revertBrokenEdits && had !== undefined) {
					try {
						writeFileSync(path, had, "utf8");
						report("reverted", event.toolName);
						return {
							content: [
								{
									type: "text",
									text: `Undone: this ${event.toolName} left ${shown} with a syntax error, so the file was put back the way it was before the call.\n${message}${where} of the result:${lines}\nMake the change again so the file stays valid; if it needs several edits, put them in one edit call.`,
								} as Text,
							],
							isError: true,
						};
					} catch {
						// Could not restore; fall through to a warning.
					}
				}
				report("syntax_warning", event.toolName);
				notes.push({
					headline: `Warning: ${shown} now has a syntax error: ${message}${where}.`,
					excerpt: after.line
						? fenced(`Lines ${a}-${b} of ${shown}, around the syntax error:`, all.slice(a - 1, b))
						: undefined,
				});
			}
		}

		if (cfg.duplicateCheck && event.toolName === "edit") {
			for (const edit of editsOf(input)) {
				const d = findDuplicate(now, edit);
				if (!d) continue;
				report("duplicate", event.toolName);
				notes.push(duplicateWarning(shown, d));
			}
		}
		if (fixNote) notes.unshift({ headline: fixNote });
		return notes.length ? append(formatNotes(notes)) : undefined;
	});

	if (!cfg.hints) return;
	pi.on("message_end", (event) => {
		const m = event.message as { role?: string; isError?: boolean; content?: unknown; toolName?: string };
		if (m.role !== "toolResult" || !m.isError) return undefined;
		const text = textOf(m.content);
		let hint: string | undefined;
		let kind: RepairKind | undefined;
		const unknown = /^Tool (\S+) not found$/.exec(text.trim());
		if (unknown?.[1]) {
			hint = unknownToolHint(unknown[1], pi.getAllTools(), pi.getActiveTools());
			kind = "tool_hint";
		}
		const invalid = /^Validation failed for tool "([^"]+)"/.exec(text);
		if (invalid?.[1]) {
			const tool = pi.getAllTools().find((t) => t.name === invalid[1]);
			if (tool) {
				hint = schemaHint(tool);
				kind = "schema_hint";
			}
		}
		if (!hint || !kind) return undefined;
		report(kind, m.toolName ?? unknown?.[1] ?? "");
		const content = Array.isArray(m.content) ? m.content : [{ type: "text", text }];
		return {
			message: { ...(event.message as object), content: [...content, { type: "text", text: hint }] } as never,
		};
	});
}

/** JSON with sorted keys, so the same arguments in another order count as the same call. */
export function stableKey(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.keys(value as object)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${stableKey((value as Record<string, unknown>)[k])}`)
			.join(",")}}`;
	return JSON.stringify(value) ?? "null";
}

export function registerLoopGuard(pi: ExtensionAPI, settings: Settings, bus?: EventBus): void {
	const cfg = settings.loopGuard;
	if (!cfg.enabled) return;
	// Every call runs and the model sees its real result (a file or the system may have changed
	// since). Only a runaway loop is stopped: the same call, same arguments, stopAt times in a row.
	let last = "";
	let streak = 0;
	const reset = () => {
		last = "";
		streak = 0;
	};
	pi.on("session_start", reset);
	pi.on("before_agent_start", reset);

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName === "plan") return undefined;
		const key = `${event.toolName}:${stableKey(event.input)}`;
		streak = key === last ? streak + 1 : 1;
		last = key;
		if (streak < cfg.stopAt) return undefined;
		bus?.emit("repair", { kind: "loop_stop", tool: event.toolName });
		if (ctx.hasUI)
			ctx.ui.notify(
				`[featherweight] Stopped: the model made the same ${event.toolName} call ${streak} times in a row.`,
				"warning",
			);
		return {
			block: true,
			reason: `Stopped: this is the ${streak}th identical ${event.toolName} call in a row. The run is stopping; tell the user where you are stuck.`,
			terminate: true,
		};
	});
}

/**
 * Hints on tool errors, and the loop guard. Neither changes a tool: an `edit` or `write` runs and
 * returns exactly as pi runs it (ADR 0004).
 *
 * - Hints on errors: edit text not found, unknown or switched-off tools, arguments the schema
 *   rejects. pi reports the last two without calling `tool_result`, so they are added in
 *   `message_end`.
 * - Loop guard: a last resort that stops the run when the same call, with the same arguments,
 *   comes `stopAt` times in a row. Repeats before that run normally.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EventBus, RepairKind } from "../events.ts";
import type { Settings } from "../settings.ts";
import { PLAN_TOOL_NAME, textOf } from "../transcript.ts";
import { editsOf, notFoundHint } from "./edits.ts";
import { missingPathHint, noChangeHint, schemaHint, unknownToolHint } from "./hints.ts";

const MAX_FILE = 1_000_000;

type Text = { type: "text"; text: string };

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

export function registerRepair(pi: ExtensionAPI, settings: Settings, bus?: EventBus): void {
	const cfg = settings.repair;
	if (!cfg.enabled || !cfg.hints) return;
	const report = (kind: RepairKind, tool: string) => bus?.emit("repair", { kind, tool });

	pi.on("tool_result", (event, ctx) => {
		if (!event.isError) return undefined;
		const input = (event.input ?? {}) as Record<string, unknown>;
		const path = pathOf(input, ctx.cwd);
		if (!path) return undefined;
		const append = (text: string) => ({ content: [...event.content, { type: "text", text } as Text] });

		if (event.toolName === "read") {
			if (!/ENOENT|no such file/i.test(textOf(event.content))) return undefined;
			const hint = missingPathHint(ctx.cwd, path);
			if (!hint) return undefined;
			report("path_hint", event.toolName);
			return append(hint);
		}
		if (event.toolName !== "edit") return undefined;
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
	});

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
		if (event.toolName === PLAN_TOOL_NAME) return undefined;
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

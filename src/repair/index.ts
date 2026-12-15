/**
 * Notes on pi's own errors where no tool ran, and the loop guard. Neither changes a tool: a
 * Built-in tool runs and returns exactly as pi runs it, errors included (ADR 0004).
 *
 * - Notes on errors: unknown or switched-off tools, and arguments the schema rejects. pi reports
 *   both without calling `tool_result`, so they are added in `message_end`.
 * - Loop guard: a last resort that stops the run when the same call, with the same arguments,
 *   comes `stopAt` times in a row. Repeats before that run normally.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EventBus, RepairKind } from "../events.ts";
import type { Settings } from "../settings.ts";
import { PLAN_TOOL_NAME, textOf } from "../transcript.ts";
import { schemaHint, unknownToolHint } from "./hints.ts";

export function registerRepair(pi: ExtensionAPI, settings: Settings, bus?: EventBus): void {
	const cfg = settings.repair;
	if (!cfg.enabled || !cfg.hints) return;
	const report = (kind: RepairKind, tool: string) => bus?.emit("repair", { kind, tool });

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

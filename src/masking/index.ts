/**
 * Observation masking module. Rewrites each request's messages in the `context` hook; pi's
 * session file keeps every output whole, so /tree and resume are unaffected.
 */

import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { tokenBudget } from "../budget/index.ts";
import type { EventBus } from "../events.ts";
import { contextTokens } from "../fill.ts";
import type { Settings } from "../settings.ts";
import { CATALOG_TOOL_NAME } from "../tools/catalog.ts";
import { turnCount } from "../transcript.ts";
import { maskMessages, planBoundary, savingsByTurn } from "./mask.ts";
import { keepTurnsFor, MaskState } from "./state.ts";

export { keepTurnsFor } from "./state.ts";

/** Keep ids usable as file names on every OS. */
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "unknown";

/** Deletes session output folders not modified within `days` days. */
export function pruneOutputs(dir: string, days: number, now = Date.now()): void {
	if (days <= 0 || !existsSync(dir)) return;
	const cutoff = now - days * 86_400_000;
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		try {
			if (statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
		} catch {
			// Ignore files that vanish or can't be read.
		}
	}
}

export function registerMasking(
	pi: ExtensionAPI,
	settings: Settings,
	bus: EventBus,
	state: MaskState = new MaskState(),
): void {
	const cfg = settings.masking;
	if (!cfg.enabled) return;

	let session = "unknown";
	let lastReported = 0;
	const keepTools = new Set([CATALOG_TOOL_NAME]);

	const save = (toolCallId: string, text: string): string | undefined => {
		const dir = join(cfg.outputsDir, safeName(session));
		const path = join(dir, `${safeName(toolCallId)}.txt`);
		try {
			if (!existsSync(path)) {
				mkdirSync(dir, { recursive: true });
				writeFileSync(path, text, "utf8");
			}
			return path;
		} catch {
			// Without a saved copy the placeholder simply omits the path.
			return undefined;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		session = ctx.sessionManager.getSessionId();
		lastReported = 0;
		state.reset();
		try {
			pruneOutputs(cfg.outputsDir, cfg.retentionDays);
		} catch {
			// Pruning is housekeeping; never block a session on it.
		}
	});

	// A handoff replaces the old turns, so the boundary starts over.
	pi.on("session_compact", () => {
		state.reset();
		lastReported = 0;
	});

	pi.on("context", (event, ctx) => {
		const keepTurns = keepTurnsFor(settings, ctx.model?.id);
		const opts = {
			keepTurns,
			batchTurns: cfg.batchTurns,
			minChars: cfg.minChars,
			keepTools,
			stripThinking: cfg.stripThinking,
		};
		const turns = turnCount(event.messages);
		// A shorter context than the boundary means a compaction this hook did not see.
		if (turns < state.boundary) state.reset();
		state.turns = turns;
		let reason: "fill" | "turns" = "turns";
		if (cfg.trigger === "fill") {
			reason = "fill";
			const tokens = contextTokens(event.messages);
			if (state.due(settings, ctx.model, turns, tokens)) {
				state.boundary = planBoundary({
					current: state.boundary,
					assistantTurns: turns,
					keepTurns,
					tokens,
					window: tokenBudget(settings, ctx).window,
					start: cfg.startFraction,
					target: cfg.targetFraction,
					savings: savingsByTurn(event.messages, opts),
				});
				state.movedAt = turns;
			}
		}
		const result = maskMessages(
			event.messages,
			cfg.trigger === "fill" ? { ...opts, boundary: state.boundary } : opts,
			save,
		);
		if (cfg.trigger !== "fill") state.boundary = result.boundary;
		// After a compaction the context is shorter and the boundary starts over.
		if (result.boundary < lastReported) lastReported = 0;
		if (result.boundary > lastReported) {
			lastReported = result.boundary;
			bus.emit("mask", {
				boundary: result.boundary,
				hidden: result.hidden.length,
				savedChars: result.hidden.reduce((n, h) => n + h.savedChars, 0),
				thinkingChars: result.thinkingChars,
				reason,
			});
		}
		return result.changed ? { messages: result.messages } : undefined;
	});
}

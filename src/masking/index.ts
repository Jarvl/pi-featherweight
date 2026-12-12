/**
 * Observation masking module. Rewrites each request's messages in the `context` hook; pi's
 * session file keeps every output whole, so /tree and resume are unaffected.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { tokenBudget, tokensForChars } from "../budget/index.ts";
import type { EventBus } from "../events.ts";
import { contextTokens } from "../fill.ts";
import { type OutputStore, registerOutputs } from "../outputs/index.ts";
import type { Settings } from "../settings.ts";
import { CATALOG_TOOL_NAME } from "../tools/catalog.ts";
import { turnCount } from "../transcript.ts";
import { maskMessages, planBoundary, savingsByTurn } from "./mask.ts";
import { keepTurnsFor, MaskState } from "./state.ts";

export { keepTurnsFor } from "./state.ts";

export function registerMasking(
	pi: ExtensionAPI,
	settings: Settings,
	bus: EventBus,
	state: MaskState = new MaskState(),
	outputs?: OutputStore,
): void {
	const cfg = settings.masking;
	if (!cfg.enabled) return;

	const store = outputs ?? registerOutputs(pi, settings);
	let lastReported = 0;
	const keepTools = new Set([CATALOG_TOOL_NAME]);

	// Without a saved copy the Placeholder simply omits the path.
	const save = (toolCallId: string, text: string) => store.save({ kind: "sent", toolCallId }, text);

	pi.on("session_start", () => {
		lastReported = 0;
		state.reset();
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
				saved: tokensForChars(result.hidden.reduce((n, h) => n + h.savedChars, result.thinkingChars)),
				thinking: result.thinkingChars ? tokensForChars(result.thinkingChars) : undefined,
				reason,
			});
		}
		return result.changed ? { messages: result.messages } : undefined;
	});
}

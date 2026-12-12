/**
 * The Masking step of the Request rewrite (see `../request/index.ts`). It changes only what is
 * sent: pi's session file keeps every output whole, so /tree and resume are unaffected.
 */

import { type BudgetContext, tokenBudget, tokensForChars } from "../budget/index.ts";
import type { EventBus } from "../events.ts";
import { contextTokens, type MessageLike } from "../fill.ts";
import type { OutputStore } from "../outputs/index.ts";
import { type Settings, settingsForModel } from "../settings.ts";
import { CATALOG_TOOL_NAME } from "../tools/catalog.ts";
import type { Message } from "../transcript.ts";
import { maskBoundary, maskMessages, planBoundary, savingsByTurn } from "./mask.ts";

/** Turns kept whole for the active model. */
function keepTurnsFor(settings: Settings, modelId: string | undefined): number {
	return settingsForModel(settings, modelId).keepTurns ?? settings.masking.keepTurns;
}

/** The reply that ended a Turn and the results of its tool calls, as pi's `turn_end` carries them. */
export interface EndedTurn {
	message?: unknown;
	toolResults?: readonly unknown[];
}

export interface Masking {
	/** The Masking boundary: tool results of Turns before this index are replaced. */
	readonly boundary: number;
	/** Starts over, as at the start of a session or after a Handoff. */
	reset(): void;
	/**
	 * A copy of `messages` with the results of older Turns replaced by Placeholders, or undefined
	 * when nothing changes. Moves the Masking boundary when a Masking batch is due and reports
	 * each Masking batch once.
	 */
	apply<M extends Message>(messages: readonly M[], turns: number, ctx: BudgetContext): M[] | undefined;
	/**
	 * Whether `apply` will start a Masking batch on the Request after `ended`, given that the
	 * latest Request held `turns` Turns.
	 */
	willStartBatch(turns: number, ended: EndedTurn, ctx: BudgetContext): boolean;
}

export function createMasking(settings: Settings, bus: EventBus, store: OutputStore): Masking {
	const cfg = settings.masking;
	const keepTools = new Set([CATALOG_TOOL_NAME]);
	let boundary = 0;
	/** Turns in the Request when the Masking boundary last moved (fill trigger). */
	let movedAt = -1;
	/** The Masking boundary of the last Masking batch reported. */
	let reported = 0;

	// Without a saved copy the Placeholder simply omits the path.
	const save = (toolCallId: string, text: string) => store.save({ kind: "sent", toolCallId }, text);

	/**
	 * Whether a fill-based Masking batch is due for a Request with `turns` Turns that holds about `tokens`
	 * tokens. Usage recorded before the last move still counts the replaced text, so the Masking boundary
	 * moves at most once per new reply.
	 */
	const due = (ctx: BudgetContext, turns: number, tokens: number): boolean => {
		if (turns <= movedAt) return false;
		const max = turns - Math.max(0, keepTurnsFor(settings, ctx.model?.id));
		return max > boundary && tokens >= cfg.startFraction * tokenBudget(settings, ctx).window;
	};

	return {
		get boundary() {
			return boundary;
		},
		reset() {
			boundary = 0;
			movedAt = -1;
			reported = 0;
		},
		apply(messages, turns, ctx) {
			const keepTurns = keepTurnsFor(settings, ctx.model?.id);
			const opts = {
				keepTurns,
				batchTurns: cfg.batchTurns,
				minChars: cfg.minChars,
				keepTools,
				stripThinking: cfg.stripThinking,
			};
			const fill = cfg.trigger === "fill";
			if (fill) {
				const tokens = contextTokens(messages);
				if (due(ctx, turns, tokens)) {
					boundary = planBoundary({
						current: boundary,
						assistantTurns: turns,
						keepTurns,
						tokens,
						window: tokenBudget(settings, ctx).window,
						start: cfg.startFraction,
						target: cfg.targetFraction,
						savings: savingsByTurn(messages, opts),
					});
					movedAt = turns;
				}
			}
			const result = maskMessages(messages, fill ? { ...opts, boundary } : opts, save);
			if (!fill) boundary = result.boundary;
			// A Masking boundary that moved back (a model with a larger keepTurns) is reported afresh.
			if (result.boundary < reported) reported = 0;
			if (result.boundary > reported) {
				reported = result.boundary;
				bus.emit("mask", {
					boundary: result.boundary,
					hidden: result.hidden.length,
					saved: tokensForChars(result.hidden.reduce((n, h) => n + h.savedChars, result.thinkingChars)),
					thinking: result.thinkingChars ? tokensForChars(result.thinkingChars) : undefined,
					reason: fill ? "fill" : "turns",
				});
			}
			return result.changed ? result.messages : undefined;
		},
		willStartBatch(turns, ended, ctx) {
			const next = turns + 1;
			if (cfg.trigger === "fill") {
				// The next Request ends with this reply and its tool results.
				const tail = [ended.message, ...(ended.toolResults ?? [])].filter(Boolean) as MessageLike[];
				return due(ctx, next, contextTokens(tail));
			}
			const keep = keepTurnsFor(settings, ctx.model?.id);
			return maskBoundary(next, keep, cfg.batchTurns) > maskBoundary(turns, keep, cfg.batchTurns);
		},
	};
}

/**
 * The Masking step of the Request rewrite (see `../request/index.ts`). It changes only what is
 * sent: pi's session file keeps every output whole, so /tree and resume are unaffected.
 */

import { type BudgetContext, tokenBudget, tokensForChars } from "../budget/index.ts";
import type { EventBus } from "../events.ts";
import { contextTokens } from "../fill.ts";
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
	/** The Transcript of the latest Request, from which the next one is predicted. */
	let latest: readonly Message[] = [];
	/** The Masking boundary of the last Masking batch reported. */
	let reported = 0;

	// Without a saved copy the Placeholder simply omits the path.
	const save = (toolCallId: string, text: string) => store.save({ kind: "sent", toolCallId }, text);

	const optionsFor = (ctx: BudgetContext) => ({
		keepTurns: keepTurnsFor(settings, ctx.model?.id),
		batchTurns: cfg.batchTurns,
		minChars: cfg.minChars,
		keepTools,
		stripThinking: cfg.stripThinking,
	});

	/**
	 * Where a fill-based Masking batch would move the Masking boundary for the Request built from
	 * `messages`, which holds `turns` Turns. It is the current boundary when no batch is due.
	 *
	 * Every batch makes the server read most of the Request again, so two rules keep batches rare
	 * when Fill stays above the start however much is masked (the kept Turns hold the tokens):
	 * batches are at least `batchTurns` Turns apart, and one that would save less than
	 * `minSavingFraction` of the Window is skipped until more Turns have aged.
	 */
	const planned = (messages: readonly Message[], turns: number, ctx: BudgetContext): number => {
		if (movedAt >= 0 && turns - movedAt < Math.max(1, cfg.batchTurns)) return boundary;
		const opts = optionsFor(ctx);
		const window = tokenBudget(settings, ctx).window;
		return planBoundary({
			current: boundary,
			assistantTurns: turns,
			keepTurns: opts.keepTurns,
			tokens: contextTokens(messages),
			window,
			start: cfg.startFraction,
			target: cfg.targetFraction,
			savings: savingsByTurn(messages, opts),
			minSaving: cfg.minSavingFraction * window,
		});
	};

	return {
		get boundary() {
			return boundary;
		},
		reset() {
			boundary = 0;
			movedAt = -1;
			reported = 0;
			latest = [];
		},
		apply(messages, turns, ctx) {
			const opts = optionsFor(ctx);
			const fill = cfg.trigger === "fill";
			if (fill) {
				latest = messages;
				const next = planned(messages, turns, ctx);
				if (next > boundary) {
					boundary = next;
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
				// The next Request is the latest one plus this reply and its tool results.
				const tail = [ended.message, ...(ended.toolResults ?? [])].filter(Boolean) as Message[];
				return planned([...latest, ...tail], next, ctx) > boundary;
			}
			const keep = keepTurnsFor(settings, ctx.model?.id);
			return maskBoundary(next, keep, cfg.batchTurns) > maskBoundary(turns, keep, cfg.batchTurns);
		},
	};
}

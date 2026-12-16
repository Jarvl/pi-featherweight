/**
 * The Masking step of the Request rewrite (see `../request/index.ts`). It changes only what is
 * sent: pi's session file keeps every output whole, so /tree and resume are unaffected.
 */

import { type BudgetContext, tokenBudget } from "../budget/index.ts";
import type { EventBus } from "../events.ts";
import { contextTokens } from "../fill.ts";
import type { OutputStore } from "../outputs/index.ts";
import { type Settings, settingsForModel } from "../settings.ts";
import { CATALOG_TOOL_NAME } from "../tools/catalog.ts";
import type { Message } from "../transcript.ts";
import { type BatchPlan, maskMessages, planBatch } from "./mask.ts";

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
	/**
	 * The Turn index before which thinking is stripped. Every masked result belongs to a Turn
	 * before it. It moves only in a Masking batch.
	 */
	readonly thinkingBefore: number;
	/** Starts over, as at the start of a session or after a Handoff. */
	reset(): void;
	/**
	 * A copy of `messages` with the masked results replaced by Placeholders and older thinking
	 * stripped, or undefined when nothing changes. Starts a Masking batch when one is due and
	 * reports it.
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
	const opts = {
		minChars: cfg.minChars,
		keepTools: new Set([CATALOG_TOOL_NAME]),
		stripThinking: cfg.stripThinking,
	};
	/** The masked results. It grows only in a Masking batch. */
	let masked = new Set<string>();
	let thinkingBefore = 0;
	/** Turns in the Request of the last Masking batch. */
	let batchAt = -1;
	/** The Transcript of the latest Request, from which the next one is predicted. */
	let latest: readonly Message[] = [];

	// Without a saved copy the Placeholder simply omits the path.
	const save = (toolCallId: string, text: string) => store.save({ kind: "sent", toolCallId }, text);

	/**
	 * The Masking batch due for the Request built from `messages`, which holds `turns` Turns.
	 *
	 * Every batch makes the server read most of the Request again, so two rules keep batches rare
	 * when Fill stays above the start however much is masked: batches are at least `batchTurns`
	 * Turns apart, and one that would save less than `minSavingFraction` of the Window is skipped
	 * until more can be removed.
	 */
	const planned = (
		messages: readonly Message[],
		turns: number,
		ctx: BudgetContext,
	): BatchPlan | undefined => {
		if (batchAt >= 0 && turns - batchAt < Math.max(1, cfg.batchTurns)) return undefined;
		const window = tokenBudget(settings, ctx).window;
		return planBatch(messages, {
			state: { masked, thinkingBefore },
			keepTurns: keepTurnsFor(settings, ctx.model?.id),
			tokens: contextTokens(messages),
			window,
			start: cfg.startFraction,
			target: cfg.targetFraction,
			minSaving: cfg.minSavingFraction * window,
			opts,
		});
	};

	return {
		get thinkingBefore() {
			return thinkingBefore;
		},
		reset() {
			masked = new Set();
			thinkingBefore = 0;
			batchAt = -1;
			latest = [];
		},
		apply(messages, turns, ctx) {
			latest = messages;
			const batch = planned(messages, turns, ctx);
			if (batch) {
				for (const key of batch.results) masked.add(key);
				thinkingBefore = batch.thinkingBefore;
				batchAt = turns;
			}
			const result = maskMessages(messages, { masked, thinkingBefore }, cfg.stripThinking, save);
			if (batch)
				bus.emit("mask", {
					masked: batch.results.length,
					saved: batch.saved,
					thinking: batch.thinking || undefined,
				});
			return result.changed ? result.messages : undefined;
		},
		willStartBatch(turns, ended, ctx) {
			// The next Request is the latest one plus this reply and its tool results.
			const tail = [ended.message, ...(ended.toolResults ?? [])].filter(Boolean) as Message[];
			return planned([...latest, ...tail], turns + 1, ctx) !== undefined;
		},
	};
}

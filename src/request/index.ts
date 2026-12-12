/**
 * The Request rewrite: the one place that decides what the model is sent for a Turn.
 *
 * pi sees one `context` handler. It runs three steps over the Transcript, in this order:
 * 1. Masking replaces the tool results of older Turns with Placeholders.
 * 2. The cut after a Handoff shortens the unread results kept with the last reply.
 * 3. Anchor placement goes last, so the Anchor lands after every other change.
 *
 * Each step keeps its own settings block, its own switch and its own Telemetry record, and its
 * logic stays in its feature folder. This module owns what they share between Requests: the
 * Masking boundary, the Anchor placements and the Turn count. All of it starts over together when
 * a Handoff happened, and there is one rule for that: pi's `session_compact` event, or a
 * Transcript with fewer Turns than the Request before it.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAnchor } from "../anchor/index.ts";
import { type BudgetContext, tokenBudget } from "../budget/index.ts";
import type { UnreadTracker } from "../caps/unread.ts";
import type { EventBus } from "../events.ts";
import { cutKeptResults } from "../handoff/index.ts";
import { createMasking, type EndedTurn } from "../masking/index.ts";
import { type OutputStore, registerOutputs } from "../outputs/index.ts";
import type { Settings } from "../settings.ts";
import { type Message, turnCount } from "../transcript.ts";

export type { EndedTurn } from "../masking/index.ts";

/** What the rest of the extension may ask about the Requests of this session. */
export interface RequestRewrite {
	/** The number of Turns in the latest Request. */
	readonly turns: number;
	/** Whether Masking is on. */
	readonly masks: boolean;
	/**
	 * Whether the next Request will start a Masking batch. Ask at `turn_end`, with the Turn that
	 * just ended: a change made then lands on the same Request as the batch.
	 */
	willStartMaskingBatch(ended: EndedTurn, ctx: BudgetContext): boolean;
	/**
	 * Calls `listener` when a Request is the first one after a Handoff, once `turns` holds that
	 * Request's count.
	 */
	onHandoff(listener: () => void): void;
}

export interface RequestRewriteOptions {
	/** Where Saved outputs go. Left out, the module registers its own store. */
	outputs?: OutputStore;
	/** File ranges the model has not read, for the Anchor. */
	unread?: UnreadTracker;
}

export function registerRequestRewrite(
	pi: ExtensionAPI,
	settings: Settings,
	bus: EventBus,
	opts: RequestRewriteOptions = {},
): RequestRewrite {
	const store = opts.outputs ?? registerOutputs(pi, settings);
	const masking = createMasking(settings, bus, store);
	const anchor = createAnchor(settings, opts.unread);
	const listeners: (() => void)[] = [];
	let turns = 0;
	/** pi reported a compaction since the last Request. */
	let compacted = false;

	const reset = () => {
		masking.reset();
		anchor.reset();
	};

	pi.on("session_start", () => {
		reset();
		turns = 0;
		compacted = false;
	});
	// A Handoff replaces the older Turns, so the Masking boundary and the Anchors start over.
	pi.on("session_compact", () => {
		reset();
		compacted = true;
	});

	pi.on("context", (event, ctx) => {
		let messages = event.messages as unknown as Message[];
		const count = turnCount(messages);
		// Fewer Turns than before means a compaction this module was not told about.
		const shorter = count < turns;
		if (shorter) reset();
		turns = count;
		if (compacted || shorter) for (const listener of listeners) listener();
		compacted = false;

		let changed = false;
		const step = (out: Message[] | undefined) => {
			if (!out) return;
			messages = out;
			changed = true;
		};
		if (settings.masking.enabled) step(masking.apply(messages, count, ctx));
		if (settings.handoff.enabled)
			step(cutKeptResults(messages, tokenBudget(settings, ctx).chars(settings.handoff.keptFraction), store));
		if (settings.anchor.enabled) step(anchor.apply(messages, count, masking.boundary, ctx));
		return changed ? { messages: messages as unknown as typeof event.messages } : undefined;
	});

	return {
		get turns() {
			return turns;
		},
		masks: settings.masking.enabled,
		willStartMaskingBatch: (ended, ctx) =>
			settings.masking.enabled && masking.willStartBatch(turns, ended, ctx),
		onHandoff: (listener) => {
			listeners.push(listener);
		},
	};
}

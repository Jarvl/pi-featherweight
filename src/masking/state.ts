/**
 * Shared state for fill-based masking. Masking moves the boundary in its `context` hook; idle
 * tool unloading asks at `turn_end` whether the next request will start a batch, so both
 * changes land on the same request. The anchor reads the boundary to drop copies inside
 * masked turns.
 */

import { tokenBudget } from "../budget/index.ts";
import { type Settings, settingsForModel } from "../settings.ts";

/** Turns kept whole for the active model. */
export function keepTurnsFor(settings: Settings, modelId: string | undefined): number {
	return settingsForModel(settings, modelId).keepTurns ?? settings.masking.keepTurns;
}

export class MaskState {
	/** Tool output and thinking from assistant turns before this index are hidden. */
	boundary = 0;
	/** Assistant turns in the context when the boundary last moved. */
	movedAt = -1;
	/** Assistant turns seen in the latest request. */
	turns = 0;

	reset(): void {
		this.boundary = 0;
		this.movedAt = -1;
		this.turns = 0;
	}

	/**
	 * Whether a fill-based batch is due for a request with `assistantTurns` turns whose context
	 * holds about `tokens` tokens. Usage recorded before the last move still counts the hidden
	 * text, so the boundary moves at most once per new reply.
	 */
	due(
		settings: Settings,
		model: { id?: string; contextWindow?: number } | undefined,
		assistantTurns: number,
		tokens: number,
	): boolean {
		const cfg = settings.masking;
		if (!cfg.enabled || cfg.trigger !== "fill") return false;
		if (assistantTurns <= this.movedAt) return false;
		const max = assistantTurns - Math.max(0, keepTurnsFor(settings, model?.id));
		return max > this.boundary && tokens >= cfg.startFraction * tokenBudget(settings, { model }).window;
	}
}

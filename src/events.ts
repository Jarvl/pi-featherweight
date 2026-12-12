/**
 * In-package events, so modules can report to telemetry without depending on it.
 * Each `featherweight(pi)` call creates its own bus, so two pi sessions in one process stay apart.
 */

export interface FeatherweightEvents {
	/** A masking batch took effect: tool outputs from turns before `boundary` are now hidden. */
	mask: {
		boundary: number;
		hidden: number;
		savedChars: number;
		/** Characters of thinking dropped from the masked turns. */
		thinkingChars?: number;
		/** What started the batch: the context's fill level, or the turn count. */
		reason?: "fill" | "turns";
	};
	/** Tools unloaded after sitting idle. */
	unload: { tools: string[]; idleTurns: number };
	/** A tool result was cut to the output cap. */
	cap: {
		tool: string;
		fromChars: number;
		toChars: number;
		/** Real token counts from llama.cpp, when counting worked. */
		fromTokens?: number;
		toTokens?: number;
	};
	/** A handoff note replaced the old turns. */
	handoff: { reason: string; noteTokens: number; tokensBefore: number; modelWritten: boolean };
	/**
	 * The completion gate ran. `pass`: all checks passed. `fail`: a failure went back to the model.
	 * `gave_up`: checks still failed after the last round. `plan`: unfinished plan steps went back.
	 * `cannot_start`: a check could not start, so the gate is off for the session. `baseline`: the
	 * checks ran on the unchanged files before the first edit. `preexisting`: checks failed, but only
	 * with failures that were there before the change, so nothing went back.
	 */
	/** A repair or loop-guard action on a tool call. */
	repair: { kind: RepairKind; tool: string };
	gate: {
		result: "pass" | "fail" | "gave_up" | "plan" | "cannot_start" | "baseline" | "preexisting";
		check?: string;
		round: number;
		ms: number;
	};
}

export type RepairKind =
	| "duplicate"
	| "reverted"
	| "syntax_warning"
	| "edit_hint"
	| "indent_fixed"
	| "tool_hint"
	| "schema_hint"
	| "repeat_warn"
	| "repeat_block"
	| "loop_stop"
	| "length_recovery"
	| "path_hint";

type Listener<T> = (payload: T) => void;

export class EventBus {
	private listeners = new Map<keyof FeatherweightEvents, Listener<never>[]>();

	on<K extends keyof FeatherweightEvents>(name: K, listener: Listener<FeatherweightEvents[K]>): void {
		this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener as Listener<never>]);
	}

	emit<K extends keyof FeatherweightEvents>(name: K, payload: FeatherweightEvents[K]): void {
		for (const listener of this.listeners.get(name) ?? []) {
			try {
				(listener as Listener<FeatherweightEvents[K]>)(payload);
			} catch {
				// A failing listener (for example telemetry) must never break the turn.
			}
		}
	}
}

/**
 * In-package events, so modules can report to telemetry without depending on it.
 * Each `featherweight(pi)` call creates its own bus, so two pi sessions in one process stay apart.
 */

/**
 * What each feature reports, under the names the Telemetry record is written with. Token fields
 * are tokens: counted by llama.cpp where the feature counted, otherwise the Budget's estimate.
 */
export interface FeatherweightEvents {
	/** A masking batch took effect: tool outputs from turns before `boundary` are now hidden. */
	mask: {
		/** Tool output from assistant turns before this index is hidden. */
		boundary: number;
		/** Outputs hidden in total (this batch and earlier ones still in context). */
		hidden: number;
		/** Estimated tokens removed from each request by masking. */
		saved: number;
		/** Estimated tokens of thinking dropped from masked turns (included in `saved`). */
		thinking?: number;
		/** What started the batch: the context's fill level, or the turn count. */
		reason?: "fill" | "turns";
	};
	/** Tools unloaded after sitting idle. */
	unload: { tools: string[] };
	/** A tool result was cut to the output cap. */
	cap: {
		tool: string;
		/** Tokens before and after the cap. */
		from: number;
		to: number;
		/** True when from/to are llama.cpp's real counts rather than an estimate from characters. */
		counted?: boolean;
	};
	/** A handoff note replaced the old turns. */
	handoff: {
		reason: string;
		/** Tokens of the note, and of the context it replaced. */
		note: number;
		before: number;
		/** False when the model failed and only the harness parts were written. */
		model: boolean;
	};
	/** A repair or loop-guard action on a tool call. */
	repair: { kind: RepairKind; tool: string };
	/** The completion gate ran. */
	gate: { result: GateResult; check?: string; round: number; ms: number };
}

/**
 * `pass`: all checks passed. `fail`: a failure went back to the model. `gave_up`: checks still
 * failed after the last round. `plan`: unfinished plan steps went back. `cannot_start`: a check
 * could not start and the error went back to the model. `baseline`: the checks ran on the unchanged
 * files before the first edit. `preexisting`: checks failed, but only with failures that were
 * there before the change, so nothing went back.
 */
export type GateResult = "pass" | "fail" | "gave_up" | "plan" | "cannot_start" | "baseline" | "preexisting";

export type RepairKind =
	| "duplicate"
	| "reverted"
	| "syntax_warning"
	| "edit_hint"
	| "indent_fixed"
	| "tool_hint"
	| "schema_hint"
	| "loop_stop"
	| "length_recovery"
	| "path_hint";

export type FeatureEvent = keyof FeatherweightEvents;

/** A feature's Telemetry record: its fact, stamped with the time and session. */
export type FeatureRecord<K extends FeatureEvent = FeatureEvent> = {
	[E in K]: { t: string; ev: E; session: string } & FeatherweightEvents[E];
}[K];

type Listener<T> = (payload: T) => void;
type AnyListener = <K extends FeatureEvent>(name: K, payload: FeatherweightEvents[K]) => void;

export class EventBus {
	private listeners = new Map<keyof FeatherweightEvents, Listener<never>[]>();
	private anyListeners: AnyListener[] = [];

	on<K extends keyof FeatherweightEvents>(name: K, listener: Listener<FeatherweightEvents[K]>): void {
		this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener as Listener<never>]);
	}

	/** Listens to every event, after the listeners for that event's own name. */
	onAny(listener: AnyListener): void {
		this.anyListeners.push(listener);
	}

	emit<K extends keyof FeatherweightEvents>(name: K, payload: FeatherweightEvents[K]): void {
		const calls = [
			...(this.listeners.get(name) ?? []).map((l) => () => (l as Listener<FeatherweightEvents[K]>)(payload)),
			...this.anyListeners.map((l) => () => l(name, payload)),
		];
		for (const call of calls) {
			try {
				call();
			} catch {
				// A failing listener (for example telemetry) must never break the turn.
			}
		}
	}
}

/**
 * pi-featherweight: lightweight, low-context extensions for pi on small local models.
 *
 * `createFeatherweight` is the one place the features are put together, so the order of their
 * handlers on a shared pi event is decided here and nowhere else. The default export is what pi
 * loads: it reads the user's settings and uses the real adapters.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAnchor } from "./anchor/index.ts";
import type { MakeCounter } from "./budget/index.ts";
import { registerCaps } from "./caps/index.ts";
import { UnreadTracker } from "./caps/unread.ts";
import { EventBus } from "./events.ts";
import { type GateOptions, registerGate } from "./gate/index.ts";
import { type HandoffOptions, registerHandoff } from "./handoff/index.ts";
import { registerMasking } from "./masking/index.ts";
import { MaskState } from "./masking/state.ts";
import { registerOutputs } from "./outputs/index.ts";
import { type RepairOptions, registerLoopGuard, registerRepair } from "./repair/index.ts";
import { registerLengthRecovery } from "./repair/length.ts";
import { loadSettings, type Settings } from "./settings.ts";
import { registerTelemetry } from "./telemetry/index.ts";
import { registerThinking } from "./thinking.ts";
import { registerTools } from "./tools/index.ts";

/**
 * What the extension is built from. Everything it reads from or writes to the machine comes in
 * here: the folders are in `settings` (`telemetry.dir`, `outputs.dir`; see
 * `defaultSettings(dataDir)`), and each adapter left out is the real one.
 */
export interface FeatherweightOptions {
	settings: Settings;
	/** Why the settings file could not be read; shown once at session start. */
	settingsError?: string;
	/** Runs one Completion check. */
	runCheck?: GateOptions["run"];
	/** Fingerprints the working tree, so the Completion gate runs only after changes. */
	fingerprint?: GateOptions["fingerprint"];
	/** Builds the token counter for a model. Caps, the Handoff and telemetry share it. */
	counter?: MakeCounter;
	/** Writes the model's part of a Handoff note. */
	writeNote?: HandoffOptions["write"];
	/** Parses a file after an edit or write. */
	syntax?: RepairOptions["syntax"];
}

/**
 * Registers every feature on `pi`.
 *
 * The order of the calls below is the order pi runs the handlers of one event:
 * - `tool_call`: the loop guard keys the call, repair may rewrite an edit's arguments, then the
 *   Completion gate takes its baseline.
 * - `tool_result`: repair adds its notes, then caps applies the Cap to what repair returned.
 * - `context`: tools count Turns, Masking replaces old results, the Handoff cuts kept results,
 *   and the Anchor goes last so it lands after every other change.
 * - `turn_end`: idle tool unloading, length recovery, then the Completion gate.
 */
export function createFeatherweight(pi: ExtensionAPI, options: FeatherweightOptions): void {
	const { settings, settingsError, counter } = options;
	if (settingsError) {
		pi.on("session_start", (_event, ctx) =>
			ctx.ui.notify(`[featherweight] ${settingsError}; using defaults`, "warning"),
		);
	}
	const bus = new EventBus();
	// Masking, idle tool unloading and the anchor share when a masking batch happens.
	const mask = new MaskState();
	registerTools(pi, settings, bus, mask);
	registerLoopGuard(pi, settings, bus);
	registerRepair(pi, settings, bus, { syntax: options.syntax });
	registerLengthRecovery(pi, settings, bus);
	const unread = new UnreadTracker();
	// Caps, Masking, the Handoff and the Completion gate save to one store.
	const outputs = registerOutputs(pi, settings);
	registerCaps(pi, settings, bus, { unread, counter, outputs });
	registerMasking(pi, settings, bus, mask, outputs);
	registerHandoff(pi, settings, bus, { write: options.writeNote, counter, outputs });
	registerGate(pi, settings, bus, {
		run: options.runCheck,
		fingerprint: options.fingerprint,
		outputs,
	});
	// The anchor must be the last context handler, so it lands after every other change.
	registerAnchor(pi, settings, unread, mask);
	registerThinking(pi, settings);
	registerTelemetry(pi, settings, bus, { counter });
}

export default function featherweight(pi: ExtensionAPI): void {
	const { settings, error } = loadSettings();
	createFeatherweight(pi, { settings, settingsError: error });
}

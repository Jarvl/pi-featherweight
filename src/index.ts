/**
 * pi-featherweight: lightweight, low-context extensions for pi on small local models.
 *
 * Each module registers its own hooks. Modules are added here as they are built;
 * see docs/architecture.md for the full plan.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAnchor } from "./anchor/index.ts";
import { registerCaps } from "./caps/index.ts";
import { UnreadTracker } from "./caps/unread.ts";
import { EventBus } from "./events.ts";
import { registerGate } from "./gate/index.ts";
import { registerHandoff } from "./handoff/index.ts";
import { registerMasking } from "./masking/index.ts";
import { MaskState } from "./masking/state.ts";
import { registerLoopGuard, registerRepair } from "./repair/index.ts";
import { registerLengthRecovery } from "./repair/length.ts";
import { loadSettings } from "./settings.ts";
import { registerTelemetry } from "./telemetry/index.ts";
import { registerThinking } from "./thinking.ts";
import { registerTools } from "./tools/index.ts";

export default function featherweight(pi: ExtensionAPI): void {
	const { settings, error } = loadSettings();
	if (error) {
		pi.on("session_start", (_event, ctx) =>
			ctx.ui.notify(`[featherweight] ${error}; using defaults`, "warning"),
		);
	}
	const bus = new EventBus();
	// Masking, idle tool unloading and the anchor share when a masking batch happens.
	const mask = new MaskState();
	registerTools(pi, settings, bus, mask);
	registerLoopGuard(pi, settings, bus);
	registerRepair(pi, settings, bus);
	registerLengthRecovery(pi, settings, bus);
	const unread = new UnreadTracker();
	registerCaps(pi, settings, bus, { unread });
	registerMasking(pi, settings, bus, mask);
	registerHandoff(pi, settings, bus);
	registerGate(pi, settings, bus);
	// The anchor must be the last context handler, so it lands after every other change.
	registerAnchor(pi, settings, unread, mask);
	registerThinking(pi, settings);
	registerTelemetry(pi, settings, bus);
}

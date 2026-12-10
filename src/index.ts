/**
 * pi-featherweight: lightweight, low-context extensions for pi on small local models.
 *
 * Each module registers its own hooks. Modules are added here as they are built;
 * see docs/architecture.md for the full plan.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadSettings } from "./settings.ts";
import { registerTelemetry } from "./telemetry/index.ts";
import { registerTools } from "./tools/index.ts";

export default function featherweight(pi: ExtensionAPI): void {
	const { settings, error } = loadSettings();
	if (error) {
		pi.on("session_start", (_event, ctx) =>
			ctx.ui.notify(`[featherweight] ${error}; using defaults`, "warning"),
		);
	}
	registerTools(pi, settings);
	registerTelemetry(pi, settings);
}

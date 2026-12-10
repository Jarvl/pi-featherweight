/**
 * Caps: one tool result may use at most `toolOutputFraction` of the window, and project
 * instruction files at most `contextFilesFraction` together.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EventBus } from "../events.ts";
import { charsFor, type Settings, windowFor } from "../settings.ts";
import { capContextFiles, capHead, outputNote } from "./cap.ts";

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "unknown";

export function registerCaps(pi: ExtensionAPI, settings: Settings, bus?: EventBus): void {
	const cfg = settings.caps;
	if (!cfg.enabled) return;
	let session = "unknown";

	pi.on("session_start", (_event, ctx) => {
		session = ctx.sessionManager.getSessionId();
	});

	pi.on("tool_result", (event, ctx) => {
		const maxChars = charsFor(windowFor(settings, ctx.model) * cfg.toolOutputFraction);
		const texts = event.content.filter((p) => p.type === "text");
		const full = texts.map((p) => (p as { text: string }).text).join("\n");
		const capped = capHead(full, maxChars);
		if (!capped) return undefined;

		let savedPath: string | undefined;
		try {
			const dir = join(settings.masking.outputsDir, safeName(session));
			savedPath = join(dir, `${safeName(event.toolCallId)}.full.txt`);
			if (!existsSync(savedPath)) {
				mkdirSync(dir, { recursive: true });
				writeFileSync(savedPath, full, "utf8");
			}
		} catch {
			savedPath = undefined;
		}
		bus?.emit("cap", { tool: event.toolName, fromChars: full.length, toChars: capped.text.length });
		const images = event.content.filter((p) => p.type !== "text");
		return {
			content: [
				{ type: "text" as const, text: `${capped.text}\n${outputNote(capped, savedPath)}` },
				...images,
			],
		};
	});

	pi.on("before_agent_start", (event, ctx) => {
		const files = event.systemPromptOptions.contextFiles;
		if (files.length === 0) return undefined;
		const maxChars = charsFor(windowFor(settings, ctx.model) * cfg.contextFilesFraction);
		const result = capContextFiles(files, maxChars);
		if (result.cut === 0) return undefined;
		// Collections are mutable; pi rebuilds the prompt sections from them.
		files.splice(0, files.length, ...result.files);
		return undefined;
	});
}

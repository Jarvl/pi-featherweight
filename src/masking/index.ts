/**
 * Observation masking module. Rewrites each request's messages in the `context` hook; pi's
 * session file keeps every output whole, so /tree and resume are unaffected.
 */

import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EventBus } from "../events.ts";
import { type Settings, settingsForModel } from "../settings.ts";
import { CATALOG_TOOL_NAME } from "../tools/catalog.ts";
import { maskMessages } from "./mask.ts";

/** Keep ids usable as file names on every OS. */
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "unknown";

/** Turns kept whole for the active model. */
export function keepTurnsFor(settings: Settings, modelId: string | undefined): number {
	return settingsForModel(settings, modelId).keepTurns ?? settings.masking.keepTurns;
}

/** Deletes session output folders not modified within `days` days. */
export function pruneOutputs(dir: string, days: number, now = Date.now()): void {
	if (days <= 0 || !existsSync(dir)) return;
	const cutoff = now - days * 86_400_000;
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		try {
			if (statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
		} catch {
			// Ignore files that vanish or can't be read.
		}
	}
}

export function registerMasking(pi: ExtensionAPI, settings: Settings, bus: EventBus): void {
	const cfg = settings.masking;
	if (!cfg.enabled) return;

	let session = "unknown";
	let lastReported = 0;
	const keepTools = new Set([CATALOG_TOOL_NAME]);

	const save = (toolCallId: string, text: string): string | undefined => {
		const dir = join(cfg.outputsDir, safeName(session));
		const path = join(dir, `${safeName(toolCallId)}.txt`);
		try {
			if (!existsSync(path)) {
				mkdirSync(dir, { recursive: true });
				writeFileSync(path, text, "utf8");
			}
			return path;
		} catch {
			// Without a saved copy the placeholder simply omits the path.
			return undefined;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		session = ctx.sessionManager.getSessionId();
		lastReported = 0;
		try {
			pruneOutputs(cfg.outputsDir, cfg.retentionDays);
		} catch {
			// Pruning is housekeeping; never block a session on it.
		}
	});

	pi.on("context", (event, ctx) => {
		const opts = {
			keepTurns: keepTurnsFor(settings, ctx.model?.id),
			batchTurns: cfg.batchTurns,
			minChars: cfg.minChars,
			keepTools,
		};
		const result = maskMessages(event.messages, opts, save);
		// After a compaction the context is shorter and the boundary starts over.
		if (result.boundary < lastReported) lastReported = 0;
		if (result.boundary > lastReported) {
			lastReported = result.boundary;
			bus.emit("mask", {
				boundary: result.boundary,
				hidden: result.hidden.length,
				savedChars: result.hidden.reduce((n, h) => n + h.savedChars, 0),
			});
		}
		return result.changed ? { messages: result.messages } : undefined;
	});
}

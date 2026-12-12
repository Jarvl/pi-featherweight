/**
 * The store for Saved outputs: the full text of a tool result or Completion check run, kept on
 * disk when the Request carries only part of it or a Placeholder.
 *
 * A feature says what it is saving and gets back a path, or nothing. The store owns the folder,
 * the file names, the write-once rule and the pruning of old sessions. The sentence around the
 * path stays with the feature.
 */

import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { OutputSettings, Settings } from "../settings.ts";

/** What a Saved output holds. The kind decides the file name. */
export type SavedOutput =
	/** A tool result as the tool returned it, before a Cap or the Handoff cut it. */
	| { kind: "original"; toolCallId: string }
	/** A tool result as the Request held it when Masking replaced it with a Placeholder. */
	| { kind: "sent"; toolCallId: string }
	/** The output of one Completion check run. */
	| { kind: "check" };

/** Keeps ids usable as file and folder names on every OS. */
const safeName = (s: string) => {
	const name = s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
	// "." and ".." would point at the folder itself or its parent.
	return /^\.*$/.test(name) ? "unknown" : name;
};

export class OutputStore {
	private session = "unknown";

	constructor(private readonly cfg: OutputSettings) {}

	/** Later saves go to this session's folder. */
	startSession(id: string): void {
		this.session = id;
	}

	/**
	 * Saves `text` and returns the file's path. A tool result is written once: saving the same
	 * kind for the same tool call again returns the first file unchanged. Returns nothing when the
	 * file could not be written; a failed save never throws.
	 */
	save(what: SavedOutput, text: string): string | undefined {
		try {
			const dir = join(this.cfg.dir, safeName(this.session));
			const path = join(dir, this.fileName(dir, what));
			if (!existsSync(path)) {
				mkdirSync(dir, { recursive: true });
				writeFileSync(path, text, "utf8");
			}
			return path;
		} catch {
			return undefined;
		}
	}

	/**
	 * Where a tool result's Saved output is, or would be once saved. Writes nothing, so a feature
	 * can size the sentence around the path before it decides to save.
	 */
	pathFor(what: Exclude<SavedOutput, { kind: "check" }>): string {
		const dir = join(this.cfg.dir, safeName(this.session));
		return join(dir, this.fileName(dir, what));
	}

	/** Deletes session folders not modified within the retention period. Never throws. */
	prune(): void {
		const { dir, retentionDays } = this.cfg;
		try {
			if (retentionDays <= 0 || !existsSync(dir)) return;
			const cutoff = Date.now() - retentionDays * 86_400_000;
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				try {
					if (statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
				} catch {
					// Ignore folders that vanish or can't be read.
				}
			}
		} catch {
			// Pruning is housekeeping; never block a session on it.
		}
	}

	private fileName(dir: string, what: SavedOutput): string {
		if (what.kind === "original") return `${safeName(what.toolCallId)}.full.txt`;
		if (what.kind === "sent") return `${safeName(what.toolCallId)}.txt`;
		// Every Completion check run gets its own file, even two in the same millisecond.
		const base = `gate-${Date.now()}`;
		let name = `${base}.txt`;
		for (let n = 2; existsSync(join(dir, name)); n++) name = `${base}-${n}.txt`;
		return name;
	}
}

/**
 * Builds the store and keeps it on the current session. Old sessions are pruned at session start
 * whenever any feature that saves is on.
 */
export function registerOutputs(pi: ExtensionAPI, settings: Settings): OutputStore {
	const store = new OutputStore(settings.outputs);
	const saves =
		settings.caps.enabled || settings.masking.enabled || settings.handoff.enabled || settings.gate.enabled;
	if (!saves) return store;
	pi.on("session_start", (_event, ctx) => {
		store.startSession(ctx.sessionManager.getSessionId());
		store.prune();
	});
	return store;
}

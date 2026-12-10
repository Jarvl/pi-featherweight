/**
 * Caps: one tool result may use at most `toolOutputFraction` of the window, and project
 * instruction files at most `contextFilesFraction` together.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { EventBus } from "../events.ts";
import { charsFor, type Settings, windowFor } from "../settings.ts";
import {
	type CappedText,
	capContextFiles,
	capContextFilesTokens,
	capHead,
	capTail,
	fitTokens,
	outputNote,
	readNote,
	tailNote,
} from "./cap.ts";
import { type CountTokens, type RequestAuth, type TokenModel, tokenCounter } from "./tokenize.ts";

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "unknown";

type AuthContext = Pick<ExtensionContext, "model" | "modelRegistry">;

/** Tools whose output ends with what matters most. */
const TAIL_TOOLS = new Set(["bash", "powershell"]);

const withNote = (c: CappedText, note: string, tail: boolean) =>
	tail ? `${note}\n${c.text}` : `${c.text}\n${note}`;

export interface CapsOptions {
	/** Builds the token counter for a model; tests replace it. */
	counter?: (model: TokenModel | undefined, auth: () => Promise<RequestAuth | undefined>) => CountTokens;
}

export function registerCaps(
	pi: ExtensionAPI,
	settings: Settings,
	bus?: EventBus,
	opts: CapsOptions = {},
): void {
	const makeCounter = opts.counter ?? ((model, auth) => tokenCounter(model, { auth }));
	// Use the same API key and headers pi sends with chat requests to this model.
	const counterFor = (ctx: AuthContext) =>
		makeCounter(ctx.model, async () => {
			if (!ctx.model || !ctx.modelRegistry) return undefined;
			const r = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
			return r.ok ? { apiKey: r.apiKey, headers: r.headers, baseUrl: r.baseUrl } : undefined;
		});
	const cfg = settings.caps;
	if (!cfg.enabled) return;
	let session = "unknown";

	pi.on("session_start", (_event, ctx) => {
		session = ctx.sessionManager.getSessionId();
	});

	pi.on("tool_result", async (event, ctx) => {
		const maxTokens = Math.floor(windowFor(settings, ctx.model) * cfg.toolOutputFraction);
		const texts = event.content.filter((p) => p.type === "text");
		const full = texts.map((p) => (p as { text: string }).text).join("\n");
		// A token is at least one character, so shorter text always fits and is never counted.
		if (full.length <= maxTokens) return undefined;

		// Errors and pi's pointer to the full log are at the end of bash output, so keep the end.
		const tail = TAIL_TOOLS.has(event.toolName);
		const cut = tail ? capTail : capHead;
		// Count real tokens with llama.cpp; if that fails, fall back to 4 characters per token.
		const fit = await fitTokens(full, maxTokens, counterFor(ctx), cut);
		const capped = fit ? fit.capped : cut(full, charsFor(maxTokens));
		if (!capped) return undefined;

		// A read of a real file points back to the file instead of a saved copy.
		const path = event.toolName === "read" ? event.input?.path : undefined;
		let note: string;
		if (typeof path === "string" && path) {
			const offset = Number(event.input?.offset);
			note = readNote(capped, path, Number.isInteger(offset) && offset > 0 ? offset : 1);
		} else {
			const savedPath = saveFull(event.toolCallId, full);
			note = tail ? tailNote(capped, savedPath) : outputNote(capped, savedPath);
		}
		bus?.emit("cap", {
			tool: event.toolName,
			fromChars: full.length,
			toChars: capped.text.length,
			fromTokens: fit?.fromTokens,
			toTokens: fit?.toTokens,
		});
		const images = event.content.filter((p) => p.type !== "text");
		return { content: [{ type: "text" as const, text: withNote(capped, note, tail) }, ...images] };
	});

	function saveFull(toolCallId: string, full: string): string | undefined {
		try {
			const dir = join(settings.masking.outputsDir, safeName(session));
			const savedPath = join(dir, `${safeName(toolCallId)}.full.txt`);
			if (!existsSync(savedPath)) {
				mkdirSync(dir, { recursive: true });
				writeFileSync(savedPath, full, "utf8");
			}
			return savedPath;
		} catch {
			return undefined;
		}
	}

	pi.on("before_agent_start", async (event, ctx) => {
		const files = event.systemPromptOptions.contextFiles;
		if (files.length === 0) return undefined;
		const maxTokens = Math.floor(windowFor(settings, ctx.model) * cfg.contextFilesFraction);
		const chars = files.reduce((n, f) => n + f.content.length, 0);
		if (chars <= maxTokens) return undefined;
		const result =
			(await capContextFilesTokens(files, maxTokens, counterFor(ctx))) ??
			capContextFiles(files, charsFor(maxTokens));
		if (result.cut === 0) return undefined;
		// Collections are mutable; pi rebuilds the prompt sections from them.
		files.splice(0, files.length, ...result.files);
		return undefined;
	});
}

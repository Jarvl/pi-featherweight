/**
 * Telemetry module: logs one JSONL line per model call, tool call and session
 * event to local daily files. Hooks only; adds nothing to the model's context.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type CountTokens, type RequestAuth, type TokenModel, tokenCounter } from "../caps/tokenize.ts";
import type { EventBus } from "../events.ts";
import type { Settings } from "../settings.ts";
import { settingsForModel } from "../settings.ts";
import { schemaTokens } from "../tools/catalog.ts";
import { TelemetryLog } from "./log.ts";
import {
	type ExactSlot,
	estimateTokens,
	fixedTexts,
	measureSlots,
	type SlotSizes,
	slotsToTokens,
} from "./slots.ts";
import { formatSummary, latestSession, summarizeSession } from "./stats.ts";
import { extractTimings, type LlamaTimings } from "./timings.ts";

interface PendingCall {
	startedAt: number;
	slotChars?: SlotSizes;
	/** Exact token counts of the system prompt and tool declarations, where /tokenize answered. */
	exact?: Partial<Record<ExactSlot, Promise<number | undefined>>>;
	timings?: LlamaTimings;
}

function resultChars(result: unknown): number {
	if (!result || typeof result !== "object") return 0;
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return JSON.stringify(result).length;
	return content.reduce<number>((n, part) => {
		const text = (part as { text?: unknown })?.text;
		return n + (typeof text === "string" ? text.length : 0);
	}, 0);
}

function loadedTools(result: unknown): string[] | undefined {
	const loaded = (result as { details?: { loaded?: unknown } } | undefined)?.details?.loaded;
	return Array.isArray(loaded) && loaded.every((x) => typeof x === "string") ? loaded : undefined;
}

export interface TelemetryOptions {
	/** Builds the token counter for a model; tests replace it. */
	counter?: (model: TokenModel | undefined, auth: () => Promise<RequestAuth | undefined>) => CountTokens;
}

export function registerTelemetry(
	pi: ExtensionAPI,
	settings: Settings,
	bus?: EventBus,
	opts: TelemetryOptions = {},
): void {
	const makeCounter = opts.counter ?? ((model, auth) => tokenCounter(model, { auth }));
	// The system prompt and tool set rarely change, so each is counted once per distinct text.
	const counts = new Map<ExactSlot, { key: string; tokens: Promise<number | undefined> }>();
	const cfg = settings.telemetry;
	const log = new TelemetryLog(cfg.dir, (err) =>
		console.error(`[featherweight] telemetry write failed: ${err.message}`),
	);
	let session = "unknown";
	let pending: PendingCall | undefined;
	const toolSources = new Map<string, string>();

	const now = () => new Date().toISOString();

	/** Logs the declared tool set when it differs from the last one logged. */
	let lastToolset = "";
	const logToolsetIfChanged = () => {
		const active = pi.getActiveTools();
		const key = [...active].sort().join(",");
		if (key === lastToolset) return;
		lastToolset = key;
		const all = new Map(pi.getAllTools().map((t) => [t.name, t]));
		const tools = active.map((name) => {
			const tool = all.get(name);
			return {
				name,
				tokens: tool ? schemaTokens(tool) : 0,
				source: tool?.sourceInfo?.source ?? "unknown",
			};
		});
		void log.append({ t: now(), ev: "toolset", session, tools });
	};

	const refreshToolSources = () => {
		toolSources.clear();
		for (const tool of pi.getAllTools()) toolSources.set(tool.name, tool.sourceInfo?.source ?? "unknown");
	};

	pi.registerCommand("fw-stats", {
		description: "Show pi-featherweight telemetry for this session (or the last one)",
		handler: async (_args, ctx) => {
			// ui.notify is not shown outside the interactive UI (print mode), so fall back to stdout.
			const show = (text: string) => (ctx.hasUI ? ctx.ui.notify(text, "info") : console.log(text));
			await log.flush();
			const records = await log.readRecent(2);
			// Prefer this session once it has made a call; otherwise (a fresh session, or print mode)
			// show the most recent session that did.
			const hasCalls = records.some((r) => r.session === session && r.ev === "call");
			const target = hasCalls ? session : latestSession(records);
			if (!target) {
				show(`No telemetry recorded yet in ${cfg.dir}`);
				return;
			}
			show(formatSummary(summarizeSession(records, target)));
		},
	});

	if (!cfg.enabled) return;

	bus?.on("mask", (e) => {
		void log.append({
			t: now(),
			ev: "mask",
			session,
			boundary: e.boundary,
			hidden: e.hidden,
			saved: Math.round((e.savedChars + (e.thinkingChars ?? 0)) / 4),
			thinking: e.thinkingChars ? Math.round(e.thinkingChars / 4) : undefined,
			reason: e.reason,
		});
	});
	bus?.on("cap", (e) => {
		void log.append({
			t: now(),
			ev: "cap",
			session,
			tool: e.tool,
			from: e.fromTokens ?? Math.round(e.fromChars / 4),
			to: e.toTokens ?? Math.round(e.toChars / 4),
			counted: e.fromTokens !== undefined || undefined,
		});
	});
	bus?.on("handoff", (e) => {
		void log.append({
			t: now(),
			ev: "handoff",
			session,
			reason: e.reason,
			note: e.noteTokens,
			before: e.tokensBefore,
			model: e.modelWritten,
		});
	});
	bus?.on("repair", (e) => {
		void log.append({ t: now(), ev: "repair", session, kind: e.kind, tool: e.tool });
	});
	bus?.on("gate", (e) => {
		void log.append({
			t: now(),
			ev: "gate",
			session,
			result: e.result,
			check: e.check,
			round: e.round,
			ms: e.ms,
		});
	});
	bus?.on("unload", (e) => {
		void log.append({ t: now(), ev: "unload", session, tools: e.tools });
	});

	pi.on("session_start", async (event, ctx) => {
		session = ctx.sessionManager.getSessionId();
		lastToolset = "";
		refreshToolSources();
		const window = settingsForModel(settings, ctx.model?.id).contextWindow ?? ctx.model?.contextWindow;
		void log.append({
			t: now(),
			ev: "session",
			session,
			kind: "start",
			detail: { reason: event.reason, model: ctx.model?.id, window },
		});
		void log.prune(cfg.retentionDays).catch(() => {});
	});

	pi.on("turn_start", () => {
		pending = { startedAt: Date.now() };
	});

	pi.on("context_with_system", (event, ctx) => {
		// The tool set is final for this call once the context is built, after other modules' hooks.
		logToolsetIfChanged();
		if (!pending) pending = { startedAt: Date.now() };
		pending.slotChars = measureSlots(event.messages);
		const texts = fixedTexts(event.messages);
		const exact: Partial<Record<ExactSlot, Promise<number | undefined>>> = {};
		for (const slot of ["system", "tools"] as const) {
			const text = texts[slot];
			const key = `${ctx.model?.id ?? ""}\n${text}`;
			let entry = counts.get(slot);
			if (entry?.key !== key) {
				const count = makeCounter(ctx.model, async () => {
					if (!ctx.model || !ctx.modelRegistry) return undefined;
					const r = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
					return r.ok ? { apiKey: r.apiKey, headers: r.headers, baseUrl: r.baseUrl } : undefined;
				});
				entry = { key, tokens: text ? count(text).catch(() => undefined) : Promise.resolve(0) };
				counts.set(slot, entry);
			}
			exact[slot] = entry.tokens;
		}
		pending.exact = exact;
		return undefined;
	});

	pi.on("provider_stream_event", (event) => {
		const timings = extractTimings(event.data);
		if (timings && pending) pending.timings = timings;
	});

	pi.on("message_end", async (event, ctx) => {
		const msg = event.message;
		if (msg.role !== "assistant") return;
		const usage = msg.usage;
		// pi-ai reports prompt tokens split into uncached `input`, `cacheRead` and `cacheWrite`.
		const prompt = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
		const call = pending ?? { startedAt: Date.now() };
		pending = undefined;
		const exact: Partial<Record<ExactSlot, number>> = {};
		for (const slot of ["system", "tools"] as const) {
			const n = await call.exact?.[slot];
			if (n !== undefined) exact[slot] = n;
		}
		const window = settingsForModel(settings, ctx.model?.id).contextWindow ?? ctx.model?.contextWindow;
		void log.append({
			t: now(),
			ev: "call",
			session,
			model: msg.model,
			window,
			slots: slotsToTokens(call.slotChars ?? { system: 0, tools: 0, turns: 0 }, prompt || undefined, exact),
			est: call.slotChars ? estimateTokens(call.slotChars) : undefined,
			prompt,
			cached: call.timings?.cachedTokens ?? usage?.cacheRead ?? 0,
			out: usage?.output ?? 0,
			// llama.cpp counts thinking inside output tokens and reports 0 here, so only log a real split.
			reasoning: usage?.reasoning || undefined,
			pp_ms: call.timings?.promptMs,
			tps: call.timings?.tokensPerSecond,
			wall_ms: Date.now() - call.startedAt,
			stop: msg.stopReason,
		});
	});

	pi.on("tool_execution_end", (event) => {
		if (!toolSources.has(event.toolName)) refreshToolSources();
		void log.append({
			t: now(),
			ev: "tool",
			session,
			tool: event.toolName,
			source: toolSources.get(event.toolName) ?? "unknown",
			ok: !event.isError,
			ms: event.durationMs,
			out_chars: resultChars(event.result),
			loaded: loadedTools(event.result),
		});
	});

	pi.on("session_compact", (event) => {
		void log.append({
			t: now(),
			ev: "session",
			session,
			kind: "compaction",
			detail: { reason: event.reason },
		});
	});

	pi.on("session_shutdown", async () => {
		await log.flush();
	});
}

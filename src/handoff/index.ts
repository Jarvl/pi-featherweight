/**
 * Handoff compaction: at the threshold (75% of the window by default) the old turns are
 * replaced by a structured handoff note, the last assistant reply is kept, and its tool results
 * are moved out of context when they are large. pi keeps the full history in the session file.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	convertToLlm,
	type ExtensionAPI,
	type ExtensionContext,
	serializeConversation,
} from "@earendil-works/pi-coding-agent";
import { clip } from "../anchor/anchor.ts";
import { type CountTokens, type RequestAuth, type TokenModel, tokenCounter } from "../caps/tokenize.ts";
import type { EventBus } from "../events.ts";
import { charsFor, type Settings, windowFor } from "../settings.ts";
import {
	buildNote,
	cleanBody,
	clipTranscript,
	filesTouched,
	isHandoff,
	latestPlanIn,
	latestRequest,
	mayHaveChanged,
	NOTE_SYSTEM_PROMPT,
	notePlan,
	noteTask,
	pendingCalls,
	summaryText,
	toolsInUse,
	withoutPending,
} from "./note.ts";

export interface WriteRequest {
	system: string;
	user: string;
	maxTokens: number;
	signal?: AbortSignal;
}

export interface WriteResult {
	text: string;
	usage?: unknown;
}

export interface HandoffOptions {
	/** Writes the model's part of the note; tests replace it. */
	write?: (req: WriteRequest, ctx: ExtensionContext) => Promise<WriteResult>;
	/** Builds the token counter for a model; tests replace it. */
	counter?: (model: TokenModel | undefined, auth: () => Promise<RequestAuth | undefined>) => CountTokens;
}

type Msg = { role: string; content?: unknown; summary?: unknown; toolCallId?: string; toolName?: string };
type Entry = { id: string; type: string; message?: Msg };

const FALLBACK_BODY =
	"Status and next step:\n(The note writer failed, so only the parts the harness records are here. Check the files and plan above, then continue.)";

/** Writes with the session's model, thinking off, no tools. */
async function writeWithModel(req: WriteRequest, ctx: ExtensionContext): Promise<WriteResult> {
	if (!ctx.model) throw new Error("no model");
	const stream = ctx.modelRegistry.streamSimple(
		ctx.model,
		{
			systemPrompt: req.system,
			messages: [{ role: "user", content: [{ type: "text", text: req.user }], timestamp: Date.now() }],
		},
		// No reasoning option: pi-ai then sends enable_thinking false to Qwen-style templates.
		{ maxTokens: req.maxTokens, signal: req.signal },
	);
	const msg = await stream.result();
	if (msg.stopReason === "error" || msg.stopReason === "aborted")
		throw new Error(msg.errorMessage ?? msg.stopReason);
	const text = msg.content
		.filter((p) => p.type === "text")
		.map((p) => (p as { text: string }).text)
		.join("")
		.trim();
	if (!text) throw new Error("empty note");
	return { text, usage: msg.usage };
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "unknown";

export function registerHandoff(
	pi: ExtensionAPI,
	settings: Settings,
	bus?: EventBus,
	opts: HandoffOptions = {},
): void {
	const cfg = settings.handoff;
	if (!cfg.enabled) return;
	const write = opts.write ?? writeWithModel;
	const makeCounter = opts.counter ?? ((model, auth) => tokenCounter(model, { auth }));
	const counterFor = (ctx: ExtensionContext) =>
		makeCounter(ctx.model, async () => {
			if (!ctx.model) return undefined;
			const r = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
			return r.ok ? { apiKey: r.apiKey, headers: r.headers, baseUrl: r.baseUrl } : undefined;
		});
	const allowed = new Set(settings.tools.allow);
	let session = "unknown";
	let sincePrompt = 0;

	pi.on("session_start", (_event, ctx) => {
		session = ctx.sessionManager.getSessionId();
		sincePrompt = 0;
	});
	// A new user prompt resets the loop guard.
	pi.on("before_agent_start", () => {
		sincePrompt = 0;
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const window = windowFor(settings, ctx.model);
		const prep = event.preparation;
		// pi compacts at window - reserveTokens; below our threshold, wait.
		if (event.reason === "threshold" && prep.tokensBefore < cfg.threshold * window) return { cancel: true };
		if (event.reason !== "manual" && sincePrompt >= cfg.maxPerPrompt) {
			if (ctx.hasUI)
				ctx.ui.notify(
					`[featherweight] Stopped after ${sincePrompt} handoffs without a new prompt. Send a message to continue.`,
					"warning",
				);
			ctx.abort();
			return { cancel: true };
		}

		// Everything since the last compaction: what pi would summarize, plus what it would keep.
		const entries = event.branchEntries as unknown as Entry[];
		const keptStart = entries.findIndex((e) => e.id === prep.firstKeptEntryId);
		const keptByPi = keptStart >= 0 ? entries.slice(keptStart) : [];
		const messages = [
			...(prep.messagesToSummarize as unknown as Msg[]),
			...(prep.turnPrefixMessages as unknown as Msg[]),
			...keptByPi.filter((e) => e.type === "message" && e.message).map((e) => e.message as Msg),
		];

		// Keep only the last assistant reply (and its tool results); everything before it is in the note.
		let lastAssistant: Entry | undefined;
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i];
			if (e?.type === "message" && e.message?.role === "assistant") {
				lastAssistant = e;
				break;
			}
		}
		const firstKeptEntryId = lastAssistant?.id ?? prep.firstKeptEntryId;

		const previous = prep.previousSummary;
		const noteTokens = Math.floor(window * cfg.noteFraction);
		const task =
			latestRequest(messages) ??
			(previous && isHandoff(previous) ? noteTask(previous) : undefined) ??
			undefined;
		const plan = latestPlanIn(messages) ?? (previous && isHandoff(previous) ? notePlan(previous) : undefined);
		const tools = toolsInUse(messages, allowed, pi.getAllTools());
		const files = filesTouched(messages);
		const pending = pendingCalls(messages);
		const parts = {
			task: task ? clip(task, charsFor(noteTokens * 0.3)) : undefined,
			plan,
			files,
			tools,
			pending,
		};
		const count = counterFor(ctx);
		const tokensOf = async (text: string) => (await count(text)) ?? Math.ceil(text.length / 4);

		// The model's sections get what the harness parts leave.
		const harnessTokens = await tokensOf(buildNote({ ...parts, body: "" }));
		const bodyTokens = Math.max(200, noteTokens - harnessTokens);

		// Results the model has not read stay in context after the note, so the writer does not see
		// them and cannot draw conclusions the model never drew.
		let transcript = serializeConversation(convertToLlm(withoutPending(messages) as never));
		if (previous) transcript = `[Earlier handoff note]:\n${previous}\n\n${transcript}`;
		// Leave room in the window for the note and the instructions.
		const inputTokens = Math.floor(window * 0.6);
		const tTokens = await tokensOf(transcript);
		if (tTokens > inputTokens)
			transcript = clipTranscript(transcript, Math.floor((transcript.length * inputTokens) / tTokens) - 200);
		const focus = event.customInstructions
			? `\n\nThe user asked the note to focus on: ${event.customInstructions}`
			: "";
		const about = [
			parts.task ? `The user's task, for reference:\n<task>\n${parts.task}\n</task>` : "",
			`Files the assistant changed with edit or write: ${files.changed.length ? files.changed.join(", ") : "none"}.`,
			pending.length
				? `The assistant's last tool calls (${pending.join(", ")}) have results it has not read yet. They stay in context after the note, so do not describe them or guess what they say.`
				: "",
		]
			.filter(Boolean)
			.join("\n\n");

		let body = FALLBACK_BODY;
		let usage: unknown;
		let modelWritten = false;
		try {
			const r = await write(
				{
					system: NOTE_SYSTEM_PROMPT,
					user: `<conversation>\n${transcript}\n</conversation>\n\n${about}${focus}\n\nWrite the four sections for the conversation above.`,
					maxTokens: bodyTokens,
					signal: event.signal,
				},
				ctx,
			);
			const cleaned = cleanBody(r.text, { noChanges: !mayHaveChanged(withoutPending(messages)) });
			if (cleaned) {
				body = cleaned;
				modelWritten = true;
			}
			usage = r.usage;
		} catch {
			if (event.signal.aborted) return { cancel: true };
		}

		// Hold the whole note to its budget by trimming the model's sections.
		let note = buildNote({ ...parts, body });
		for (let i = 0; i < 3; i++) {
			const n = await tokensOf(note);
			if (n <= noteTokens) break;
			const keep = Math.floor(
				body.length * ((noteTokens - harnessTokens) / Math.max(1, n - harnessTokens)) * 0.9,
			);
			body = `${body.slice(0, Math.max(0, keep))}\n[...]`;
			note = buildNote({ ...parts, body });
		}

		sincePrompt++;
		bus?.emit("handoff", {
			reason: event.reason,
			noteTokens: await tokensOf(note),
			tokensBefore: prep.tokensBefore,
			modelWritten,
		});
		return {
			compaction: {
				summary: note,
				firstKeptEntryId,
				tokensBefore: prep.tokensBefore,
				usage: usage as never,
				details: { featherweight: "handoff", modelWritten },
			},
		};
	});

	// After a handoff, the tool results kept with the last reply have not been read by the model.
	// They stay in context, cut to a shared budget so the first request after a handoff stays small:
	// small results stay whole, large ones keep their start and point to the full output on disk.
	pi.on("context", (event, ctx) => {
		const msgs = event.messages as unknown as Msg[];
		let at = -1;
		for (let i = msgs.length - 1; i >= 0; i--) {
			const s = summaryText(msgs[i] as Msg);
			if (s !== undefined) {
				if (isHandoff(s)) at = i;
				break;
			}
		}
		if (at < 0 || msgs[at + 1]?.role !== "assistant") return undefined;
		let end = at + 2;
		while (msgs[end]?.role === "toolResult") end++;
		const texts = msgs.slice(at + 2, end).map(textOf);
		const limit = charsFor(windowFor(settings, ctx.model) * cfg.keptFraction);
		const shares = fairShares(
			texts.map((t) => t.length),
			limit,
		);
		if (shares.every((n, k) => n >= (texts[k]?.length ?? 0))) return undefined;

		const out = [...msgs];
		for (let k = 0; k < texts.length; k++) {
			const text = texts[k] ?? "";
			const share = shares[k] ?? 0;
			if (text.length <= share) continue;
			const i = at + 2 + k;
			const m = msgs[i] as Msg;
			let saved: string | undefined;
			try {
				const dir = join(
					settings.masking.outputsDir,
					safeName(ctx.sessionManager?.getSessionId() ?? session),
				);
				saved = join(dir, `${safeName(m.toolCallId ?? `kept-${i}`)}.full.txt`);
				if (!existsSync(saved)) {
					mkdirSync(dir, { recursive: true });
					writeFileSync(saved, text, "utf8");
				}
			} catch {
				saved = undefined;
			}
			const total = text.split("\n").length;
			// Leave room for the line that says where the rest is.
			const room = Math.max(0, share - 260);
			let head = text.slice(0, room);
			const cut = head.lastIndexOf("\n");
			if (cut > room / 2) head = head.slice(0, cut);
			const shown = head ? head.split("\n").length : 0;
			const where = saved
				? ` The full output is saved to ${saved}; read it with an offset to see the rest.`
				: "";
			out[i] = {
				...m,
				content: [
					{
						type: "text",
						text: `${head}\n[Cut at the handoff to save context: showing lines 1-${shown} of ${total}.${where}]`,
					},
				],
			};
		}
		return { messages: out as never };
	});
}

function textOf(m: Msg): string {
	return Array.isArray(m.content)
		? (m.content as { type?: string; text?: string }[])
				.filter((p) => p.type === "text")
				.map((p) => p.text ?? "")
				.join("\n")
		: String(m.content ?? "");
}

/**
 * Splits a budget across items: items under an equal share keep their whole size, and what they
 * leave is shared among the larger ones.
 */
export function fairShares(sizes: readonly number[], budget: number): number[] {
	const shares = sizes.map(() => 0);
	let left = Math.max(0, budget);
	let open = sizes.map((_, k) => k);
	while (open.length > 0) {
		const each = Math.floor(left / open.length);
		const small = open.filter((k) => (sizes[k] ?? 0) <= each);
		if (small.length === 0) {
			for (const k of open) shares[k] = each;
			break;
		}
		for (const k of small) {
			shares[k] = sizes[k] ?? 0;
			left -= sizes[k] ?? 0;
		}
		open = open.filter((k) => !small.includes(k));
	}
	return shares;
}

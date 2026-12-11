import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAnchor } from "../src/anchor/anchor.ts";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { registerHandoff, type WriteRequest } from "../src/handoff/index.ts";
import {
	buildNote,
	clipTranscript,
	filesTouched,
	latestRequest,
	notePlan,
	noteTask,
	signature,
	toolsInUse,
} from "../src/handoff/note.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { formatSummary, summarizeSession } from "../src/telemetry/stats.ts";
import { fakePi } from "./fake-pi.ts";

type Msg = Record<string, unknown> & { role: string };
const user = (text: string): Msg => ({ role: "user", content: text });
const call = (id: string, name: string, args: unknown): Msg => ({
	role: "assistant",
	content: [{ type: "toolCall", id, name, arguments: args }],
});
const result = (id: string, name: string, text: string, isError = false): Msg => ({
	role: "toolResult",
	toolCallId: id,
	toolName: name,
	content: [{ type: "text", text }],
	isError,
});

describe("note parts", () => {
	it("round-trips the task and plan through the note", () => {
		const note = buildNote({
			task: "Fix the login bug.\n\nIt fails on Safari.",
			plan: [
				{ text: "find it", status: "done" },
				{ text: "fix it", status: "doing" },
				{ text: "test it", status: "todo" },
			],
			body: "Status and next step:\nfixing",
			files: { read: ["a.ts"], changed: ["b.ts"] },
			tools: ["mcp__docs__query(query, limit?)"],
		});
		expect(note.startsWith("<handoff>\n")).toBe(true);
		expect(noteTask(note)).toBe("Fix the login bug.\n\nIt fails on Safari.");
		expect(notePlan(note)).toEqual([
			{ text: "find it", status: "done" },
			{ text: "fix it", status: "doing" },
			{ text: "test it", status: "todo" },
		]);
		expect(note).toContain("Files changed: b.ts\nFiles read: a.ts");
		expect(note).toContain("Tools in use (call them directly):\nmcp__docs__query(query, limit?)");
	});

	it("finds the latest request, skipping anchors", () => {
		expect(
			latestRequest([user("first"), user("second"), user("<task_anchor>\nTask: x\n</task_anchor>")]),
		).toBe("second");
	});

	it("lists files read and changed by successful calls, newest first", () => {
		const msgs = [
			call("1", "read", { path: "a.ts" }),
			result("1", "read", "ok"),
			call("2", "edit", { path: "a.ts" }),
			result("2", "edit", "ok"),
			call("3", "read", { path: "c.ts" }),
			result("3", "read", "missing", true),
			call("4", "read", { path: "d.ts" }),
			result("4", "read", "ok"),
		];
		expect(filesTouched(msgs)).toEqual({ read: ["d.ts"], changed: ["a.ts"] });
	});

	it("lists tools outside the allowlist that worked, as signatures", () => {
		const msgs = [
			call("1", "mcp__docs__query", {}),
			result("1", "mcp__docs__query", "ok"),
			call("2", "mcp__web__fetch", {}),
			result("2", "mcp__web__fetch", "failed", true),
			call("3", "read", {}),
			result("3", "read", "ok"),
		];
		const tools = [
			{
				name: "mcp__docs__query",
				parameters: { properties: { query: {}, limit: {} }, required: ["query"] },
			},
		];
		expect(toolsInUse(msgs, new Set(["read"]), tools)).toEqual(["mcp__docs__query(query, limit?)"]);
		expect(signature({ name: "x" })).toBe("x()");
	});

	it("clips long transcripts keeping the start and most of the end", () => {
		const text = `START${"x".repeat(10000)}END`;
		const out = clipTranscript(text, 1000);
		expect(out.length).toBe(1000);
		expect(out.startsWith("START")).toBe(true);
		expect(out.endsWith("END")).toBe(true);
	});
});

describe("handoff hook", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "fw-handoff-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	const conversation = (): Msg[] => [
		user("Find why the build fails and fix it."),
		call("p", "plan", {
			steps: [
				{ text: "find the error", status: "done" },
				{ text: "fix it", status: "doing" },
			],
		}),
		result("p", "plan", "Plan saved"),
		call("r1", "read", { path: "src/a.ts" }),
		result("r1", "read", "x".repeat(4000)),
		call("e1", "edit", { path: "src/a.ts" }),
		result("e1", "edit", "ok"),
		call("b1", "bash", { command: "npm run build" }),
		result("b1", "bash", "y".repeat(5000)),
	];

	function setup(
		write = vi.fn(async (_req: WriteRequest) => ({ text: "Status and next step:\nrun the build again" })),
	) {
		const pi = fakePi();
		const bus = new EventBus();
		const events: FeatherweightEvents["handoff"][] = [];
		bus.on("handoff", (e) => events.push(e));
		const settings = mergeSettings(DEFAULT_SETTINGS, { masking: { outputsDir: dir } });
		registerHandoff(pi.api, settings, bus, { write, counter: () => async () => undefined });
		const abort = vi.fn();
		const ctx = {
			model: { id: "m", contextWindow: 10000 },
			hasUI: false,
			abort,
			sessionManager: { getSessionId: () => "s1" },
		};
		const msgs = conversation();
		const entries = msgs.map((m, i) => ({ id: `e${i}`, type: "message", message: m }));
		const compact = async (over: Record<string, unknown> = {}) => {
			const [h] = pi.handlers.get("session_before_compact") ?? [];
			return (await h?.(
				{
					reason: "threshold",
					customInstructions: undefined,
					signal: new AbortController().signal,
					branchEntries: entries,
					preparation: {
						messagesToSummarize: msgs.slice(0, 5),
						turnPrefixMessages: [],
						firstKeptEntryId: "e5",
						tokensBefore: 8000,
						previousSummary: undefined,
					},
					...over,
				},
				ctx,
			)) as { cancel?: boolean; compaction?: { summary: string; firstKeptEntryId: string } } | undefined;
		};
		const fire = (name: string) => pi.emit(name, {}, ctx);
		return { pi, compact, write, events, abort, ctx, fire };
	}

	it("waits until the threshold, then writes a note and keeps only the last reply", async () => {
		const { compact, write, events } = setup();
		expect(await compact({ preparation: { ...preparationAt(7000) } })).toEqual({ cancel: true });

		const r = await compact();
		expect(r?.compaction?.firstKeptEntryId).toBe("e7");
		const note = r?.compaction?.summary ?? "";
		expect(noteTask(note)).toBe("Find why the build fails and fix it.");
		expect(notePlan(note)?.map((s) => s.status)).toEqual(["done", "doing"]);
		expect(note).toContain("Status and next step:\nrun the build again");
		expect(note).toContain("Files changed: src/a.ts");
		// 10% of 10,000 tokens at 4 characters per token.
		expect(note.length).toBeLessThanOrEqual(4000);
		// The writer saw everything since the last compaction, including what pi would have kept.
		const req = write.mock.calls[0]?.[0] as WriteRequest;
		expect(req.user).toContain("npm run build");
		expect(req.user).toContain("Find why the build fails");
		expect(events).toEqual([
			{ reason: "threshold", noteTokens: expect.any(Number), tokensBefore: 8000, modelWritten: true },
		]);
	});

	it("keeps the harness parts when the model fails", async () => {
		const { compact, events } = setup(vi.fn(async () => Promise.reject(new Error("down"))));
		const note = (await compact())?.compaction?.summary ?? "";
		expect(noteTask(note)).toBe("Find why the build fails and fix it.");
		expect(note).toContain("The note writer failed");
		expect(events[0]?.modelWritten).toBe(false);
	});

	it("trims a note the model wrote too long", async () => {
		const { compact } = setup(vi.fn(async () => ({ text: `Status and next step:\n${"z".repeat(20000)}` })));
		const note = (await compact())?.compaction?.summary ?? "";
		expect(note.length).toBeLessThanOrEqual(4000);
		expect(noteTask(note)).toBe("Find why the build fails and fix it.");
		expect(note).toContain("z\n[...]");
	});

	it("stops the turn after too many handoffs without a new prompt", async () => {
		const { compact, abort, fire } = setup();
		for (let i = 0; i < 3; i++) expect((await compact())?.compaction).toBeDefined();
		expect(await compact()).toEqual({ cancel: true });
		expect(abort).toHaveBeenCalledTimes(1);
		expect((await compact({ reason: "manual" }))?.compaction).toBeDefined();
		await fire("before_agent_start");
		expect((await compact())?.compaction).toBeDefined();
	});

	it("passes /compact instructions to the writer", async () => {
		const { compact, write } = setup();
		await compact({ reason: "manual", customInstructions: "the auth changes" });
		expect((write.mock.calls[0]?.[0] as WriteRequest | undefined)?.user).toContain(
			"focus on: the auth changes",
		);
	});

	function preparationAt(tokensBefore: number) {
		return {
			messagesToSummarize: [],
			turnPrefixMessages: [],
			firstKeptEntryId: "e5",
			tokensBefore,
		};
	}

	it("moves large kept tool results out of context after a handoff", async () => {
		const { pi, ctx } = setup();
		const note = buildNote({ task: "t", body: "b", files: { read: [], changed: [] }, tools: [] });
		const messages = [
			{ role: "compactionSummary", summary: note, tokensBefore: 8000, timestamp: 1 },
			call("b1", "bash", { command: "npm run build" }),
			result("b1", "bash", "y".repeat(5000)),
		];
		const [h] = pi.handlers.get("context") ?? [];
		const r = (await h?.({ messages }, ctx)) as { messages: Msg[] };
		const text = (r.messages[2]?.content as { text: string }[] | undefined)?.[0]?.text ?? "";
		const saved = join(dir, "s1", "b1.full.txt");
		expect(text).toContain("This bash output was moved out of context at the handoff");
		expect(text).toContain(saved);
		expect(readFileSync(saved, "utf8")).toBe("y".repeat(5000));

		// Small results, and summaries that are not handoffs, are left alone.
		expect(
			await h?.({ messages: [messages[0], messages[1], result("b1", "bash", "small")] }, ctx),
		).toBeUndefined();
		expect(
			await h?.(
				{ messages: [{ role: "compactionSummary", summary: "## Goal" }, messages[1], messages[2]] },
				ctx,
			),
		).toBeUndefined();
		expect(existsSync(join(dir, "s1"))).toBe(true);
	});

	it("can be switched off", () => {
		const pi = fakePi();
		registerHandoff(pi.api, mergeSettings(DEFAULT_SETTINGS, { handoff: { enabled: false } }));
		expect(pi.handlers.size).toBe(0);
	});
});

describe("anchor after a handoff", () => {
	it("takes the task and plan from the note when the old messages are gone", () => {
		const note = buildNote({
			task: "Ship the release.",
			plan: [{ text: "tag it", status: "doing" }],
			body: "b",
			files: { read: [], changed: [] },
			tools: [],
		});
		const text = buildAnchor(
			[{ role: "compactionSummary", summary: note }, call("x", "bash", {}), result("x", "bash", "ok")],
			{ maxChars: 2000, planTool: true },
		);
		expect(text).toContain("Task: Ship the release.");
		expect(text).toContain("Plan (0/1 done):\n[>] tag it");
	});
});

describe("handoff stats", () => {
	it("summarizes handoffs", () => {
		const t = "2026-01-01T00:00:00Z";
		const records = [
			{
				t,
				ev: "call",
				session: "s",
				model: "m",
				slots: { system: 1, tools: 1, turns: 1 },
				prompt: 3,
				cached: 0,
				out: 1,
			},
			{ t, ev: "handoff", session: "s", reason: "threshold", note: 3000, before: 48000, model: true },
			{ t, ev: "handoff", session: "s", reason: "threshold", note: 2000, before: 50000, model: false },
		];
		expect(formatSummary(summarizeSession(records as never, "s"))).toContain(
			"Handoffs: 2, notes avg 2500 tokens, replacing avg 49000 tokens of context, 1 written without the model",
		);
	});
});

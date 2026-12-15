import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAnchor } from "../src/anchor/anchor.ts";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { fairShares, registerHandoff, type WriteRequest } from "../src/handoff/index.ts";
import {
	buildNote,
	cleanBody,
	clipTranscript,
	filesTouched,
	mayHaveChanged,
	pendingCalls,
	signature,
	toolsInUse,
	withoutPending,
} from "../src/handoff/note.ts";
import { registerRequestRewrite } from "../src/request/index.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { formatSummary, summarizeSession } from "../src/telemetry/stats.ts";
import { notePlan, noteTask } from "../src/transcript.ts";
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
	it("puts the task and plan first, then the model's sections, files and tools", () => {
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
		expect(note).toContain(
			"<task>\nFix the login bug.\n\nIt fails on Safari.\n</task>\n\n" +
				"Plan (1/3 done):\n<plan>\n[x] find it\n[>] fix it\n[ ] test it\n</plan>\n\nStatus and next step:\nfixing",
		);
		expect(note).toContain("Files changed: b.ts\nFiles read: a.ts");
		expect(note).toContain("Tools in use (call them directly):\nmcp__docs__query(query, limit?)");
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
		const active = new Set(["read", "mcp__docs__query", "mcp__web__fetch"]);
		expect(toolsInUse(msgs, ["read"], tools, active)).toEqual(["mcp__docs__query(query, limit?)"]);
		expect(signature({ name: "x" })).toBe("x()");
	});

	it("leaves out tools allowed through an allowlist pattern", () => {
		const msgs = [
			call("1", "mcp__docs__query", {}),
			result("1", "mcp__docs__query", "ok"),
			call("2", "mcp__web__fetch", {}),
			result("2", "mcp__web__fetch", "ok"),
		];
		const active = new Set(["mcp__docs__query", "mcp__web__fetch"]);
		expect(toolsInUse(msgs, ["mcp__docs__*"], [], active)).toEqual(["mcp__web__fetch()"]);
	});

	it("leaves out tools that have been unloaded", () => {
		const msgs = [
			call("1", "mcp__docs__query", {}),
			result("1", "mcp__docs__query", "ok"),
			call("2", "mcp__web__fetch", {}),
			result("2", "mcp__web__fetch", "ok"),
		];
		expect(toolsInUse(msgs, [], [], new Set(["mcp__web__fetch"]))).toEqual(["mcp__web__fetch()"]);
	});

	it("lists at most 8 loaded tools, most recent first", () => {
		const names = Array.from({ length: 10 }, (_, i) => `t${i}`);
		const msgs = names.flatMap((n) => [call(n, n, {}), result(n, n, "ok")]);
		const out = toolsInUse(msgs, [], [], new Set(names));
		expect(out).toEqual(
			names
				.slice(2)
				.reverse()
				.map((n) => `${n}()`),
		);
	});

	it("clips long transcripts keeping the start and most of the end", () => {
		const text = `START${"x".repeat(10000)}END`;
		const out = clipTranscript(text, 1000);
		expect(out.length).toBe(1000);
		expect(out.startsWith("START")).toBe(true);
		expect(out.endsWith("END")).toBe(true);
	});
});

describe("note cleanup", () => {
	it("finds unread results and look-only turns", () => {
		const msgs = [
			user("go"),
			call("g", "grep", { pattern: "foo" }),
			result("g", "grep", "a.ts:1"),
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "r1", name: "read", arguments: { path: "a.ts" } },
					{ type: "toolCall", id: "r2", name: "read", arguments: { path: "b.ts" } },
				],
			},
			result("r1", "read", "A"),
			result("r2", "read", "B"),
		];
		expect(pendingCalls(msgs)).toEqual(["read a.ts", "read b.ts"]);
		expect(withoutPending(msgs)).toHaveLength(4);
		expect(pendingCalls(withoutPending(msgs))).toEqual([]);
		expect(mayHaveChanged(msgs)).toBe(false);
		expect(mayHaveChanged([...msgs, call("b", "bash", { command: "rm x" }), result("b", "bash", "")])).toBe(
			true,
		);
		// A failed edit changed nothing.
		expect(
			mayHaveChanged([...msgs, call("e", "edit", { path: "a.ts" }), result("e", "edit", "no", true)]),
		).toBe(false);
	});

	it("keeps section heads and other sections when clearing changes", () => {
		const body =
			"Status and next step:\nfix it\n\nChanges made:\n- read a.ts\n- read b.ts\n\nDead ends:\nnone";
		expect(cleanBody(body, { noChanges: true })).toBe(
			"Status and next step:\nfix it\n\nChanges made:\nnone\n\nDead ends:\nnone",
		);
		expect(cleanBody(body, { noChanges: false })).toBe(body);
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
		// Only the cut rewrites these Requests: the Anchor and Masking are off.
		const settings = mergeSettings(DEFAULT_SETTINGS, {
			outputs: { dir },
			anchor: { enabled: false },
			masking: { enabled: false },
		});
		registerHandoff(pi.api, settings, bus, { write, counter: () => async () => undefined });
		registerRequestRewrite(pi.api, settings, bus);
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

	const SECTIONS =
		"Status and next step:\nfixing the build\n\nFacts established:\n- the error is in a.ts\n\nChanges made:\n- edited a.ts\n\nDead ends:\n- reinstalling";

	function bigState(steps: number, files: number, notDone = 20): Msg[] {
		const msgs: Msg[] = [
			user("Find why the build fails and fix it."),
			call("p", "plan", {
				steps: Array.from({ length: steps }, (_, i) => ({
					text: `step ${i} ${"w".repeat(80)}`,
					status: i >= steps - notDone ? (i === steps - notDone ? "doing" : "todo") : "done",
				})),
			}),
			result("p", "plan", "Plan saved"),
		];
		for (let i = 0; i < files; i++) {
			msgs.push(call(`f${i}`, "read", { path: `src/some/deep/dir/file-number-${i}.ts` }));
			msgs.push(result(`f${i}`, "read", "ok"));
		}
		return msgs;
	}

	it("keeps the model's parts and the budget under a Plan that fills the note", async () => {
		const { compact } = setup(vi.fn(async (_req: WriteRequest) => ({ text: SECTIONS })));
		const r = await compact({
			preparation: {
				messagesToSummarize: bigState(200, 300),
				turnPrefixMessages: [],
				firstKeptEntryId: "e5",
				tokensBefore: 8000,
				previousSummary: undefined,
			},
		});
		const note = r?.compaction?.summary ?? "";
		for (const part of [
			"Status and next step:\nfixing the build",
			"Facts established:\n- the error is in a.ts",
			"Changes made:\n- edited a.ts",
			"Dead ends:\n- reinstalling",
		])
			expect(note).toContain(part);
		expect(note.length).toBeLessThanOrEqual(4000);
		expect(note).toMatch(/Plan clipped: 180 done steps left out/);
		expect(note).toMatch(/Files read: .*and \d+ more/);
	});

	it("keeps every step that is not done in the Plan across two handoffs", async () => {
		const { compact } = setup(vi.fn(async (_req: WriteRequest) => ({ text: SECTIONS })));
		const prep = (msgs: Msg[], previousSummary?: string) => ({
			preparation: {
				messagesToSummarize: msgs,
				turnPrefixMessages: [],
				firstKeptEntryId: "e5",
				tokensBefore: 8000,
				previousSummary,
			},
		});
		const first = (await compact(prep(bigState(200, 10, 30))))?.compaction?.summary ?? "";
		const second =
			(await compact(prep([{ role: "user", content: "and then?" } as Msg], first)))?.compaction?.summary ??
			"";
		const plan = notePlan(second) ?? [];
		expect(plan.filter((s) => s.status !== "done")).toHaveLength(30);
		for (let i = 170; i < 200; i++) expect(plan.some((s) => s.text.startsWith(`step ${i} `))).toBe(true);
		expect(second).toMatch(/Plan clipped/);
	});

	it("leaves a note with a short Plan unchanged", () => {
		const plan = [
			{ text: "find it", status: "done" as const },
			{ text: "fix it", status: "todo" as const },
		];
		const note = buildNote({
			plan,
			body: "b",
			files: { read: ["a.ts"], changed: [] },
			tools: [],
			planChars: 1000,
			fileChars: 1000,
		});
		expect(note).toBe(buildNote({ plan, body: "b", files: { read: ["a.ts"], changed: [] }, tools: [] }));
		expect(note).not.toContain("clipped");
	});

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
		// The build output the model has not read yet stays out of the writer's input and is
		// flagged in the note, which the kept result follows.
		expect(req.user).not.toContain("yyyy");
		expect(req.user).toContain("(bash npm run build) have results it has not read yet");
		expect(req.user).toContain("Files the assistant changed with edit or write: src/a.ts.");
		expect(req.system).toContain("You are not the assistant in the conversation");
		expect(note).toContain(
			"Your last tool calls (bash npm run build) returned the results that follow this note. You have not read them yet",
		);
		expect(events).toEqual([{ reason: "threshold", note: expect.any(Number), before: 8000, model: true }]);
	});

	it("drops lines about the note and clears changes when nothing could have changed", async () => {
		const pi = fakePi();
		const write = vi.fn(async () => ({
			text: "Status and next step:\nRead a.ts; next step is to write the handoff note sections.\n\nFacts established:\n- a.ts exports x\n\nChanges made:\n- Read src/a.ts\n\nDead ends:\nnone",
		}));
		registerHandoff(pi.api, DEFAULT_SETTINGS, undefined, { write, counter: () => async () => undefined });
		const msgs = [
			user("What does a.ts export?"),
			call("r1", "read", { path: "src/a.ts" }),
			result("r1", "read", "export const x = 1;"),
			{ role: "assistant", content: [{ type: "text", text: "It exports x." }] },
		];
		const entries = msgs.map((m, i) => ({ id: `e${i}`, type: "message", message: m }));
		const [h] = pi.handlers.get("session_before_compact") ?? [];
		const r = (await h?.(
			{
				reason: "manual",
				signal: new AbortController().signal,
				branchEntries: entries,
				preparation: {
					messagesToSummarize: msgs,
					turnPrefixMessages: [],
					firstKeptEntryId: "e3",
					tokensBefore: 9000,
				},
			},
			{
				model: { id: "m", contextWindow: 10000 },
				hasUI: false,
				abort: vi.fn(),
				sessionManager: { getSessionId: () => "s" },
			},
		)) as { compaction: { summary: string } };
		const note = r.compaction.summary;
		expect(note).not.toContain("handoff note sections");
		expect(note).toContain("Status and next step:\n\nFacts established:\n- a.ts exports x");
		expect(note).toContain("Changes made:\nnone\n\nDead ends:");
		expect(note).not.toContain("Your last tool calls");
	});

	it("keeps the harness parts when the model fails", async () => {
		const { compact, events } = setup(vi.fn(async () => Promise.reject(new Error("down"))));
		const note = (await compact())?.compaction?.summary ?? "";
		expect(noteTask(note)).toBe("Find why the build fails and fix it.");
		expect(note).toContain("The note writer failed");
		expect(events[0]?.model).toBe(false);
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

	it("keeps unread tool results after a handoff, cutting large ones to a shared budget", async () => {
		const { pi, ctx, fire } = setup();
		await fire("session_start");
		const note = buildNote({ task: "t", body: "b", files: { read: [], changed: [] }, tools: [] });
		const big = Array.from({ length: 400 }, (_, i) => `line ${i} ${"y".repeat(30)}`).join("\n");
		const messages = [
			{ role: "compactionSummary", summary: note, tokensBefore: 8000, timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "r1", name: "read", arguments: { path: "small.ts" } },
					{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "npm run build" } },
				],
			},
			result("r1", "read", "export const x = 1;"),
			result("b1", "bash", big),
		];
		const sent = (await pi.request(messages, ctx)) as Msg[];
		const textAt = (i: number) => (sent[i]?.content as { text: string }[] | undefined)?.[0]?.text ?? "";
		// The small result stays whole; the large one keeps its start, within the budget.
		expect(textAt(2)).toBe("export const x = 1;");
		const text = textAt(3);
		const saved = join(dir, "s1", "b1.full.txt");
		expect(text.startsWith("line 0 ")).toBe(true);
		expect(text).toMatch(/\[Cut at the handoff to save context: showing lines 1-\d+ of 400\./);
		expect(text).toContain(saved);
		expect(text.length).toBeLessThan(4200);
		expect(readFileSync(saved, "utf8")).toBe(big);

		// Results within the budget, and summaries that are not handoffs, are left alone.
		const small = [messages[0], messages[1], result("b1", "bash", "small")];
		expect(await pi.request(small, ctx)).toBe(small);
		const notHandoff = [
			{ role: "compactionSummary", summary: "## Goal" },
			messages[1],
			messages[2],
			messages[3],
		];
		expect(await pi.request(notHandoff, ctx)).toBe(notHandoff);
		expect(existsSync(join(dir, "s1"))).toBe(true);
	});

	it("splits the budget fairly", () => {
		expect(fairShares([10, 500, 1000], 600)).toEqual([10, 295, 295]);
		expect(fairShares([10, 20], 600)).toEqual([10, 20]);
		expect(fairShares([], 600)).toEqual([]);
	});

	it("can be switched off", () => {
		const pi = fakePi();
		registerHandoff(pi.api, mergeSettings(DEFAULT_SETTINGS, { handoff: { enabled: false } }));
		expect(pi.handlers.size).toBe(0);
	});
});

describe("earlier requests in the note", () => {
	const reply = (text: string): Msg => ({ role: "assistant", content: [{ type: "text", text }] });

	async function handoff(msgs: Msg[], previousSummary?: string) {
		const pi = fakePi();
		const write = vi.fn(async () => ({ text: "Status and next step:\nkeep going" }));
		registerHandoff(pi.api, DEFAULT_SETTINGS, undefined, { write, counter: () => async () => undefined });
		const entries = msgs.map((m, i) => ({ id: `e${i}`, type: "message", message: m }));
		const [h] = pi.handlers.get("session_before_compact") ?? [];
		const r = (await h?.(
			{
				reason: "manual",
				signal: new AbortController().signal,
				branchEntries: entries,
				preparation: {
					messagesToSummarize: msgs,
					turnPrefixMessages: [],
					firstKeptEntryId: `e${msgs.length - 1}`,
					tokensBefore: 9000,
					previousSummary,
				},
			},
			{
				model: { id: "m", contextWindow: 10000 },
				hasUI: false,
				abort: vi.fn(),
				sessionManager: { getSessionId: () => "s" },
			},
		)) as { compaction: { summary: string } };
		return r.compaction.summary;
	}

	const taskSection = (note: string) => /Task \([\s\S]*?(?=\n\nStatus and next step)/.exec(note)?.[0] ?? "";

	it("shows both requests after two prompts, the latest last and as written", async () => {
		const note = await handoff([
			user("Fix the login bug on Safari."),
			reply("Looking."),
			user("continue"),
			reply("Still looking."),
		]);
		expect(noteTask(note)).toBe("continue");
		const section = taskSection(note);
		expect(section).toContain("- Fix the login bug on Safari.");
		expect(section.indexOf("Fix the login bug")).toBeLessThan(section.indexOf("<task>\ncontinue\n</task>"));
	});

	it("still carries the first note's Task after a second handoff", async () => {
		const first = await handoff([user("Fix the login bug."), reply("ok"), user("yes, do that"), reply("ok")]);
		const second = await handoff([reply("working")], first);
		expect(noteTask(second)).toBe("yes, do that");
		expect(second).toContain("- Fix the login bug.");

		const third = await handoff([user("now add tests"), reply("ok")], second);
		expect(noteTask(third)).toBe("now add tests");
		expect(third).toContain("- Fix the login bug.\n- yes, do that");
	});

	it("keeps the Task section within its share of the note", async () => {
		const msgs: Msg[] = [];
		for (let i = 0; i < 30; i++) msgs.push(user(`request ${i} ${"w".repeat(300)}`), reply("ok"));
		msgs.push(user("the latest request"), reply("ok"));
		const note = await handoff(msgs);
		// 30% of a 10% note of a 10,000-token window, at 4 characters per token.
		expect(taskSection(note).length).toBeLessThanOrEqual(1200);
		expect(noteTask(note)).toBe("the latest request");
		expect(note).toContain("request 29 ");
		expect(note).not.toContain("request 0 ");
		expect(note).toMatch(/\d+ older requests? left out/);
	});

	it("leaves a single-prompt note as it was", async () => {
		const note = await handoff([user("Fix it."), reply("ok")]);
		expect(note).toContain("Task (the user's latest request, as written):\n<task>\nFix it.\n</task>");
		expect(note).not.toContain("<earlier>");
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

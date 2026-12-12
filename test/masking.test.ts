import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { maskBoundary, maskMessages, placeholder } from "../src/masking/mask.ts";
import { OutputStore } from "../src/outputs/index.ts";
import { registerRequestRewrite } from "../src/request/index.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { registerTools } from "../src/tools/index.ts";
import { fakePi } from "./fake-pi.ts";

type Msg = { role: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean };

const long = (n: number) => Array.from({ length: n }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");

/** A conversation with `turns` assistant turns, each calling one tool with a long result. */
function convo(turns: number, result: (i: number) => Partial<Msg> = () => ({})): Msg[] {
	const msgs: Msg[] = [{ role: "user", content: "task" }];
	for (let i = 0; i < turns; i++) {
		msgs.push({
			role: "assistant",
			content: [{ type: "toolCall", id: `c${i}`, name: "read", arguments: {} }],
		});
		msgs.push({
			role: "toolResult",
			toolCallId: `c${i}`,
			toolName: "read",
			content: [{ type: "text", text: long(20) }],
			...result(i),
		});
	}
	return msgs;
}

const opts = { keepTurns: 10, batchTurns: 5, minChars: 300, keepTools: new Set(["tool_search"]) };
const textOf = (m: Msg | undefined) => ((m?.content ?? []) as { text: string }[])[0]?.text ?? "";

describe("maskBoundary", () => {
	it("advances in batches once more than keepTurns turns exist", () => {
		expect(maskBoundary(10, 10, 5)).toBe(0);
		expect(maskBoundary(14, 10, 5)).toBe(0);
		expect(maskBoundary(15, 10, 5)).toBe(5);
		expect(maskBoundary(19, 10, 5)).toBe(5);
		expect(maskBoundary(20, 10, 5)).toBe(10);
		expect(maskBoundary(3, 0, 1)).toBe(3);
		expect(maskBoundary(7, 2, 0)).toBe(5);
	});
});

describe("maskMessages", () => {
	it("hides tool output before the boundary and keeps the calls", () => {
		const saved: string[] = [];
		const msgs = convo(16);
		const r = maskMessages(msgs, opts, (id) => {
			saved.push(id);
			return `/out/${id}.txt`;
		});
		expect(r.boundary).toBe(5);
		expect(r.changed).toBe(true);
		expect(r.hidden.map((h) => h.toolCallId)).toEqual(["c0", "c1", "c2", "c3", "c4"]);
		expect(saved).toEqual(["c0", "c1", "c2", "c3", "c4"]);
		expect(textOf(r.messages[2])).toBe(
			"[Output hidden to save context (20 lines). Full text saved to /out/c0.txt; read that file if you need it again.]",
		);
		expect(textOf(r.messages[12])).toContain("line 0"); // turn 5 stays whole
		expect(r.messages[1]).toBe(msgs[1]); // assistant calls untouched
		expect(textOf(msgs[2] as Msg)).toContain("line 0"); // input not mutated
	});

	it("keeps short outputs and tool_search results", () => {
		const r = maskMessages(
			convo(15, (i) =>
				i === 0 ? { content: [{ type: "text", text: "short" }] } : i === 1 ? { toolName: "tool_search" } : {},
			),
			opts,
			() => undefined,
		);
		expect(r.hidden.map((h) => h.toolCallId)).toEqual(["c2", "c3", "c4"]);
		expect(textOf(r.messages[2])).toBe("short");
	});

	it("is stable between batches, so the cached prefix does not change", () => {
		const a = maskMessages(convo(15), opts, () => "/p");
		const b = maskMessages(convo(19), opts, () => "/p");
		expect(b.messages.slice(0, a.messages.length)).toEqual(a.messages);
		expect(maskMessages(convo(14), opts, () => "/p").changed).toBe(false);
	});

	it("describes errors and images", () => {
		expect(placeholder("a\nb", 2, undefined, true)).toBe(
			"[Error output hidden to save context (2 lines, 2 images).]",
		);
	});
});

describe("masking hooks", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "fw-mask-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	const ctx = { model: { id: "m" }, sessionManager: { getSessionId: () => "sess/1" } };

	it("rewrites the request, saves outputs and reports each batch once", async () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, { masking: { trigger: "turns" }, outputs: { dir } });
		const pi = fakePi();
		const bus = new EventBus();
		const masks: FeatherweightEvents["mask"][] = [];
		bus.on("mask", (e) => masks.push(e));
		registerRequestRewrite(pi.api, settings, bus);
		await pi.emit("session_start", { reason: "startup" }, ctx);

		const run = (turns: number) => pi.request(convo(turns), ctx);
		const unmasked = convo(12);
		expect(await pi.request(unmasked, ctx)).toBe(unmasked);
		const out = await run(15);
		expect(textOf(out[2])).toContain("Full text saved to");
		const file = join(dir, "sess_1", "c0.txt");
		expect(readFileSync(file, "utf8")).toBe(long(20));
		await run(16);
		await run(20);
		expect(masks.map((m) => m.boundary)).toEqual([5, 10]);
		expect(masks[0]?.hidden).toBe(5);
		expect(masks[0]?.saved).toBeGreaterThan(0);
	});

	it("uses a model's own keepTurns", async () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, {
			masking: { trigger: "turns" },
			outputs: { dir },
			models: { m: { keepTurns: 2 } },
		});
		const pi = fakePi();
		registerRequestRewrite(pi.api, settings, new EventBus());
		await pi.emit("session_start", { reason: "startup" }, ctx);
		const out = await pi.request(convo(7), ctx);
		expect(textOf(out[2])).toContain("hidden");
	});

	it("leaves the request alone when disabled", async () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, {
			masking: { enabled: false, trigger: "turns" },
			outputs: { dir },
		});
		const pi = fakePi();
		const bus = new EventBus();
		const masks: FeatherweightEvents["mask"][] = [];
		bus.on("mask", (e) => masks.push(e));
		registerRequestRewrite(pi.api, settings, bus);
		await pi.emit("session_start", { reason: "startup" }, ctx);
		const msgs = convo(20);
		expect(await pi.request(msgs, ctx)).toBe(msgs);
		expect(masks).toEqual([]);
	});
});

describe("idle unloading", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "fw-idle-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	const MCP = [
		{ name: "mcp__docs__query", description: "Query library docs", exposure: "deferred" as const },
		{
			name: "mcp__docs__resolve",
			description: "Resolve a library id for docs",
			exposure: "deferred" as const,
		},
	];

	const setup = (overrides: Parameters<typeof mergeSettings<typeof DEFAULT_SETTINGS>>[1] = {}) => {
		// Load every match, so these tests do not depend on ranking scores.
		const base = mergeSettings(DEFAULT_SETTINGS, {
			tools: { minRelativeScore: 0 },
			masking: { trigger: "turns" },
			outputs: { dir },
		});
		const settings = mergeSettings(base, overrides);
		const pi = fakePi([{ name: "read", description: "Read a file" }, ...MCP]);
		const bus = new EventBus();
		const unloads: string[][] = [];
		bus.on("unload", (e) => unloads.push(e.tools));
		// The store is passed in, so a session can start without a session id.
		const outputs = new OutputStore(settings.outputs);
		registerTools(pi.api, settings, bus, registerRequestRewrite(pi.api, settings, bus, { outputs }));
		const ctx = { model: { id: "m" } };
		/** Simulates one request with `turns` assistant turns in context, then the turn ending. */
		const turn = async (turns: number, call?: string) => {
			await pi.emit("context", { messages: convo(turns) }, ctx);
			if (call) await pi.emit("tool_execution_end", { toolName: call }, ctx);
			await pi.emit("turn_end", {}, ctx);
		};
		const search = (query: string) => pi.tools.get("tool_search")?.execute?.("id", { query });
		return { pi, unloads, turn, search };
	};

	it("unloads idle loaded tools only on the turn before a masking batch", async () => {
		const { pi, unloads, turn, search } = setup();
		await pi.emit("session_start", { reason: "startup" });
		await turn(1);
		await search("query library docs");
		expect(pi.active()).toContain("mcp__docs__query");
		// Loaded at turn 1. Idle for 10 turns by turn 11, but the next batch starts at 15.
		for (let t = 2; t <= 13; t++) await turn(t);
		expect(pi.active()).toContain("mcp__docs__query");
		await turn(14); // the next request (15 turns) starts a masking batch
		expect(pi.active()).not.toContain("mcp__docs__query");
		expect(pi.active()).toContain("read");
		expect(unloads).toEqual([["mcp__docs__query", "mcp__docs__resolve"]]);

		// Still registered as deferred, so the catalog can load it again.
		expect(pi.tools.get("mcp__docs__query")?.exposure).toBe("deferred");
		const again = (await search("query library docs")) as { details: { loaded: string[] } };
		expect(again.details.loaded).toContain("mcp__docs__query");
		expect(pi.active()).toContain("mcp__docs__query");
		await turn(15);
		expect(pi.active()).toContain("mcp__docs__query"); // idle count restarted on reload
	});

	it("keeps a tool that was used recently", async () => {
		const { pi, unloads, turn, search } = setup();
		await pi.emit("session_start", { reason: "startup" });
		await turn(1);
		await search("query library docs");
		for (let t = 2; t <= 13; t++) await turn(t, t === 8 ? "mcp__docs__query" : undefined);
		await turn(14);
		expect(pi.active()).toContain("mcp__docs__query");
		expect(pi.active()).not.toContain("mcp__docs__resolve");
		expect(unloads).toEqual([["mcp__docs__resolve"]]);
	});

	it("unloads whenever idle when masking is off, and never when idleTurns is 0", async () => {
		const off = setup({ masking: { enabled: false }, tools: { idleTurns: 3 } });
		await off.pi.emit("session_start", { reason: "startup" });
		await off.turn(1);
		await off.search("query library docs");
		await off.turn(2);
		expect(off.pi.active()).toContain("mcp__docs__query");
		await off.turn(3); // the next request is 3 turns after the load
		expect(off.pi.active()).not.toContain("mcp__docs__query");

		const never = setup({ tools: { idleTurns: 0 } });
		await never.pi.emit("session_start", { reason: "startup" });
		await never.turn(1);
		await never.search("query library docs");
		for (let t = 2; t <= 30; t++) await never.turn(t);
		expect(never.pi.active()).toContain("mcp__docs__query");
	});

	it("restarts idle counts after a compaction shortens the context", async () => {
		const { pi, turn, search } = setup({ masking: { enabled: false }, tools: { idleTurns: 5 } });
		await pi.emit("session_start", { reason: "startup" });
		await turn(20);
		await search("query library docs");
		await turn(3); // compaction: far fewer turns in context
		await turn(4);
		expect(pi.active()).toContain("mcp__docs__query");
		await turn(7);
		expect(pi.active()).not.toContain("mcp__docs__query");
	});
});

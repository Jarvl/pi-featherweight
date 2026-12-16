import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { placeholder } from "../src/masking/mask.ts";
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

const textOf = (m: Msg | undefined) => ((m?.content ?? []) as { text: string }[])[0]?.text ?? "";
/** The result of Turn `i` in a Request built from `convo`. */
const resultOf = (out: Msg[], i: number) => textOf(out[2 + 2 * i]);

/**
 * A Turn of `convo` is about 244 tokens, so with this Window a Request of 15 Turns is the first
 * past the Masking start (3,600 tokens): 14 Turns hold about 3,414 tokens, 15 about 3,657.
 */
const WINDOW = 7200;

describe("placeholder", () => {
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

	const ctx = { model: { id: "m", contextWindow: WINDOW }, sessionManager: { getSessionId: () => "sess/1" } };

	const start = async (overrides: Parameters<typeof mergeSettings<typeof DEFAULT_SETTINGS>>[1] = {}) => {
		const settings = mergeSettings(
			mergeSettings(DEFAULT_SETTINGS, { outputs: { dir }, anchor: { enabled: false } }),
			overrides,
		);
		const pi = fakePi();
		const bus = new EventBus();
		const masks: FeatherweightEvents["mask"][] = [];
		bus.on("mask", (e) => masks.push(e));
		registerRequestRewrite(pi.api, settings, bus);
		await pi.emit("session_start", { reason: "startup" }, ctx);
		return { pi, masks };
	};

	it("rewrites the request, saves outputs and reports each batch once", async () => {
		const { pi, masks } = await start();
		const unmasked = convo(14);
		expect(await pi.request(unmasked, ctx)).toBe(unmasked);

		const msgs = convo(15);
		const out = await pi.request(msgs, ctx);
		const file = join(dir, "sess_1", "c0.txt");
		expect(resultOf(out, 0)).toBe(
			`[Output hidden to save context (20 lines). Full text saved to ${file}; read that file if you need it again.]`,
		);
		expect(readFileSync(file, "utf8")).toBe(long(20));
		expect(out[1]).toBe(msgs[1]); // the calls are untouched
		expect(resultOf(msgs, 0)).toContain("line 0"); // input not mutated
		expect(resultOf(out, 14)).toContain("line 0"); // the newest turns stay whole
		expect(masks).toHaveLength(1);
		expect(masks[0]?.masked).toBeGreaterThan(0);
		expect(masks[0]?.saved).toBeGreaterThan(0);

		// The next Requests extend this one: what is masked does not change between batches.
		const next = await pi.request(convo(16), ctx);
		expect(next.slice(0, out.length)).toEqual(out);
		expect(masks).toHaveLength(1);
	});

	it("keeps short outputs and tool_search results", async () => {
		const { pi } = await start();
		const out = await pi.request(
			convo(16, (i) =>
				i === 0 ? { content: [{ type: "text", text: "short" }] } : i === 1 ? { toolName: "tool_search" } : {},
			),
			ctx,
		);
		expect(resultOf(out, 0)).toBe("short");
		expect(resultOf(out, 1)).toContain("line 0");
		expect(resultOf(out, 2)).toContain("hidden");
	});

	it("uses a model's own keepTurns", async () => {
		const { pi } = await start({ masking: { minSavingFraction: 0 }, models: { m: { keepTurns: 12 } } });
		const out = await pi.request(convo(15), ctx);
		expect(resultOf(out, 2)).toContain("hidden");
		expect(resultOf(out, 3)).toContain("line 0"); // the default would have masked this one too
	});

	it("leaves the request alone when disabled", async () => {
		const { pi, masks } = await start({ masking: { enabled: false } });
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
		const ctx = { model: { id: "m", contextWindow: WINDOW } };
		/**
		 * Simulates one request with `turns` assistant turns in context, then the turn ending with
		 * the reply and result that the next request adds.
		 */
		const turn = async (turns: number, call?: string) => {
			await pi.emit("context", { messages: convo(turns) }, ctx);
			if (call) await pi.emit("tool_execution_end", { toolName: call }, ctx);
			const [message, ...toolResults] = convo(turns + 1).slice(-2);
			await pi.emit("turn_end", { message, toolResults }, ctx);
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

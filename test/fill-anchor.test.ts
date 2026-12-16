import { describe, expect, it } from "vitest";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { contextTokens, messageChars } from "../src/fill.ts";
import { maskMessages, planBoundary, savingsByTurn } from "../src/masking/mask.ts";
import { registerRequestRewrite } from "../src/request/index.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { measureSlots } from "../src/telemetry/slots.ts";
import { registerThinking, thinkingBudgetFor, withThinkingBudget } from "../src/thinking.ts";
import { registerTools } from "../src/tools/index.ts";
import { fakePi } from "./fake-pi.ts";

type Part = {
	type: string;
	text?: string;
	thinking?: string;
	id?: string;
	name?: string;
	arguments?: unknown;
};
type Msg = {
	role: string;
	content?: Part[] | string;
	toolCallId?: string;
	toolName?: string;
	usage?: { input: number; output: number; cacheRead: number };
};

const WINDOW = 10_000;
const ctx = { model: { id: "m", contextWindow: WINDOW }, sessionManager: { getSessionId: () => "s" } };

/**
 * A conversation with `turns` assistant turns. Each turn thinks, calls a tool and gets a long
 * result. The last reply records `promptTokens` of usage.
 */
function convo(turns: number, promptTokens: number, thinking = 2000, resultChars = 2000): Msg[] {
	const msgs: Msg[] = [{ role: "user", content: "Fix the bug in parser.py" }];
	for (let i = 0; i < turns; i++) {
		msgs.push({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "t".repeat(thinking) },
				{ type: "toolCall", id: `c${i}`, name: "read", arguments: { path: `f${i}` } },
			],
			usage: i === turns - 1 ? { input: 100, output: 50, cacheRead: promptTokens - 150 } : undefined,
		});
		msgs.push({
			role: "toolResult",
			toolCallId: `c${i}`,
			toolName: "read",
			content: [{ type: "text", text: "r".repeat(resultChars) }],
		});
	}
	return msgs;
}

const NO_SAVES = { outputs: { dir: "/nonexistent/fw-test" } };

const partsOf = (m: Msg | undefined) => (Array.isArray(m?.content) ? m.content : []);
const anchorOf = (m: Msg | undefined) =>
	partsOf(m).find((p) => p.type === "text" && p.text?.startsWith("<task_anchor>"))?.text;

describe("context fill", () => {
	it("uses the latest reply's usage plus later messages", () => {
		const msgs = convo(2, 4000, 0, 400);
		// 4,000 recorded, plus the last tool result (400 characters = 100 tokens).
		expect(contextTokens(msgs)).toBe(4100);
	});

	it("estimates everything without usage", () => {
		const msgs: Msg[] = [
			{ role: "user", content: "x".repeat(400) },
			{ role: "assistant", content: [{ type: "thinking", thinking: "y".repeat(400) }] },
		];
		expect(messageChars(msgs[1] as Msg)).toBe(400);
		expect(contextTokens(msgs)).toBe(200);
	});
});

describe("fill-based masking", () => {
	it("plans the fewest turns that reach the target, never past keepTurns", () => {
		const base = { current: 0, assistantTurns: 20, keepTurns: 10, window: WINDOW, start: 0.5, target: 0.3 };
		const savings = Array(20).fill(500);
		expect(planBoundary({ ...base, tokens: 4900, savings })).toBe(0); // below start
		expect(planBoundary({ ...base, tokens: 5000, savings })).toBe(4); // 5,000 - 4 x 500 = 3,000
		expect(planBoundary({ ...base, tokens: 9000, savings })).toBe(10); // capped at turn 10
		expect(planBoundary({ ...base, current: 10, tokens: 9000, savings })).toBe(10); // nothing left
		expect(planBoundary({ ...base, tokens: 5000, savings, minSaving: 2000 })).toBe(4); // saves 2,000
		expect(planBoundary({ ...base, tokens: 5000, savings, minSaving: 2001 })).toBe(0); // not worth it
	});

	it("counts thinking and long outputs as savings, and strips thinking of masked turns", () => {
		const msgs = convo(3, 3000);
		const opts = {
			keepTurns: 1,
			batchTurns: 1,
			minChars: 300,
			keepTools: new Set<string>(),
			stripThinking: true,
		};
		const savings = savingsByTurn(msgs, opts);
		expect(savings).toHaveLength(3);
		expect(savings[0]).toBeCloseTo(500 + (2000 - 120) / 4);
		const r = maskMessages(msgs, { ...opts, boundary: 2 }, () => undefined);
		expect(r.thinkingChars).toBe(4000);
		expect(partsOf(r.messages[1]).map((p) => p.type)).toEqual(["toolCall"]);
		expect(partsOf(r.messages[5]).map((p) => p.type)).toEqual(["thinking", "toolCall"]); // turn 2 kept
		expect(partsOf(r.messages[2])[0]?.text).toMatch(/^\[Output hidden/);
		expect(partsOf(msgs[1]).length).toBe(2); // input not mutated
	});

	it("masks once the context passes the start fraction, then holds the boundary", async () => {
		const pi = fakePi();
		const bus = new EventBus();
		const masks: FeatherweightEvents["mask"][] = [];
		bus.on("mask", (e) => masks.push(e));
		const settings = mergeSettings(DEFAULT_SETTINGS, { ...NO_SAVES, anchor: { enabled: false } });
		registerRequestRewrite(pi.api, settings, bus);
		await pi.emit("session_start", { reason: "startup" }, ctx);

		// 14 turns at 4,000 tokens (40% of the window): no batch.
		const below = await pi.request(convo(14, 4000), ctx);
		expect(partsOf(below[1]).map((p) => p.type)).toEqual(["thinking", "toolCall"]);
		expect(masks).toHaveLength(0);

		// 15 turns at 6,000 tokens: mask until about 3,000 tokens remain. Each turn saves ~970.
		const msgs = convo(15, 6000);
		const out = await pi.request(msgs, ctx);
		expect(masks.map((m) => m.boundary)).toEqual([4]);
		expect(masks[0]?.reason).toBe("fill");
		expect(masks[0]?.thinking).toBe(2000);
		expect(masks[0]?.saved).toBeGreaterThan(2000);
		expect(partsOf(out[7]).map((p) => p.type)).toEqual(["toolCall"]); // turn 3 stripped
		expect(partsOf(out[9]).map((p) => p.type)).toEqual(["thinking", "toolCall"]); // turn 4 kept

		// The same request again (its usage still predates the batch): the boundary stays.
		const again = await pi.request(msgs, ctx);
		expect(masks).toHaveLength(1);
		expect(JSON.stringify(again)).toBe(JSON.stringify(out));

		// One more reply, now well under the start fraction: still the same boundary.
		const later = await pi.request(convo(16, 3500), ctx);
		expect(partsOf(later[7]).map((p) => p.type)).toEqual(["toolCall"]); // turn 3 still stripped
		expect(partsOf(later[9]).map((p) => p.type)).toEqual(["thinking", "toolCall"]); // turn 4 still kept
		expect(masks).toHaveLength(1);
	});

	/** A session with Masking by Fill and no Anchor, and the boundary of each Masking batch so far. */
	const fillSession = async (masking: Record<string, unknown> = {}) => {
		const pi = fakePi();
		const bus = new EventBus();
		const boundaries: number[] = [];
		bus.on("mask", (e) => boundaries.push(e.boundary));
		const settings = mergeSettings(DEFAULT_SETTINGS, { ...NO_SAVES, anchor: { enabled: false }, masking });
		registerRequestRewrite(pi.api, settings, bus);
		await pi.emit("session_start", { reason: "startup" }, ctx);
		return { pi, boundaries };
	};

	it("waits batchTurns turns between batches while Fill stays above the start", async () => {
		const { pi, boundaries } = await fillSession();
		// The kept turns hold most of the tokens, so every Request is still 60% full after a batch.
		for (let turns = 15; turns <= 19; turns++) await pi.request(convo(turns, 6000), ctx);
		expect(boundaries).toEqual([4]);
		// Five turns after the first batch, the next one masks four more turns at once.
		await pi.request(convo(20, 6000), ctx);
		expect(boundaries).toEqual([4, 8]);
	});

	it("skips a batch that would save less than minSavingFraction of the window", async () => {
		const { pi, boundaries } = await fillSession({ batchTurns: 1 });
		await pi.request(convo(15, 9000), ctx);
		expect(boundaries).toEqual([5]); // every turn older than the last 10
		// One more old turn would save about 970 tokens, under 10% of the 10,000-token window.
		await pi.request(convo(16, 6000), ctx);
		expect(boundaries).toEqual([5]);
		// Two old turns together are worth a batch.
		await pi.request(convo(17, 6000), ctx);
		expect(boundaries).toEqual([5, 7]);
	});

	it("keeps the turn-count trigger when asked", async () => {
		const pi = fakePi();
		const settings = mergeSettings(DEFAULT_SETTINGS, {
			masking: { trigger: "turns", stripThinking: false },
			...NO_SAVES,
			anchor: { enabled: false },
		});
		registerRequestRewrite(pi.api, settings, new EventBus());
		const out = await pi.request(convo(15, 1000), ctx);
		expect(partsOf(out[2])[0]?.text).toMatch(/^\[Output hidden/);
		expect(partsOf(out[1]).map((p) => p.type)).toEqual(["thinking", "toolCall"]);
	});

	it("unloads idle tools at the turn before a fill batch", async () => {
		const pi = fakePi([
			{ name: "read", description: "Read a file" },
			{ name: "mcp__docs__query", description: "Query library docs", exposure: "deferred" },
		]);
		const settings = mergeSettings(DEFAULT_SETTINGS, { tools: { minRelativeScore: 0 }, ...NO_SAVES });
		const unloads: string[][] = [];
		const bus = new EventBus();
		bus.on("unload", (e) => unloads.push(e.tools));
		registerTools(pi.api, settings, bus, registerRequestRewrite(pi.api, settings, bus));
		await pi.emit("session_start", { reason: "startup" }, ctx);
		/** One Request holding `tokens`, then the end of its Turn, whose reply brings Fill to `after`. */
		const turn = async (turns: number, tokens: number, after = tokens) => {
			const msgs = convo(turns, tokens);
			await pi.request(msgs, ctx);
			await pi.emit(
				"turn_end",
				{
					message: { role: "assistant", usage: { input: 0, output: 0, cacheRead: after } },
					toolResults: [],
				},
				ctx,
			);
		};
		await turn(1, 1000);
		await pi.tools.get("tool_search")?.execute?.("id", { query: "query library docs" });
		expect(pi.active()).toContain("mcp__docs__query");
		for (let t = 2; t <= 13; t++) await turn(t, 2000);
		expect(pi.active()).toContain("mcp__docs__query"); // idle, but no batch due
		await turn(14, 2000, 6000); // the next request passes the start fraction
		expect(pi.active()).not.toContain("mcp__docs__query");
		expect(unloads).toEqual([["mcp__docs__query"]]);
	});
});

describe("append-only anchor", () => {
	const setup = (overrides: Parameters<typeof mergeSettings<typeof DEFAULT_SETTINGS>>[1] = {}) => {
		const pi = fakePi();
		// Masking starts once the Fill passes half the Window; these tests stay below that.
		const settings = mergeSettings(mergeSettings(DEFAULT_SETTINGS, NO_SAVES), overrides);
		registerRequestRewrite(pi.api, settings, new EventBus());
		return { pi };
	};

	it("waits for the fill level, then appends to the newest tool result", async () => {
		const { pi } = setup();
		const low = convo(3, 3000);
		expect(await pi.request(low, ctx)).toBe(low); // 30% < 40%

		const msgs = convo(4, 4500);
		const out = await pi.request(msgs, ctx);
		expect(out).toHaveLength(msgs.length);
		const text = anchorOf(out.at(-1)) ?? "";
		expect(text).toContain("Task: Fix the bug in parser.py");
		expect(text).not.toContain("Last tool call failed");
		expect(text.length).toBeLessThanOrEqual(2000); // 5% of 10,000 tokens
		expect(partsOf(msgs.at(-1)).length).toBe(1); // input not mutated
	});

	it("keeps an anchor in place, adds a new one only when it changes, and drops masked copies", async () => {
		// Masking starts past 62% of the window here, which only the last request reaches.
		const { pi } = setup({ masking: { keepTurns: 3, startFraction: 0.62 } });
		const first = await pi.request(convo(4, 4500), ctx);
		const placed = anchorOf(first[8]);
		expect(placed).toBeDefined();

		// Next request: same anchor text, so nothing new; the old one stays where it was.
		const second = await pi.request(convo(5, 4700), ctx);
		expect(anchorOf(second[8])).toBe(placed);
		expect(anchorOf(second[10])).toBeUndefined();

		// A plan changes the text: a new anchor after the newest result.
		const withPlan = convo(6, 4900);
		withPlan.push(
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "p",
						name: "plan",
						arguments: { steps: [{ text: "fix", status: "doing" }] },
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "p",
				toolName: "plan",
				content: [{ type: "text", text: "Plan saved" }],
			},
		);
		const third = await pi.request(withPlan, ctx);
		expect(anchorOf(third[8])).toBe(placed);
		expect(anchorOf(third.at(-1))).toContain("[>] fix");

		// Masking hides turn 3 and earlier: the first copy goes with it.
		const fuller = withPlan.map((m) => (m.usage ? { ...m, usage: { ...m.usage, cacheRead: 5850 } } : m));
		const fourth = await pi.request(fuller, ctx);
		expect(partsOf(fourth[8])[0]?.text).toMatch(/^\[Output hidden/); // turn 3
		expect(partsOf(fourth[10])[0]?.text).toMatch(/^r+$/); // turn 4
		expect(anchorOf(fourth[8])).toBeUndefined();
		expect(anchorOf(fourth.at(-1))).toContain("[>] fix");
	});

	it("refreshes an unchanged anchor after refreshTurns, and clips a long task", async () => {
		const { pi } = setup({ anchor: { refreshTurns: 3, taskChars: 100 } });
		const long = (turns: number, tokens: number) => {
			const msgs = convo(turns, tokens);
			msgs[0] = { role: "user", content: `BEGIN ${"word ".repeat(500)} FINISH` };
			return msgs;
		};
		const a = await pi.request(long(4, 4500), ctx);
		const text = anchorOf(a.at(-1)) ?? "";
		expect(text).toContain("BEGIN");
		expect(text).toContain("FINISH");
		expect(text.length).toBeLessThan(400);
		expect(anchorOf((await pi.request(long(6, 4600), ctx)).at(-1))).toBeUndefined();
		expect(anchorOf((await pi.request(long(7, 4700), ctx)).at(-1))).toBe(text);
	});

	it("is counted in the anchor slot", () => {
		const sizes = measureSlots([
			{
				role: "toolResult",
				content: [
					{ type: "text", text: "abc" },
					{ type: "text", text: "<task_anchor>\nTask: x\n</task_anchor>" },
				],
			},
		]);
		expect(sizes.turns).toBe(3);
		expect(sizes.anchor).toBe("<task_anchor>\nTask: x\n</task_anchor>".length);
	});
});

describe("thinking budget", () => {
	it("adds the field to chat requests only, and leaves an existing one", () => {
		expect(withThinkingBudget({ messages: [] }, "thinking_budget_tokens", 2048)).toEqual({
			messages: [],
			thinking_budget_tokens: 2048,
		});
		expect(withThinkingBudget({ messages: [] }, "thinking_budget_tokens", 0)).toBeUndefined();
		expect(withThinkingBudget({ prompt: "x" }, "thinking_budget_tokens", 100)).toBeUndefined();
		expect(
			withThinkingBudget({ messages: [], thinking_budget_tokens: 5 }, "thinking_budget_tokens", 100),
		).toBeUndefined();
	});

	it("uses a model's own budget over the default", async () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, {
			thinking: { budget: 4096 },
			models: { small: { thinkingBudget: 1024 } },
		});
		expect(thinkingBudgetFor(settings, "small")).toBe(1024);
		expect(thinkingBudgetFor(settings, "other")).toBe(4096);
		const pi = fakePi();
		registerThinking(pi.api, settings);
		const [h] = pi.handlers.get("before_provider_request") ?? [];
		expect(await h?.({ payload: { messages: [] } }, { model: { id: "small" } })).toEqual({
			messages: [],
			thinking_budget_tokens: 1024,
		});
	});
});

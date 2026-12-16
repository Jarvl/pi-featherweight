import { describe, expect, it } from "vitest";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { contextTokens, messageChars } from "../src/fill.ts";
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
	/** A session with Masking and no Anchor, and the record of each Masking batch so far. */
	const session = async (masking: Record<string, unknown> = {}) => {
		const pi = fakePi();
		const bus = new EventBus();
		const masks: FeatherweightEvents["mask"][] = [];
		bus.on("mask", (e) => masks.push(e));
		const settings = mergeSettings(DEFAULT_SETTINGS, { ...NO_SAVES, anchor: { enabled: false }, masking });
		registerRequestRewrite(pi.api, settings, bus);
		await pi.emit("session_start", { reason: "startup" }, ctx);
		return { pi, masks };
	};
	const typesOf = (out: Msg[], turn: number) => partsOf(out[1 + 2 * turn]).map((p) => p.type);

	it("starts a batch once the context passes the start fraction, then changes nothing until the next", async () => {
		const { pi, masks } = await session();

		// 14 turns at 4,000 tokens (40% of the window): no batch.
		const below = await pi.request(convo(14, 4000, 400), ctx);
		expect(typesOf(below, 0)).toEqual(["thinking", "toolCall"]);
		expect(masks).toHaveLength(0);

		// 15 turns: 6,000 tokens at the last reply plus its 500-token result. Thinking goes from the
		// 12 turns older than the newest 3 (100 tokens each), leaving 5,300; then 5 results of 470
		// tokens each bring the estimate under 3,000.
		const msgs = convo(15, 6000, 400);
		const out = await pi.request(msgs, ctx);
		expect(masks).toEqual([{ masked: 5, saved: 3550, thinking: 1200 }]);
		expect(typesOf(out, 11)).toEqual(["toolCall"]);
		expect(typesOf(out, 12)).toEqual(["thinking", "toolCall"]);
		for (const turn of [0, 1, 2, 3, 4]) expect(resultText(out, turn)).toMatch(/^\[Output hidden/);
		expect(resultText(out, 5)).toMatch(/^r+$/);
		expect(partsOf(msgs[1]).length).toBe(2); // input not mutated

		// The same request again (its usage still predates the batch): nothing more is masked.
		const again = await pi.request(msgs, ctx);
		expect(masks).toHaveLength(1);
		expect(JSON.stringify(again)).toBe(JSON.stringify(out));

		// One more reply, now well under the start fraction: the same results and thinking are gone.
		const later = await pi.request(convo(16, 3500, 400), ctx);
		for (const turn of [0, 1, 2, 3, 4]) expect(resultText(later, turn)).toMatch(/^\[Output hidden/);
		expect(resultText(later, 5)).toMatch(/^r+$/);
		expect(typesOf(later, 11)).toEqual(["toolCall"]);
		expect(typesOf(later, 12)).toEqual(["thinking", "toolCall"]);
		expect(masks).toHaveLength(1);
	});

	it("waits batchTurns turns between batches while Fill stays above the start", async () => {
		const { pi, masks } = await session();
		for (let turns = 15; turns <= 19; turns++) await pi.request(convo(turns, 6000, 400), ctx);
		expect(masks.map((m) => m.masked)).toEqual([5]);
		// Five turns after the first batch, the next one masks seven more results at once.
		await pi.request(convo(20, 6000, 400), ctx);
		expect(masks.map((m) => m.masked)).toEqual([5, 7]);
	});

	it("skips a batch that would save less than minSavingFraction of the window", async () => {
		const { pi, masks } = await session({ batchTurns: 1 });
		await pi.request(convo(15, 9900, 400), ctx);
		expect(masks.map((m) => m.masked)).toEqual([12]); // every result older than the newest 3 turns
		// One more old turn would save about 570 tokens, under 10% of the 10,000-token window.
		await pi.request(convo(16, 6000, 400), ctx);
		expect(masks).toHaveLength(1);
		// Two old turns together are worth a batch.
		await pi.request(convo(17, 6000, 400), ctx);
		expect(masks.map((m) => m.masked)).toEqual([12, 2]);
	});

	/** A conversation whose Turn `i` reads a result of `sizes[i]` characters, with no thinking. */
	const sized = (sizes: number[], promptTokens: number): Msg[] => {
		const msgs = convo(sizes.length, promptTokens, 0);
		sizes.forEach((n, i) => {
			(msgs[2 + 2 * i] as Msg).content = [{ type: "text", text: "r".repeat(n) }];
		});
		return msgs;
	};
	const resultText = (out: Msg[], turn: number) => partsOf(out[2 + 2 * turn])[0]?.text ?? "";

	it("masks the largest results first, however recent, and leaves smaller older ones whole", async () => {
		const { pi, masks } = await session();

		// Three large results in a row arrive in Turns 2 to 4 of 8, and Fill is at 60%.
		// Masking Turn 3 (about 1,970 tokens) then Turn 4 (about 1,470) brings 6,000 under 3,000.
		const out = await pi.request(sized([400, 400, 4000, 8000, 6000, 400, 400, 400], 6000), ctx);
		expect(resultText(out, 3)).toMatch(/^\[Output hidden/);
		expect(resultText(out, 4)).toMatch(/^\[Output hidden/);
		for (const turn of [0, 1, 2, 5, 6, 7]) expect(resultText(out, turn)).toMatch(/^r+$/);
		expect(masks).toEqual([{ masked: 2, saved: 3440 }]);
	});

	it("keeps Fill under the Handoff threshold through a run of Cap-sized results", async () => {
		const { pi, masks } = await session();
		// Five small reads, four results in a row at the Cap (15% of the window each), then small reads.
		const sizes = [400, 400, 400, 400, 400, 6000, 6000, 6000, 6000, 400, 400, 400];
		let transcript: Msg[] = [{ role: "user", content: "Fix the bug in parser.py" }];
		let peak = 0;
		for (const [turn, size] of sizes.entries()) {
			const sent = await pi.request(transcript, ctx);
			// The model's reply to that Request: its usage counts what was sent, plus 2,000 tokens for
			// the system prompt and tool definitions.
			const input = 2000 + Math.ceil(sent.reduce((n, m) => n + messageChars(m), 0) / 4);
			peak = Math.max(peak, input);
			transcript = [
				...transcript,
				{
					role: "assistant",
					content: [{ type: "toolCall", id: `c${turn}`, name: "read", arguments: { path: `f${turn}` } }],
					usage: { input, output: 20, cacheRead: 0 },
				},
				{
					role: "toolResult",
					toolCallId: `c${turn}`,
					toolName: "read",
					content: [{ type: "text", text: "r".repeat(size) }],
				},
			];
		}
		expect(masks.length).toBeGreaterThan(0);
		// Unmasked, the four results alone are 60% of the window and the Request passes 80%.
		expect(peak).toBeLessThan(0.75 * WINDOW);
	});

	it("never masks a result the model has not replied to, nor one in the newest keepTurns turns", async () => {
		// With no turns kept, only the result after the last reply is out of reach.
		const none = await session({ keepTurns: 0, minSavingFraction: 0 });
		const a = await none.pi.request(sized([400, 3000, 400, 9000], 6000), ctx);
		expect(resultText(a, 3)).toMatch(/^r+$/);
		for (const turn of [0, 1, 2]) expect(resultText(a, turn)).toMatch(/^\[Output hidden/);

		// By default the newest 3 turns are kept, however large their results.
		const kept = await session({ minSavingFraction: 0 });
		const b = await kept.pi.request(sized([400, 3000, 9000, 9000, 9000], 6000), ctx);
		for (const turn of [2, 3, 4]) expect(resultText(b, turn)).toMatch(/^r+$/);
		expect(resultText(b, 1)).toMatch(/^\[Output hidden/);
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

	it("places a new anchor when a Masking batch drops the newest copy", async () => {
		const { pi } = setup({ masking: { startFraction: 0.62 } });
		const first = await pi.request(convo(4, 4500), ctx);
		const placed = anchorOf(first[8]);
		expect(placed).toBeDefined();

		// Five turns later a batch strips thinking up to turn 6, which drops the copy in turn 3. The
		// text is unchanged and fewer than refreshTurns turns have passed, but the Request would
		// otherwise carry no Anchor at all.
		const out = await pi.request(convo(9, 6300), ctx);
		expect(anchorOf(out[8])).toBeUndefined();
		expect(anchorOf(out.at(-1))).toBe(placed);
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

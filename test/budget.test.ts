import { describe, expect, it, vi } from "vitest";
import { charsForTokens, tokenBudget, tokensForChars } from "../src/budget/index.ts";
import { serverRoot, tokenCounter } from "../src/budget/tokenize.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";

describe("Window resolution", () => {
	const withOverride = mergeSettings(DEFAULT_SETTINGS, { models: { m: { contextWindow: 8000 } } });

	it("uses the settings override before pi's model entry", () => {
		const budget = tokenBudget(withOverride, { model: { id: "m", contextWindow: 16000 } });
		expect(budget.window).toBe(8000);
		expect(budget.windowSource).toBe("settings");
	});

	it("uses pi's model entry when the settings name no Window", () => {
		const budget = tokenBudget(withOverride, { model: { id: "other", contextWindow: 16000 } });
		expect(budget.window).toBe(16000);
		expect(budget.windowSource).toBe("model");
	});

	it("uses the default when nothing declares a Window", () => {
		for (const ctx of [{ model: { id: "other" } }, { model: undefined }, {}]) {
			const budget = tokenBudget(DEFAULT_SETTINGS, ctx);
			expect(budget.window).toBe(32768);
			expect(budget.windowSource).toBe("default");
		}
	});
});

describe("the rounding rule", () => {
	it("rounds characters up to tokens and tokens down to characters", () => {
		expect(tokensForChars(0)).toBe(0);
		expect(tokensForChars(1)).toBe(1);
		expect(tokensForChars(8)).toBe(2);
		expect(tokensForChars(9)).toBe(3);
		expect(charsForTokens(2)).toBe(8);
		expect(charsForTokens(2.9)).toBe(11);
		expect(charsForTokens(-1)).toBe(0);
	});

	it("turns a fraction of the Window into whole tokens, never more than the fraction allows", () => {
		const budget = tokenBudget(DEFAULT_SETTINGS, { model: { id: "m", contextWindow: 1001 } });
		// 15% of 1,001 is 150.15 tokens.
		expect(budget.tokens(0.15)).toBe(150);
		expect(budget.chars(0.15)).toBe(600);
	});

	it("never estimates text that fills a Budget's characters as over the Budget", () => {
		const budget = tokenBudget(DEFAULT_SETTINGS, { model: { id: "m", contextWindow: 1001 } });
		for (const fraction of [0.03, 0.05, 0.15, 0.333]) {
			expect(tokensForChars(budget.chars(fraction))).toBeLessThanOrEqual(budget.tokens(fraction));
		}
	});
});

describe("counting text", () => {
	const ctx = { model: { id: "m", contextWindow: 10000, baseUrl: "http://x/v1" } };

	it("uses the counter's real count", async () => {
		const budget = tokenBudget(DEFAULT_SETTINGS, ctx, { counter: () => async () => 7 });
		expect(await budget.count("some text")).toBe(7);
		expect(await budget.countOrEstimate("some text")).toBe(7);
	});

	it("falls back to the estimate when counting fails", async () => {
		const budget = tokenBudget(DEFAULT_SETTINGS, ctx, { counter: () => async () => undefined });
		expect(await budget.count("123456789")).toBeUndefined();
		expect(await budget.countOrEstimate("123456789")).toBe(3);
	});

	it("falls back to the estimate when the counter throws", async () => {
		const budget = tokenBudget(DEFAULT_SETTINGS, ctx, {
			counter: () => async () => {
				throw new Error("down");
			},
		});
		expect(await budget.countOrEstimate("123456789")).toBe(3);
	});

	it("gives the counter the model and the auth pi resolves for it", async () => {
		const getApiKeyAndHeaders = vi.fn(async () => ({
			ok: true as const,
			apiKey: "sk-test",
			headers: { "x-extra": "1" },
		}));
		let seenModel: unknown;
		let seenAuth: unknown;
		const budget = tokenBudget(
			DEFAULT_SETTINGS,
			{ ...ctx, modelRegistry: { getApiKeyAndHeaders } },
			{
				counter: (model, auth) => async () => {
					seenModel = model;
					seenAuth = await auth();
					return 1;
				},
			},
		);
		await budget.count("a");
		expect(seenModel).toBe(ctx.model);
		expect(getApiKeyAndHeaders).toHaveBeenCalledWith(ctx.model);
		expect(seenAuth).toEqual({ apiKey: "sk-test", headers: { "x-extra": "1" }, baseUrl: undefined });
	});

	it("counts without auth when pi cannot resolve it", async () => {
		let seenAuth: unknown = "unset";
		const budget = tokenBudget(
			DEFAULT_SETTINGS,
			{ ...ctx, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: false as const }) } },
			{
				counter: (_model, auth) => async () => {
					seenAuth = await auth();
					return 1;
				},
			},
		);
		expect(await budget.count("a")).toBe(1);
		expect(seenAuth).toBeUndefined();
	});
});

describe("tokenCounter", () => {
	it("posts to the server root's /tokenize with the model id", async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ tokens: [1, 2, 3] })));
		const counter = tokenCounter(
			{ id: "qwen3.5-9b", baseUrl: "http://127.0.0.1:9931/v1" },
			{ fetchImpl: fetchImpl as never, failures: new Map() },
		);
		expect(await counter("hello")).toBe(3);
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("http://127.0.0.1:9931/tokenize");
		expect(JSON.parse(String(init.body))).toEqual({
			model: "qwen3.5-9b",
			content: "hello",
			add_special: false,
		});
	});

	it("returns undefined on failure and then skips the server for a while", async () => {
		const fetchImpl = vi.fn(async () => new Response("not found", { status: 404 }));
		const counter = tokenCounter(
			{ id: "m", baseUrl: "http://localhost:1/v1" },
			{ fetchImpl: fetchImpl as never, failures: new Map() },
		);
		expect(await counter("a")).toBeUndefined();
		expect(await counter("b")).toBeUndefined();
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(await tokenCounter(undefined)("a")).toBeUndefined();
	});

	it("sends the provider's API key and headers that pi resolves", async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ tokens: [1] })));
		const counter = tokenCounter(
			{ id: "m", baseUrl: "http://ignored/v1" },
			{
				fetchImpl: fetchImpl as never,
				failures: new Map(),
				auth: async () => ({
					apiKey: "sk-test",
					headers: { "x-extra": "1" },
					baseUrl: "http://0.0.0.0:9931/v1",
				}),
			},
		);
		expect(await counter("a")).toBe(1);
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("http://0.0.0.0:9931/tokenize");
		expect(init.headers).toMatchObject({ authorization: "Bearer sk-test", "x-extra": "1" });
	});

	it("still tries without a key when resolving auth fails", async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ tokens: [1, 2] })));
		const counter = tokenCounter(
			{ id: "m", baseUrl: "http://h/v1" },
			{
				fetchImpl: fetchImpl as never,
				failures: new Map(),
				auth: async () => {
					throw new Error("no auth");
				},
			},
		);
		expect(await counter("a")).toBe(2);
		expect((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].headers).not.toHaveProperty(
			"authorization",
		);
	});

	it("finds the server root", () => {
		expect(serverRoot("http://h:1/v1/")).toBe("http://h:1");
		expect(serverRoot("http://h:1")).toBe("http://h:1");
	});
});

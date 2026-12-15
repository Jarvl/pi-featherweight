import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { capContextFilesTokens, capHead, capTail, fitTokens } from "../src/caps/cap.ts";
import { registerCaps } from "../src/caps/index.ts";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { formatSummary, summarizeSession } from "../src/telemetry/stats.ts";
import { fakePi } from "./fake-pi.ts";

/** A stand-in tokenizer like Qwen's: every digit is a token, other text about 4 characters. */
const qwenLike = (text: string) => {
	const digits = (text.match(/\d/g) ?? []).length;
	return digits + Math.ceil((text.length - digits) / 4);
};
const count = async (text: string) => qwenLike(text);
const numbers = (n: number) => Array.from({ length: n }, (_, i) => `${100000 + i} ${200000 + i}`).join("\n");
const prose = (n: number) => Array.from({ length: n }, () => "the quick brown fox jumps over it").join("\n");

describe("fitTokens", () => {
	it("cuts digit-heavy text much harder than 4 characters per token would", async () => {
		const text = numbers(2000);
		const fit = await fitTokens(text, 1000, count, capHead);
		expect(fit?.capped).toBeDefined();
		expect(qwenLike(fit?.capped?.text ?? "")).toBeLessThanOrEqual(1000);
		expect(fit?.toTokens).toBeLessThanOrEqual(1000);
		expect(fit?.capped?.text.length).toBeLessThan(4000 / 2);
		expect(fit?.fromTokens).toBe(qwenLike(text));
	});

	it("keeps most of the budget for prose", async () => {
		const fit = await fitTokens(prose(1000), 1000, count, capTail);
		expect(fit?.toTokens).toBeLessThanOrEqual(1000);
		expect(fit?.toTokens).toBeGreaterThan(900);
	});

	it("leaves text that fits, and gives up when counting fails", async () => {
		expect(await fitTokens("short", 100, count, capHead)).toEqual({ fromTokens: 2, toTokens: 2 });
		expect(await fitTokens(numbers(100), 10, async () => undefined, capHead)).toBeUndefined();
	});

	it("fits context files into a token budget", async () => {
		const result = await capContextFilesTokens(
			[{ path: "/p/AGENTS.md", content: numbers(1000) }],
			500,
			count,
		);
		expect(result?.cut).toBe(1);
		expect(qwenLike(result?.files[0]?.content ?? "")).toBeLessThanOrEqual(500);
		expect(result?.files[0]?.content).toContain("Read /p/AGENTS.md for the rest.");
	});
});

describe("caps hook with real counts", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "fw-tok-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});
	const ctx = {
		model: { id: "m", contextWindow: 10000, baseUrl: "http://x/v1" },
		sessionManager: { getSessionId: () => "s" },
	};

	it("caps digit-heavy bash output to the real token budget and reports real counts", async () => {
		const pi = fakePi();
		const bus = new EventBus();
		const caps: FeatherweightEvents["cap"][] = [];
		bus.on("cap", (e) => caps.push(e));
		const counter = vi.fn(count);
		registerCaps(pi.api, mergeSettings(DEFAULT_SETTINGS, { outputs: { dir } }), bus, {
			counter: () => counter,
		});
		const [handler] = pi.handlers.get("tool_result") ?? [];

		// 15% of 10,000 = 1,500 tokens. This text is about 5,600 characters: under the
		// 6,000-character fallback cap, but about 4,900 real tokens.
		const text = numbers(400);
		expect(text.length).toBeLessThan(6000);
		const r = (await handler?.(
			{ toolName: "bash", toolCallId: "b", input: {}, content: [{ type: "text", text }] },
			ctx,
		)) as { content: { text: string }[] };
		const out = r.content[0]?.text ?? "";
		const body = out.slice(out.indexOf("\n") + 1);
		expect(qwenLike(body)).toBeLessThanOrEqual(1500);
		expect(body.endsWith(`${100399} ${200399}`)).toBe(true);
		expect(caps[0]?.from).toBe(qwenLike(text));
		expect(caps[0]?.to).toBeLessThanOrEqual(1500);
		expect(caps[0]?.counted).toBe(true);

		// Text no longer than the budget in characters is never counted.
		counter.mockClear();
		await handler?.(
			{ toolName: "read", toolCallId: "r", input: {}, content: [{ type: "text", text: "ok" }] },
			ctx,
		);
		expect(counter).not.toHaveBeenCalled();
	});

	it("resolves auth for the current model through pi's model registry", async () => {
		const pi = fakePi();
		const getApiKeyAndHeaders = vi.fn(async () => ({ ok: true as const, apiKey: "sk-test" }));
		let seen: unknown;
		registerCaps(pi.api, mergeSettings(DEFAULT_SETTINGS, { outputs: { dir } }), undefined, {
			counter: (_model, auth) => async (text) => {
				seen = await auth();
				return qwenLike(text);
			},
		});
		const [handler] = pi.handlers.get("tool_result") ?? [];
		await handler?.(
			{ toolName: "bash", toolCallId: "b", input: {}, content: [{ type: "text", text: numbers(400) }] },
			{ ...ctx, modelRegistry: { getApiKeyAndHeaders } },
		);
		expect(getApiKeyAndHeaders).toHaveBeenCalledWith(ctx.model);
		expect(seen).toEqual({ apiKey: "sk-test", headers: undefined, baseUrl: undefined });
	});

	it("falls back to 1 character per token when counting fails", async () => {
		const pi = fakePi();
		registerCaps(pi.api, mergeSettings(DEFAULT_SETTINGS, { outputs: { dir } }), undefined, {
			counter: () => async () => undefined,
		});
		const [handler] = pi.handlers.get("tool_result") ?? [];
		const text = prose(300);
		const r = (await handler?.(
			{ toolName: "mcp__x__y", toolCallId: "c", input: {}, content: [{ type: "text", text }] },
			ctx,
		)) as { content: { text: string }[] };
		const body = (r.content[0]?.text ?? "").split("\n[Output truncated")[0] ?? "";
		// 15% of 10,000 = 1,500 tokens, so at most 1,500 characters.
		expect(body.length).toBeLessThanOrEqual(1500);
		expect(body.length).toBeGreaterThan(1400);
	});

	it("falls back to 4 characters per token for context files when counting fails", async () => {
		const pi = fakePi();
		registerCaps(pi.api, mergeSettings(DEFAULT_SETTINGS, { outputs: { dir } }), undefined, {
			counter: () => async () => undefined,
		});
		const [handler] = pi.handlers.get("before_agent_start") ?? [];
		const content = Array.from({ length: 400 }, (_, i) => `line ${i} of the instructions`).join("\n");
		const files = [{ path: "AGENTS.md", content }];
		await handler?.({ systemPromptOptions: { contextFiles: files } }, ctx);
		// 3% of 10,000 = 300 tokens, so about 1,200 characters, not 300.
		const kept = files[0]?.content ?? "";
		expect(kept).toContain("[Truncated to save context");
		expect(kept.length).toBeLessThanOrEqual(1200);
		expect(kept.length).toBeGreaterThan(600);
	});
});

describe("stats", () => {
	it("shows the estimate against llama.cpp's count, and how caps were counted", () => {
		const t = "2026-01-01T00:00:00Z";
		const call = (est: number, prompt: number) => ({
			t,
			ev: "call",
			session: "s",
			model: "m",
			slots: { system: 0, tools: 0, turns: prompt },
			est,
			prompt,
			cached: 0,
			out: 1,
		});
		const records = [
			call(1000, 1200),
			call(3000, 3600),
			{ t, ev: "cap", session: "s", tool: "bash", from: 5000, to: 1500, counted: true },
		];
		const text = formatSummary(summarizeSession(records as never, "s"));
		expect(text).toContain(
			"Token estimate: 4 characters per token gives 2000 per prompt on average; llama.cpp counted 2400 (120% of the estimate)",
		);
		expect(text).toContain("Capped outputs: 1, about 3500 tokens kept out of context (counted by llama.cpp)");
	});
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { registerTelemetry } from "../src/telemetry/index.ts";
import { TelemetryLog } from "../src/telemetry/log.ts";
import { fakePi } from "./fake-pi.ts";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "fw-hooks-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("telemetry hooks", () => {
	it("writes session, call and tool records for one turn", async () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, { telemetry: { dir } });
		const pi = fakePi();
		registerTelemetry(pi.api, settings);

		const notes: string[] = [];
		const ctx = {
			model: { id: "qwen3.5-9b", contextWindow: 32768 },
			sessionManager: { getSessionId: () => "sess-1" },
			hasUI: true,
			ui: { notify: (m: string) => notes.push(m) },
		};

		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		await pi.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() }, ctx);
		await pi.emit(
			"context_with_system",
			{
				type: "context_with_system",
				messages: [
					{
						role: "system",
						content: "s".repeat(3000),
						toolsAdded: [{ name: "read", description: "d".repeat(900) }],
					},
					{ role: "user", content: "u".repeat(1000) },
				],
			},
			ctx,
		);
		await pi.emit(
			"provider_stream_event",
			{ data: { timings: { prompt_ms: 120, cache_n: 800, predicted_per_second: 55 } } },
			ctx,
		);
		await pi.emit(
			"message_end",
			{
				message: {
					role: "assistant",
					model: "qwen3.5-9b",
					stopReason: "toolUse",
					usage: { input: 400, cacheRead: 800, cacheWrite: 0, output: 50, totalTokens: 1250 },
				},
			},
			ctx,
		);
		await pi.emit(
			"tool_execution_end",
			{
				toolName: "read",
				isError: false,
				durationMs: 4,
				result: { content: [{ type: "text", text: "hello" }] },
			},
			ctx,
		);

		const log = new TelemetryLog(dir);
		await new Promise((r) => setTimeout(r, 20));
		const records = await log.readRecent(1);
		expect(records.map((r) => r.ev)).toEqual(["session", "toolset", "call", "tool"]);

		const toolset = records[1];
		if (toolset.ev !== "toolset") throw new Error("expected toolset");
		expect(toolset.tools.map((t) => t.name)).toEqual(["read"]);
		expect(toolset.tools[0]?.tokens).toBeGreaterThan(0);

		const call = records[2];
		if (call.ev !== "call") throw new Error("expected call");
		expect(call.session).toBe("sess-1");
		expect(call.window).toBe(32768);
		expect(call.prompt).toBe(1200);
		expect(call.cached).toBe(800);
		expect(call.pp_ms).toBe(120);
		expect(call.tps).toBe(55);
		expect(call.reasoning).toBeUndefined();
		expect(call.slots.system + call.slots.tools + call.slots.turns).toBe(1200);
		expect(call.slots.system).toBeGreaterThan(call.slots.turns);

		const tool = records[3];
		if (tool.ev !== "tool") throw new Error("expected tool");
		expect(tool).toMatchObject({ tool: "read", source: "builtin", ok: true, out_chars: 5 });

		await pi.commands.get("fw-stats")?.handler("", ctx);
		expect(notes.at(-1)).toContain("1 model calls");
		expect(notes.at(-1)).toContain("Declared tools: 1");

		const printed: string[] = [];
		const spy = vi.spyOn(console, "log").mockImplementation((m: string) => void printed.push(m));
		await pi.commands.get("fw-stats")?.handler("", { ...ctx, hasUI: false });
		spy.mockRestore();
		expect(printed.at(-1)).toContain("1 model calls");
	});

	it("counts the system prompt and tools exactly, once per distinct text", async () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, { telemetry: { dir } });
		const pi = fakePi();
		const counted: string[] = [];
		registerTelemetry(pi.api, settings, undefined, {
			counter: () => async (text) => {
				counted.push(text);
				return text.startsWith("s") ? 300 : 120;
			},
		});
		const ctx = { model: { id: "m" }, sessionManager: { getSessionId: () => "s" } };
		await pi.emit("session_start", { reason: "startup" }, ctx);
		for (const [turns, input] of [
			["u".repeat(1000), 600],
			["\u4e2d".repeat(1000), 1300],
		] as const) {
			await pi.emit("turn_start", {}, ctx);
			await pi.emit(
				"context_with_system",
				{
					messages: [
						{ role: "system", content: "s".repeat(1200), toolsAdded: [{ name: "read" }] },
						{ role: "user", content: turns },
					],
				},
				ctx,
			);
			await pi.emit(
				"message_end",
				{
					message: {
						role: "assistant",
						model: "m",
						usage: { input, cacheRead: 0, cacheWrite: 0, output: 1 },
					},
				},
				ctx,
			);
		}
		await new Promise((r) => setTimeout(r, 20));
		const calls = (await new TelemetryLog(dir).readRecent(1)).filter((r) => r.ev === "call");
		expect(calls.map((c) => (c.ev === "call" ? [c.slots.system, c.slots.tools] : []))).toEqual([
			[300, 120],
			[300, 120],
		]);
		expect(counted).toHaveLength(2);
	});

	it("records the Window that was used, and says when it was the default", async () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, { telemetry: { dir } });
		const run = async (session: string, model: { id: string; contextWindow?: number }) => {
			const pi = fakePi();
			registerTelemetry(pi.api, settings, undefined, { counter: () => async () => undefined });
			const ctx = { model, sessionManager: { getSessionId: () => session } };
			await pi.emit("session_start", { reason: "startup" }, ctx);
			await pi.emit(
				"message_end",
				{
					message: {
						role: "assistant",
						model: model.id,
						usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 1 },
					},
				},
				ctx,
			);
		};
		await run("undeclared", { id: "nobody-declares-a-window" });
		await run("declared", { id: "m", contextWindow: 16000 });
		await new Promise((r) => setTimeout(r, 20));
		const records = await new TelemetryLog(dir).readRecent(1);
		const of = (session: string, ev: string) => records.find((r) => r.session === session && r.ev === ev);

		expect(of("undeclared", "call")).toMatchObject({ window: 32768, window_default: true });
		expect(of("undeclared", "session")).toMatchObject({ detail: { window: 32768, window_default: true } });
		expect(of("declared", "call")).toMatchObject({ window: 16000 });
		expect(of("declared", "call")).not.toHaveProperty("window_default");
		expect(of("declared", "session")).not.toHaveProperty("detail.window_default");
	});

	it("records unknown tools and bad arguments by kind, and not ordinary failures", async () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, { telemetry: { dir } });
		const pi = fakePi();
		registerTelemetry(pi.api, settings);
		const notes: string[] = [];
		const ctx = {
			model: { id: "m", contextWindow: 32768 },
			sessionManager: { getSessionId: () => "sess-m" },
			hasUI: true,
			ui: { notify: (m: string) => notes.push(m) },
		};
		await pi.emit("session_start", { reason: "startup" }, ctx);
		const end = (toolName: string, text: string) =>
			pi.emit(
				"tool_execution_end",
				{ toolName, isError: true, durationMs: 1, result: { content: [{ type: "text", text }] } },
				ctx,
			);
		await pi.emit(
			"message_end",
			{
				message: {
					role: "assistant",
					model: "m",
					usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 1 },
				},
			},
			ctx,
		);
		await end("read_file", "Tool read_file not found");
		await end(
			"read",
			'Validation failed for tool "read":\n  - path: must be string\n\nReceived arguments:\n{}',
		);
		await end("edit", 'Invalid arguments for tool "edit": Unexpected end of JSON input');
		await end("read", "ENOENT: no such file or directory, open 'x.ts'");
		await end("bash", "Tool bash not found in the output of the command");
		// /fw-stats waits for the writes, so the records are all on disk after it.
		await pi.commands.get("fw-stats")?.handler("", ctx);

		const tools = (await new TelemetryLog(dir).readRecent(1)).filter((r) => r.ev === "tool");
		expect(tools.map((r) => (r.ev === "tool" ? [r.tool, r.ok, r.malformed] : []))).toEqual([
			["read_file", false, "unknown_tool"],
			["read", false, "bad_arguments"],
			["edit", false, "bad_arguments"],
			["read", false, undefined],
			["bash", false, undefined],
		]);

		expect(notes.at(-1)).toContain("Malformed tool calls: 1 unknown tool, 2 bad arguments");
	});

	it("registers no hooks when disabled, but keeps the stats command", () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, { telemetry: { dir, enabled: false } });
		const pi = fakePi();
		registerTelemetry(pi.api, settings);
		expect(pi.handlers.size).toBe(0);
		expect(pi.commands.has("fw-stats")).toBe(true);
	});
});

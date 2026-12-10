import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { registerTelemetry } from "../src/telemetry/index.ts";
import { TelemetryLog } from "../src/telemetry/log.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** A minimal stand-in for pi's ExtensionAPI that records handlers so tests can fire events. */
function fakePi() {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const api = {
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, options);
		},
		getAllTools() {
			return [{ name: "read", sourceInfo: { source: "builtin" } }];
		},
	};
	const emit = async (name: string, event: unknown, ctx: unknown) => {
		for (const h of handlers.get(name) ?? []) await h(event, ctx);
	};
	return { api: api as unknown as ExtensionAPI, emit, commands, handlers };
}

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
		expect(records.map((r) => r.ev)).toEqual(["session", "call", "tool"]);

		const call = records[1];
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

		const tool = records[2];
		if (tool.ev !== "tool") throw new Error("expected tool");
		expect(tool).toMatchObject({ tool: "read", source: "builtin", ok: true, out_chars: 5 });

		await pi.commands.get("fw-stats")?.handler("", ctx);
		expect(notes.at(-1)).toContain("1 model calls");

		const printed: string[] = [];
		const spy = vi.spyOn(console, "log").mockImplementation((m: string) => void printed.push(m));
		await pi.commands.get("fw-stats")?.handler("", { ...ctx, hasUI: false });
		spy.mockRestore();
		expect(printed.at(-1)).toContain("1 model calls");
	});

	it("registers no hooks when disabled, but keeps the stats command", () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, { telemetry: { dir, enabled: false } });
		const pi = fakePi();
		registerTelemetry(pi.api, settings);
		expect(pi.handlers.size).toBe(0);
		expect(pi.commands.has("fw-stats")).toBe(true);
	});
});

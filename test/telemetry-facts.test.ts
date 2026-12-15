import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../src/events.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { registerTelemetry } from "../src/telemetry/index.ts";
import { TelemetryLog } from "../src/telemetry/log.ts";
import { fakePi } from "./fake-pi.ts";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "fw-facts-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("feature facts", () => {
	it("go from the bus to the Telemetry record to the /fw-stats summary", async () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, { telemetry: { dir } });
		const pi = fakePi();
		const bus = new EventBus();
		registerTelemetry(pi.api, settings, bus, { counter: () => async () => undefined });

		const notes: string[] = [];
		const ctx = {
			model: { id: "m", contextWindow: 32768 },
			sessionManager: { getSessionId: () => "sess-1" },
			hasUI: true,
			ui: { notify: (m: string) => notes.push(m) },
		};
		await pi.emit("session_start", { reason: "startup" }, ctx);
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

		bus.emit("mask", { boundary: 4, hidden: 3, saved: 1200, thinking: 200, reason: "fill" });
		bus.emit("unload", { tools: ["mcp__docs__query"] });
		bus.emit("cap", { tool: "bash", from: 5000, to: 1200, counted: true });
		bus.emit("handoff", { reason: "threshold", note: 3000, before: 48000, model: true });
		bus.emit("repair", { kind: "edit_hint", tool: "edit" });
		bus.emit("gate", { result: "fail", check: "npm test", round: 1, ms: 2000 });

		await pi.commands.get("fw-stats")?.handler("", ctx);

		const stamp = { t: expect.any(String), session: "sess-1" };
		const records = await new TelemetryLog(dir).readRecent(1);
		expect(records.filter((r) => r.ev !== "session" && r.ev !== "call")).toEqual([
			{ ...stamp, ev: "mask", boundary: 4, hidden: 3, saved: 1200, thinking: 200, reason: "fill" },
			{ ...stamp, ev: "unload", tools: ["mcp__docs__query"] },
			{ ...stamp, ev: "cap", tool: "bash", from: 5000, to: 1200, counted: true },
			{ ...stamp, ev: "handoff", reason: "threshold", note: 3000, before: 48000, model: true },
			{ ...stamp, ev: "repair", kind: "edit_hint", tool: "edit" },
			{ ...stamp, ev: "gate", result: "fail", check: "npm test", round: 1, ms: 2000 },
		]);

		const text = notes.at(-1) ?? "";
		expect(text).toContain("Masking: 1 batches, 3 outputs hidden, about 1200 tokens saved per request");
		expect(text).toContain("Unloaded when idle: mcp__docs__query");
		expect(text).toContain("Capped outputs: 1, about 3800 tokens kept out of context (counted by llama.cpp)");
		expect(text).toContain("Handoffs: 1, notes avg 3000 tokens, replacing avg 48000 tokens of context");
		expect(text).toContain("Repairs: 1 edit-not-found hints");
		expect(text).toContain("Completion checks: 0 passed, 1 failures sent back, 2 s running checks");
	});
});

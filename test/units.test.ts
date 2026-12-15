import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULT_SETTINGS,
	expandHome,
	loadSettings,
	mergeSettings,
	settingsForModel,
} from "../src/settings.ts";
import { fileForDate, TelemetryLog } from "../src/telemetry/log.ts";
import { measureSlots, slotsToTokens } from "../src/telemetry/slots.ts";
import { formatSummary, latestSession, summarizeSession } from "../src/telemetry/stats.ts";
import { extractTimings } from "../src/telemetry/timings.ts";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "fw-test-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("settings", () => {
	it("expands ~ in paths", () => {
		expect(expandHome("~/x/y")).toBe(join(homedir(), "x/y"));
		expect(expandHome("/abs/path")).toBe("/abs/path");
	});

	it("deep-merges overrides onto defaults", () => {
		const merged = mergeSettings(DEFAULT_SETTINGS, { telemetry: { retentionDays: 7 } });
		expect(merged.telemetry.retentionDays).toBe(7);
		expect(merged.telemetry.enabled).toBe(true);
	});

	it("applies per-model overrides over model defaults", () => {
		const s = mergeSettings(DEFAULT_SETTINGS, {
			modelDefaults: { contextWindow: 32768 },
			models: { "qwen3.5-9b": { contextWindow: 16384 } },
		});
		expect(settingsForModel(s, "qwen3.5-9b").contextWindow).toBe(16384);
		expect(settingsForModel(s, "other").contextWindow).toBe(32768);
		expect(settingsForModel(s, undefined).contextWindow).toBe(32768);
	});

	it("falls back to defaults on a missing or invalid file", async () => {
		expect(loadSettings(join(dir, "missing.json")).settings).toBe(DEFAULT_SETTINGS);
		const bad = join(dir, "bad.json");
		await writeFile(bad, "{ not json");
		const result = loadSettings(bad);
		expect(result.settings).toBe(DEFAULT_SETTINGS);
		expect(result.error).toMatch(/Could not read/);
	});
});

describe("settings from before Built-in tools were left alone", () => {
	it("loads a file that still sets the removed repair keys", async () => {
		const old = join(dir, "old.json");
		await writeFile(
			old,
			JSON.stringify({
				repair: {
					duplicateCheck: false,
					syntaxCheck: false,
					revertBrokenEdits: false,
					fixIndentation: false,
					hints: false,
				},
			}),
		);
		const result = loadSettings(old);
		expect(result.error).toBeUndefined();
		expect(result.settings.repair.hints).toBe(false);
		expect(result.settings.repair.lengthRecovery).toBe(2);
	});
});

describe("slots", () => {
	const transcript = [
		{
			role: "system",
			content: "x".repeat(400),
			sections: { skills: "y".repeat(100) },
			toolsAdded: [{ name: "read" }],
		},
		{ role: "user", content: "z".repeat(300) },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "a".repeat(200) },
				{ type: "thinking", thinking: "b".repeat(100) },
			],
		},
	];

	it("measures system, tool and turn characters, with the skill index counted apart", () => {
		const chars = measureSlots(transcript);
		expect(chars.system).toBe(400);
		expect(chars.skills).toBe(100);
		expect(chars.memory).toBe(0);
		expect(chars.handoff).toBe(0);
		expect(chars.tools).toBe(JSON.stringify([{ name: "read" }]).length);
		expect(chars.turns).toBe(600);
	});

	it("counts project memory and the Handoff note as their own slots", () => {
		const note = "<handoff>\nTask: x\n</handoff>";
		const wrapped = `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${note}\n</summary>`;
		const chars = measureSlots([
			{
				role: "system",
				content: "",
				sections: { preamble: "p".repeat(10), project_context: "m".repeat(70) },
			},
			{ role: "user", content: [{ type: "text", text: wrapped }] },
			{ role: "user", content: "hello" },
		]);
		expect(chars.system).toBe(10);
		expect(chars.memory).toBe(70);
		expect(chars.handoff).toBe(wrapped.length);
		expect(chars.turns).toBe(5);
		// pi's own summary is working history, not a Handoff note.
		const plain = measureSlots([
			{ role: "user", content: "The conversation history ... <summary>\npi's\n</summary>" },
		]);
		expect(plain.handoff).toBe(0);
	});

	it("splits the prompt total across all seven slots so they add up", () => {
		const t = slotsToTokens(
			{ system: 100, skills: 30, memory: 70, tools: 50, turns: 200, handoff: 40, anchor: 10 },
			1000,
			{ skills: 25, memory: 60 },
		);
		expect(t.skills).toBe(25);
		expect(t.memory).toBe(60);
		expect(t.system + t.skills + t.memory + t.tools + t.turns + t.handoff + t.anchor).toBe(1000);
		const none = slotsToTokens({ system: 100, tools: 50, turns: 200 }, 350);
		expect([none.skills, none.memory, none.handoff, none.anchor]).toEqual([0, 0, 0, 0]);
	});

	it("scales to the reported token total exactly", () => {
		const tokens = slotsToTokens({ system: 500, tools: 100, turns: 400 }, 250);
		expect(tokens.system + tokens.tools + tokens.turns).toBe(250);
		expect(tokens.system).toBeGreaterThan(tokens.turns);
	});

	it("keeps exact system and tools counts and splits the rest by characters", () => {
		// The same system prompt with token-dense turns: the system slot must not move.
		const a = slotsToTokens({ system: 3000, tools: 800, turns: 1000 }, 1000, { system: 500, tools: 200 });
		const b = slotsToTokens({ system: 3000, tools: 800, turns: 1000 }, 1600, { system: 500, tools: 200 });
		expect(a).toEqual({ system: 500, tools: 200, turns: 300, skills: 0, memory: 0, handoff: 0, anchor: 0 });
		expect(b).toEqual({ system: 500, tools: 200, turns: 900, skills: 0, memory: 0, handoff: 0, anchor: 0 });
		expect(slotsToTokens({ system: 400, tools: 40, turns: 0 }, undefined, { system: 90 })).toEqual({
			system: 90,
			tools: 10,
			turns: 0,
			skills: 0,
			memory: 0,
			handoff: 0,
			anchor: 0,
		});
	});

	it("estimates at 4 characters per token without a total", () => {
		expect(slotsToTokens({ system: 400, tools: 40, turns: 0 })).toEqual({
			system: 100,
			tools: 10,
			turns: 0,
			skills: 0,
			memory: 0,
			handoff: 0,
			anchor: 0,
		});
	});
});

describe("timings", () => {
	it("reads llama.cpp timings from the final chunk", () => {
		expect(
			extractTimings({
				choices: [],
				timings: { prompt_n: 120, prompt_ms: 85.5, cache_n: 9000, predicted_per_second: 57.3 },
			}),
		).toEqual({
			promptTokens: 120,
			promptMs: 85.5,
			cachedTokens: 9000,
			predictedTokens: undefined,
			tokensPerSecond: 57.3,
		});
	});

	it("returns undefined for chunks without timings", () => {
		expect(extractTimings({ choices: [{ delta: { content: "hi" } }] })).toBeUndefined();
		expect(extractTimings("text")).toBeUndefined();
		expect(extractTimings({ timings: {} })).toBeUndefined();
	});
});

describe("log", () => {
	it("appends JSONL by UTC day and reads it back", async () => {
		const log = new TelemetryLog(join(dir, "t"));
		await log.append({ t: "2026-12-10T03:00:00Z", ev: "session", session: "s1", kind: "start" });
		await log.append({ t: "2026-12-10T03:00:01Z", ev: "session", session: "s1", kind: "compaction" });
		const records = await log.readRecent(1);
		expect(records.map((r) => r.ev === "session" && r.kind)).toEqual(["start", "compaction"]);
		expect(fileForDate(join(dir, "t"), new Date("2026-12-10T03:00:00Z"))).toMatch(/2026-12-10\.jsonl$/);
	});

	it("prunes files older than the retention window", async () => {
		const log = new TelemetryLog(dir);
		await writeFile(join(dir, "2026-10-01.jsonl"), "");
		await writeFile(join(dir, "2026-12-09.jsonl"), "");
		await writeFile(join(dir, "notes.txt"), "");
		expect(await log.prune(30, new Date("2026-12-10T00:00:00Z"))).toBe(1);
		expect((await readdir(dir)).sort()).toEqual(["2026-12-09.jsonl", "notes.txt"]);
	});

	it("skips corrupt lines", async () => {
		await writeFile(
			join(dir, "2026-12-10.jsonl"),
			'{"ev":"session","session":"s","kind":"start","t":"x"}\n{"broken\n',
		);
		expect(await new TelemetryLog(dir).readRecent(1)).toHaveLength(1);
	});
});

describe("stats", () => {
	it("summarizes masking batches and idle unloads", () => {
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
			{ t, ev: "mask", session: "s", boundary: 5, hidden: 4, saved: 900 },
			{ t, ev: "mask", session: "s", boundary: 10, hidden: 9, saved: 2100 },
			{ t, ev: "unload", session: "s", tools: ["mcp__docs__query"] },
		];
		const text = formatSummary(summarizeSession(records as never, "s"));
		expect(text).toContain("Masking: 2 batches, 9 outputs hidden, about 2100 tokens saved per request");
		expect(text).toContain("Unloaded when idle: mcp__docs__query");
	});

	it("picks the latest session that made a model call", () => {
		const t = "2026-01-01T00:00:00Z";
		const records = [
			{
				t,
				ev: "call",
				session: "a",
				model: "m",
				slots: { system: 0, tools: 0, turns: 0 },
				prompt: 1,
				cached: 0,
				out: 1,
			},
			{ t, ev: "session", session: "b", kind: "start" },
		] as const;
		expect(latestSession(records as never)).toBe("a");
		expect(latestSession([records[1]] as never)).toBe("b");
		expect(latestSession([])).toBeUndefined();
	});

	it("summarizes calls, cache hits and tools for one session", () => {
		const call = (prompt: number, cached: number) => ({
			t: "x",
			ev: "call" as const,
			session: "s1",
			model: "m",
			slots: { system: 1000, tools: 500, turns: prompt - 1500 },
			prompt,
			cached,
			out: 100,
			pp_ms: 50,
			tps: 60,
		});
		const records = [
			call(4000, 0),
			call(6000, 4000),
			{
				t: "x",
				ev: "tool" as const,
				session: "s1",
				tool: "read",
				source: "builtin",
				ok: true,
				out_chars: 2000,
			},
			{
				t: "x",
				ev: "tool" as const,
				session: "s1",
				tool: "read",
				source: "builtin",
				ok: false,
				out_chars: 100,
			},
			{ t: "x", ev: "session" as const, session: "s1", kind: "compaction" },
			call(9999, 9999),
		];
		records[5].session = "other";
		const s = summarizeSession(records, "s1");
		expect(s.calls).toBe(2);
		expect(s.avgPrompt).toBe(5000);
		expect(s.maxPrompt).toBe(6000);
		expect(s.cacheHitRate).toBeCloseTo(0.4);
		expect(s.tools).toEqual([{ name: "read", calls: 2, failures: 1, avgOutChars: 1050 }]);
		expect(s.compactions).toBe(1);
		expect(formatSummary(s)).toContain("Cache hit rate: 40%");
	});
});

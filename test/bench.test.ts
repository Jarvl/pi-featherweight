import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	changedFiles,
	globToRegExp,
	outOfScope,
	overlapSeconds,
	parseStream,
	parseTokenCount,
	plan,
	type RunResult,
	runSettings,
	summarize,
	type TimedEvent,
	totals,
	windowFromModelList,
} from "../bench/lib.ts";
import { DEFAULT_SETTINGS } from "../src/settings.ts";

const assistant = (usage: Record<string, number>, content: unknown[] = []) => ({
	role: "assistant",
	content,
	usage,
});

describe("benchmark stream parsing", () => {
	const events: TimedEvent[] = [
		{ t: 0, event: { type: "agent_start" } },
		{ t: 100, event: { type: "turn_start" } },
		{ t: 100, event: { type: "message_start", message: { role: "assistant", content: [] } } },
		{ t: 1100, event: { type: "message_update" } },
		{ t: 1500, event: { type: "message_update" } },
		{
			t: 3100,
			event: {
				type: "message_end",
				message: assistant({ input: 2000, cacheRead: 0, cacheWrite: 0, output: 100 }, [
					{ type: "toolCall", name: "read" },
				]),
			},
		},
		{ t: 3200, event: { type: "tool_execution_end", toolName: "read", isError: true } },
		{ t: 3300, event: { type: "turn_start" } },
		{ t: 3300, event: { type: "message_start", message: { role: "assistant", content: [] } } },
		{ t: 3500, event: { type: "message_update" } },
		{
			t: 4500,
			event: {
				type: "message_end",
				message: assistant({ input: 500, cacheRead: 2000, cacheWrite: 0, output: 50 }, [
					{ type: "text", text: "The answer is 42." },
				]),
			},
		},
		{ t: 4600, event: { type: "compaction_end", result: {}, aborted: false } },
		{ t: 4700, event: { type: "compaction_end", aborted: true } },
		{ t: 4800, event: { type: "agent_settled", aborted: false } },
	];

	it("reads calls, timings, tool errors, compactions and the answer", () => {
		const m = parseStream(events);
		expect(m.calls).toEqual([
			{ prompt: 2000, uncached: 2000, cached: 0, output: 100, prefillSec: 1, decodeSec: 2 },
			{ prompt: 2500, uncached: 500, cached: 2000, output: 50, prefillSec: 0.2, decodeSec: 1 },
		]);
		expect(m).toMatchObject({ toolCalls: 1, toolErrors: 1, compactions: 1, settled: true });
		expect(m.answer).toBe("The answer is 42.");
	});

	it("counts malformed tool calls by kind, apart from ordinary tool errors", () => {
		const end = (toolName: string, text: string) => ({
			t: 1,
			event: {
				type: "tool_execution_end",
				toolName,
				isError: true,
				result: { content: [{ type: "text", text }] },
			},
		});
		const m = parseStream([
			end("nope", "Tool nope not found"),
			end("nope", "Tool nope not found"),
			end("read", 'Validation failed for tool "read":\n  - path: required'),
			end("read", "ENOENT: no such file or directory"),
		]);
		expect(m).toMatchObject({ toolCalls: 4, toolErrors: 4, unknownTools: 2, badArguments: 1 });
	});

	it("totals tokens, cache hits and speeds the same way for every model", () => {
		const t = totals(parseStream(events).calls);
		expect(t).toMatchObject({ calls: 2, promptTotal: 4500, promptPeak: 2500, outputTotal: 150 });
		expect(t.cacheHit).toBeCloseTo(2000 / 4500);
		expect(t.ppTps).toBe(2083.3); // 2,500 uncached tokens over 1.2 s
		expect(t.tgTps).toBe(50); // 150 tokens over 3 s
	});

	it("leaves speed out when a call didn't stream", () => {
		const t = totals([{ prompt: 10, uncached: 10, cached: 0, output: 5 }]);
		expect(t.ppTps).toBeUndefined();
		expect(t.tgTps).toBeUndefined();
	});
});

describe("benchmark scope and order", () => {
	it("matches globs on forward-slash paths", () => {
		expect(globToRegExp("src/**").test("src/admin/audit.ts")).toBe(true);
		expect(globToRegExp("src/*.ts").test("src/admin/audit.ts")).toBe(false);
		expect(globToRegExp("report.md").test("report.mdx")).toBe(false);
		expect(globToRegExp("src/**/x.ts").test("src/x.ts")).toBe(true);
	});

	it("finds changed and out-of-scope files", () => {
		const before = new Map([
			["a.ts", "1"],
			["b.ts", "2"],
		]);
		const after = new Map([
			["a.ts", "9"],
			["c.ts", "3"],
		]);
		const changed = changedFiles(before, after);
		expect(changed).toEqual(["a.ts", "b.ts", "c.ts"]);
		expect(outOfScope(changed, ["a.ts"])).toEqual(["b.ts", "c.ts"]);
	});

	it("groups runs by model and alternates which setup goes first", () => {
		const p = plan(["m1", "m2"], ["stock", "featherweight"], ["t1", "t2"], 2);
		expect(p).toHaveLength(16);
		expect(p.slice(0, 8).every((r) => r.model === "m1")).toBe(true);
		const firstSetups = p.filter((_, i) => i % 2 === 0).map((r) => `${r.task}#${r.run}:${r.setup}`);
		expect(firstSetups.slice(0, 4)).toEqual([
			"t1#1:stock",
			"t2#1:featherweight",
			"t1#2:featherweight",
			"t2#2:stock",
		]);
	});
});

describe("benchmark report", () => {
	const result = (over: Partial<RunResult>): RunResult => ({
		model: "m",
		setup: "stock",
		task: "t",
		run: 1,
		pass: true,
		changed: [],
		outOfScope: [],
		wallSec: 10,
		calls: 4,
		promptTotal: 1000,
		promptPeak: 400,
		outputTotal: 100,
		cacheHit: 0.5,
		ppTps: 1000,
		tgTps: 40,
		toolCalls: 3,
		toolErrors: 0,
		compactions: 0,
		answer: "",
		at: "",
		...over,
	});

	it("summarizes medians with ranges per task and over all tasks, and flags remote models", () => {
		const md = summarize([
			result({}),
			result({ run: 2, pass: false, wallSec: 30, tgTps: 30 }),
			result({ model: "r", remote: true }),
		]);
		expect(md).toContain("| m | stock | t | 1/2 | 20 (10-30) |");
		expect(md).toContain("| m | stock | (all tasks) | 1/2 |");
		expect(md).toContain("35.0 (30.0-40.0)");
		expect(md).toContain("| r (remote) | stock | t | 1/1 |");
		expect(md).toContain("not comparable with local models");
	});

	it("shows the malformed counts per model and setup", () => {
		const md = summarize([
			result({ unknownTools: 3, badArguments: 2 }),
			result({ run: 2, unknownTools: 1, badArguments: 0 }),
		]);
		expect(md).toContain("| unknown tool | bad arguments |");
		expect(md).toContain("| 2 (1-3) | 1 (0-2) |");
	});

	it("measures overlap with the other lane and notes it for local runs", () => {
		expect(
			overlapSeconds(1000, 11_000, [
				[0, 3000],
				[2000, 4000],
				[9000, 20_000],
			]),
		).toBe(5);
		expect(overlapSeconds(1000, 2000, [[3000, 4000]])).toBe(0);
		const md = summarize([
			result({ overlapSec: 5 }),
			result({ run: 2 }),
			result({ model: "r", remote: true, overlapSec: 9 }),
		]);
		expect(md).toContain("1 of 2 local runs overlapped with remote runs (median 50% of their time)");
	});

	it("reads the context window from pi --list-models", () => {
		const listing = [
			"provider   model           context  max-out  thinking  images",
			"llama.cpp  qwen3.5-9b      65.5K    8.2K     yes       no",
			"studio     qwen4           131.1K   32.8K    no        no",
		].join("\n");
		expect(windowFromModelList(listing, "llama.cpp", "qwen3.5-9b")).toBe(65500);
		expect(windowFromModelList(listing, "studio", "qwen4")).toBe(131100);
		expect(windowFromModelList(listing, "studio", "qwen4-uncensored")).toBeUndefined();
		expect(parseTokenCount("1M")).toBe(1_000_000);
		expect(parseTokenCount("8192")).toBe(8192);
	});
});

describe("settings a run records", () => {
	const dir = mkdtempSync(join(tmpdir(), "fw-bench-settings-"));

	it("holds the effective settings: the defaults with the file's changes on top", () => {
		const file = join(dir, "settings.json");
		writeFileSync(file, JSON.stringify({ masking: { keepTurns: 7 } }));
		const recorded = runSettings("featherweight", file);
		expect(recorded).toEqual({
			loaded: true,
			settings: { ...DEFAULT_SETTINGS, masking: { ...DEFAULT_SETTINGS.masking, keepTurns: 7 } },
		});
	});

	it("holds the defaults when there is no settings file", () => {
		expect(runSettings("featherweight", join(dir, "missing.json"))).toEqual({
			loaded: true,
			settings: DEFAULT_SETTINGS,
		});
	});

	it("holds the defaults when the file cannot be read, as featherweight itself falls back", () => {
		const file = join(dir, "broken.json");
		writeFileSync(file, "{ nope");
		expect(runSettings("featherweight", file)).toEqual({ loaded: true, settings: DEFAULT_SETTINGS });
	});

	it("says featherweight was not loaded for the stock arm, whatever the file holds", () => {
		const file = join(dir, "stock.json");
		writeFileSync(file, JSON.stringify({ masking: { keepTurns: 7 } }));
		expect(runSettings("stock", file)).toEqual({ loaded: false });
	});
});

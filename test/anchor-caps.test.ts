import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	buildAnchor,
	clip,
	isAnchor,
	lastError,
	latestPlan,
	latestTask,
	parsePlan,
} from "../src/anchor/anchor.ts";
import { registerAnchor } from "../src/anchor/index.ts";
import { capContextFiles, capHead, capTail, outputNote, readNote, tailNote } from "../src/caps/cap.ts";
import { registerCaps } from "../src/caps/index.ts";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { measureSlots } from "../src/telemetry/slots.ts";
import { formatSummary, summarizeSession } from "../src/telemetry/stats.ts";
import { fakePi } from "./fake-pi.ts";

type Msg = { role: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean };

const planCall = (id: string, steps: unknown[]): Msg => ({
	role: "assistant",
	content: [{ type: "toolCall", id, name: "plan", arguments: { steps } }],
});
const result = (id: string, tool: string, text: string, isError = false): Msg => ({
	role: "toolResult",
	toolCallId: id,
	toolName: tool,
	content: [{ type: "text", text }],
	isError,
});

/** Runs every handler for `name` in order, chaining returned messages like pi does. */
async function runContext(pi: ReturnType<typeof fakePi>, messages: Msg[], ctx: unknown = {}) {
	let current = messages;
	for (const h of pi.handlers.get("context") ?? []) {
		const r = (await h({ type: "context", messages: current }, ctx)) as { messages?: Msg[] } | undefined;
		if (r?.messages) current = r.messages;
	}
	return current;
}

describe("anchor helpers", () => {
	it("finds the latest user request and skips anchors", () => {
		const msgs: Msg[] = [
			{ role: "user", content: "first" },
			{ role: "user", content: [{ type: "text", text: "second" }] },
			{ role: "user", content: [{ type: "text", text: "<task_anchor>\nTask: old\n</task_anchor>" }] },
		];
		expect(isAnchor(msgs[2] as Msg)).toBe(true);
		expect(latestTask(msgs)).toBe("second");
		expect(latestTask([])).toBeUndefined();
	});

	it("parses plans and drops empty steps", () => {
		expect(
			parsePlan({ steps: [{ text: " a ", status: "done" }, { text: "" }, "b", { text: "c", status: "x" }] }),
		).toEqual([
			{ text: "a", status: "done" },
			{ text: "b", status: "todo" },
			{ text: "c", status: "todo" },
		]);
		expect(parsePlan({})).toBeUndefined();
	});

	it("uses the latest plan call that did not fail", () => {
		const msgs = [
			{ role: "user", content: "task" },
			planCall("p1", [{ text: "one", status: "doing" }]),
			result("p1", "plan", "Plan saved"),
			planCall("p2", []),
			result("p2", "plan", "steps must list at least one step", true),
		];
		expect(latestPlan(msgs)).toEqual([{ text: "one", status: "doing" }]);
	});

	it("reports an error only when the most recent tool result failed", () => {
		const failed = [result("a", "read", "ENOENT: no such file", true)];
		expect(lastError(failed)).toEqual({ tool: "read", text: "ENOENT: no such file" });
		expect(lastError([...failed, result("b", "read", "ok")])).toBeUndefined();
	});

	it("does not count a shell command's non-zero exit as a failure", () => {
		expect(
			lastError([result("a", "bash", "(no output)\n\nCommand exited with code 1", true)]),
		).toBeUndefined();
		expect(lastError([result("a", "powershell", "exit 1", true)])).toBeUndefined();
	});

	it("clips to the budget, keeping start and end", () => {
		const text = `START${"x".repeat(500)}END`;
		const out = clip(text, 100);
		expect(out.length).toBe(100);
		expect(out.startsWith("START")).toBe(true);
		expect(out.endsWith("END")).toBe(true);
		expect(out).toContain("[…]");
		expect(clip("short", 100)).toBe("short");
	});
});

describe("buildAnchor", () => {
	it("restates task, plan and the last error", () => {
		const msgs = [
			{ role: "user", content: "Fix the login bug" },
			planCall("p", [
				{ text: "find it", status: "done" },
				{ text: "fix it", status: "doing" },
				{ text: "test it", status: "todo" },
			]),
			result("p", "plan", "Plan saved"),
			result("b", "edit", "Could not find the exact text", true),
		];
		const text = buildAnchor(msgs, { maxChars: 2000, planTool: true }) ?? "";
		expect(text).toBe(
			"<task_anchor>\nTask: Fix the login bug\n\nPlan (1/3 done):\n[x] find it\n[>] fix it\n[ ] test it\n\n" +
				"Last tool call failed (edit): Could not find the exact text\n</task_anchor>",
		);
	});

	it("points to the plan tool when there is no plan, and is empty with no request", () => {
		const text = buildAnchor([{ role: "user", content: "hi" }], { maxChars: 2000, planTool: true });
		expect(text).toContain("Plan: none yet. For work with several steps, call plan first.");
		expect(buildAnchor([{ role: "user", content: "hi" }], { maxChars: 2000, planTool: false })).not.toContain(
			"Plan",
		);
		expect(buildAnchor([], { maxChars: 2000, planTool: true })).toBeUndefined();
	});

	it("stays within its budget for a long request, keeping both ends", () => {
		const task = `BEGIN ${"word ".repeat(2000)} FINISH`;
		const text = buildAnchor([{ role: "user", content: task }], { maxChars: 1000, planTool: true }) ?? "";
		expect(text.length).toBeLessThanOrEqual(1000);
		expect(text).toContain("BEGIN");
		expect(text).toContain("FINISH");
	});
});

describe("anchor hook and plan tool", () => {
	it("appends the anchor as the last message, sized from the window", async () => {
		const pi = fakePi();
		registerAnchor(pi.api, DEFAULT_SETTINGS);
		const msgs: Msg[] = [{ role: "user", content: "x".repeat(20000) }];
		const out = await runContext(pi, msgs, { model: { id: "m", contextWindow: 10000 } });
		expect(out).toHaveLength(2);
		const anchor = out[1] as Msg;
		expect(isAnchor(anchor)).toBe(true);
		// 5% of 10,000 tokens at 4 characters each = 2,000 characters.
		expect(((anchor.content as { text: string }[])[0]?.text ?? "").length).toBeLessThanOrEqual(2000);
		expect(msgs).toHaveLength(1);
	});

	it("registers the plan tool, which saves steps and rejects an empty plan", async () => {
		const pi = fakePi();
		registerAnchor(pi.api, DEFAULT_SETTINGS);
		const tool = pi.tools.get("plan");
		expect(tool).toBeDefined();
		const r = (await tool?.execute?.("id", {
			steps: [
				{ text: "a", status: "done" },
				{ text: "b", status: "todo" },
			],
		})) as {
			content: { text: string }[];
		};
		expect(r.content[0]?.text).toBe("Plan saved (1/2 done). Next: b");
		await expect(tool?.execute?.("id", { steps: [] })).rejects.toThrow();
	});

	it("nudges a repeated plan and refuses a long run of plan calls", async () => {
		const pi = fakePi();
		registerAnchor(pi.api, DEFAULT_SETTINGS);
		const tool = pi.tools.get("plan");
		const steps = [
			{ text: "a", status: "doing" },
			{ text: "b", status: "todo" },
		];
		const run = async () =>
			((await tool?.execute?.("id", { steps })) as { content: { text: string }[] } | undefined)?.content[0]
				?.text;
		expect(await run()).toBe("Plan saved (0/2 done). Next: a");
		expect(await run()).toContain("Plan unchanged (0/2 done). Do not call plan again");
		expect(await run()).toContain("Plan unchanged");
		await expect(run()).rejects.toThrow(/Not saved: plan was called 4 times in a row/);
		// Any other tool resets the run.
		await pi.emit("tool_execution_end", { toolName: "read" });
		expect(await run()).toContain("Plan unchanged");
		// So does a new prompt.
		await run();
		await run();
		await expect(run()).rejects.toThrow();
		await pi.emit("before_agent_start", {});
		expect(await run()).toContain("Plan unchanged");
	});

	it("can run without the plan tool, or not at all", async () => {
		const noTool = fakePi();
		registerAnchor(noTool.api, mergeSettings(DEFAULT_SETTINGS, { anchor: { planTool: false } }));
		expect(noTool.tools.has("plan")).toBe(false);
		expect(noTool.handlers.get("context")).toHaveLength(1);

		const off = fakePi();
		registerAnchor(off.api, mergeSettings(DEFAULT_SETTINGS, { anchor: { enabled: false } }));
		expect(off.handlers.get("context")).toBeUndefined();
	});

	it("is counted as its own slot by telemetry", () => {
		const slots = measureSlots([
			{ role: "user", content: "task" },
			{ role: "user", content: [{ type: "text", text: "<task_anchor>\nTask: task\n</task_anchor>" }] },
		]);
		expect(slots.anchor).toBe("<task_anchor>\nTask: task\n</task_anchor>".length);
	});
});

describe("capHead and notes", () => {
	it("keeps whole lines from the start", () => {
		const c = capHead("aaa\nbbb\nccc\nddd", 8);
		expect(c).toEqual({ text: "aaa\nbbb", keptLines: 2, totalLines: 4, totalChars: 15 });
		expect(capHead("fits", 10)).toBeUndefined();
	});

	it("cuts a single over-long first line", () => {
		expect(capHead("x".repeat(50), 10)?.text).toBe("x".repeat(10));
	});

	it("tells the model the size and how to read the rest", () => {
		const c = capHead("aaa\nbbb\nccc\nddd", 8);
		if (!c) throw new Error("expected a cap");
		expect(outputNote(c, "/o/s/c1.full.txt")).toBe(
			'[Output truncated to save context: showing lines 1-2 of 4 (7 of 15 characters). Full output saved to /o/s/c1.full.txt. To see more, call read with path "/o/s/c1.full.txt" and offset 3.]',
		);
	});

	it("keeps whole lines from the end for tail caps", () => {
		const c = capTail("aaa\nbbb\nccc\nddd", 8);
		expect(c).toEqual({ text: "ccc\nddd", keptLines: 2, totalLines: 4, totalChars: 15 });
		expect(capTail("x".repeat(50) + "END", 10)?.text).toBe(`${"x".repeat(7)}END`);
		if (!c) throw new Error("expected a cap");
		expect(tailNote(c, "/o/f.txt")).toBe(
			'[Output truncated to save context: showing the last 2 of 4 lines (7 of 15 characters). Full output saved to /o/f.txt. To see the start, call read with path "/o/f.txt".]',
		);
	});

	it("points a capped read back to the file, counting from its offset", () => {
		const c = capHead("aaa\nbbb\nccc\nddd", 8);
		if (!c) throw new Error("expected a cap");
		expect(readNote(c, "src/a.ts", 41)).toBe(
			'[Output truncated to save context: showing lines 41-42 of src/a.ts (7 of 15 characters). To see more, call read with path "src/a.ts" and offset 43.]',
		);
	});

	it("fits context files into the budget with a pointer to the full file", () => {
		const big = Array.from({ length: 200 }, (_, i) => `rule ${i}`).join("\n");
		const { files, cut } = capContextFiles(
			[
				{ path: "/p/AGENTS.md", content: big },
				{ path: "/p/small.md", content: "short" },
			],
			1000,
		);
		expect(cut).toBe(1);
		expect(files[0]?.content.length).toBeLessThanOrEqual(1000);
		expect(files[0]?.content).toContain("Read /p/AGENTS.md for the rest.");
		expect(files[1]?.content).toBe("short");
	});
});

describe("caps hooks", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "fw-caps-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	const settings = () => mergeSettings(DEFAULT_SETTINGS, { masking: { outputsDir: dir } });
	const ctx = { model: { id: "m", contextWindow: 1000 }, sessionManager: { getSessionId: () => "sess" } };

	const callResult = async (pi: ReturnType<typeof fakePi>, event: Record<string, unknown>) => {
		const [handler] = pi.handlers.get("tool_result") ?? [];
		return (await handler?.(event, ctx)) as { content: { type: string; text?: string }[] };
	};
	const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");

	it("caps a large tool result, saves the full output and reports it", async () => {
		const pi = fakePi();
		const bus = new EventBus();
		const caps: FeatherweightEvents["cap"][] = [];
		bus.on("cap", (e) => caps.push(e));
		registerCaps(pi.api, settings(), bus);
		await pi.emit("session_start", { type: "session_start" }, ctx);

		const full = numbered(300);
		const r = await callResult(pi, {
			toolName: "mcp__docs__query",
			toolCallId: "call-1",
			input: {},
			content: [
				{ type: "text", text: full },
				{ type: "image", data: "", mimeType: "image/png" },
			],
		});

		// 15% of 1,000 tokens at 4 characters each = 600 characters, plus the note.
		const text = r.content[0]?.text ?? "";
		const saved = join(dir, "sess", "call-1.full.txt");
		expect(text.startsWith("line 0\nline 1")).toBe(true);
		expect(text).toContain(`Full output saved to ${saved}`);
		expect(r.content[1]?.type).toBe("image");
		expect(readFileSync(saved, "utf8")).toBe(full);
		expect(caps).toEqual([{ tool: "mcp__docs__query", fromChars: full.length, toChars: expect.any(Number) }]);
		expect(caps[0]?.toChars).toBeLessThanOrEqual(600);
	});

	it("keeps the end of bash output, with the note first", async () => {
		const pi = fakePi();
		registerCaps(pi.api, settings());
		const r = await callResult(pi, {
			toolName: "bash",
			toolCallId: "b1",
			input: { command: "make" },
			content: [{ type: "text", text: `${numbered(300)}\nerror: build failed` }],
		});
		const text = r.content[0]?.text ?? "";
		expect(text.startsWith("[Output truncated to save context: showing the last")).toBe(true);
		expect(text.endsWith("error: build failed")).toBe(true);
	});

	it("points a capped read at the original file and saves no copy", async () => {
		const pi = fakePi();
		registerCaps(pi.api, settings());
		const r = await callResult(pi, {
			toolName: "read",
			toolCallId: "r1",
			input: { path: "logs/app.log", offset: 101 },
			content: [{ type: "text", text: numbered(300) }],
		});
		const text = r.content[0]?.text ?? "";
		expect(text).toMatch(
			/^\[Partial read: showing lines 101-\d+ of logs\/app\.log\. Lines \d+-400 were not shown\. Grep the file or read from offset \d+/,
		);
		expect(text.split("\n")[1]).toBe("line 0");
		expect(text).toMatch(/showing lines 101-\d+ of logs\/app\.log/);
		expect(text).toMatch(/call read with path "logs\/app\.log" and offset \d+\.\]$/);
		expect(existsSync(join(dir, "sess"))).toBe(false);
		expect(existsSync(join(dir, "unknown"))).toBe(false);
	});

	it("leaves small results alone", async () => {
		const pi = fakePi();
		registerCaps(pi.api, settings());
		const [handler] = pi.handlers.get("tool_result") ?? [];
		expect(
			await handler?.({ toolName: "read", toolCallId: "c", content: [{ type: "text", text: "ok" }] }, ctx),
		).toBe(undefined);
	});

	it("shrinks context files in place before the prompt is built", async () => {
		const pi = fakePi();
		registerCaps(pi.api, settings());
		const files = [
			{ path: "/p/AGENTS.md", content: Array.from({ length: 500 }, (_, i) => `rule ${i}`).join("\n") },
		];
		const [handler] = pi.handlers.get("before_agent_start") ?? [];
		await handler?.({ systemPromptOptions: { contextFiles: files } }, ctx);
		// 3% of 1,000 tokens at 4 characters each = 120 characters.
		expect(files[0]?.content.length).toBeLessThan(400);
		expect(files[0]?.content).toContain("Read /p/AGENTS.md for the rest.");
	});

	it("registers nothing when disabled", () => {
		const pi = fakePi();
		registerCaps(pi.api, mergeSettings(DEFAULT_SETTINGS, { caps: { enabled: false } }));
		expect(pi.handlers.size).toBe(0);
	});
});

describe("stats for anchor and caps", () => {
	it("shows the anchor slot and capped outputs", () => {
		const t = "2026-01-01T00:00:00Z";
		const records = [
			{
				t,
				ev: "call",
				session: "s",
				model: "m",
				slots: { system: 100, tools: 200, turns: 300, anchor: 40 },
				prompt: 640,
				cached: 0,
				out: 1,
			},
			{ t, ev: "cap", session: "s", tool: "bash", from: 5000, to: 1200 },
			{ t, ev: "cap", session: "s", tool: "read", from: 3000, to: 1200 },
		];
		const text = formatSummary(summarizeSession(records as never, "s"));
		expect(text).toContain("turns 300, anchor 40)");
		expect(text).toContain("Capped outputs: 2, about 5600 tokens kept out of context");
	});
});

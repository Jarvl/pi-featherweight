/**
 * Scenarios for features that share one pi event. Each runs the whole extension in a real pi
 * session (see scenario.ts) and reads only Requests, Telemetry records and Saved outputs.
 */

import { Type } from "typebox";
import { afterEach, describe, expect, test } from "vitest";
import type { TelemetryRecord } from "../../src/telemetry/log.ts";
import {
	callTool,
	cleanUpScenarios,
	declaredTools,
	type Request,
	reply,
	resultText,
	startScenario,
	textOf,
	turnsOf,
} from "./scenario.ts";

afterEach(cleanUpScenarios);

const lines = (n: number, tag: string) =>
	Array.from({ length: n }, (_, i) => `${tag} line ${i + 1} ${"x".repeat(40)}`).join("\n");

/** What happened, in order, leaving out the per-call and per-tool records. */
const actions = (records: TelemetryRecord[]) =>
	records.flatMap((r) =>
		r.ev === "repair"
			? [`repair:${r.kind}`]
			: r.ev === "gate"
				? [`gate:${r.result}`]
				: r.ev === "cap" || r.ev === "mask" || r.ev === "unload" || r.ev === "handoff"
					? [r.ev]
					: [],
	);

describe("tool_result: repair, then caps", () => {
	test("a repair note on a result over its Budget keeps its first line, and the whole note is saved", async () => {
		const long = (tag: string) => `"${tag}": "${"y".repeat(3000)}",`;
		const content = `{\n${long("a")}\n${long("b")}\n`;
		const s = await startScenario({
			window: 8000,
			// Budget: 15% of 8000 tokens, about 4800 characters.
			syntax: async () => ({ ok: false, message: "Unexpected end of input", line: 3 }),
			script: [callTool("write", { path: "data.json", content }, "w1"), reply("done")],
		});
		await s.prompt("Write data.json.");

		const result = resultText(s.requests[1], "w1") ?? "";
		const warning = "Warning: data.json now has a syntax error: Unexpected end of input at line 3.";
		expect(result).toContain(warning);
		expect(result).toContain("[Output truncated to save context");
		expect(result.length).toBeLessThan(4800 + 600);

		const saved = Object.entries(s.savedOutputs()).find(([path]) => path.endsWith("/w1.full.txt"))?.[1] ?? "";
		expect(saved).toContain(warning);
		expect(saved).toContain(long("b"));
		expect(saved.length).toBeGreaterThan(result.length);

		expect(actions(await s.end())).toEqual(["repair:syntax_warning", "cap"]);
	});
});

describe("tool_call: the loop guard, then repair", () => {
	test("repeats of an edit that repair rewrites count as the same call", async () => {
		// Under-indented oldText: repair matches it to the file and re-indents it, every time.
		const edit = () =>
			callTool("edit", {
				path: "a.py",
				edits: [{ oldText: "if True:\n    pass", newText: "if True:\n    pass\n    pass" }],
			});
		const s = await startScenario({
			files: { "a.py": "def f():\n    if True:\n        pass\n    return 1\n" },
			settings: { loopGuard: { stopAt: 3 } },
			script: [edit(), edit(), edit()],
		});
		await s.prompt("Add a pass.");

		// The third call is stopped before it runs, and the run ends there.
		expect(s.requests).toHaveLength(3);
		expect(s.file("a.py")).toBe(
			"def f():\n    if True:\n        pass\n        pass\n        pass\n    return 1\n",
		);
		expect(actions(await s.end())).toEqual([
			"repair:indent_fixed",
			"repair:indent_fixed",
			"repair:loop_stop",
		]);
	});
});

describe("context: Masking, the cut after a Handoff, then the Anchor", () => {
	test("each Request extends the one before it, except where a Masking batch or a Handoff is recorded", async () => {
		const files: Record<string, string> = { "big.txt": lines(150, "big") };
		for (let i = 1; i <= 11; i++) files[`f${i}.txt`] = lines(60, `f${i}`);
		const script = [];
		// Reads fill the Window until Masking starts; writes carry large arguments Masking cannot
		// remove, so the Transcript reaches the Handoff threshold; then more reads bring the Anchor back.
		for (let i = 1; i <= 5; i++) script.push(callTool("read", { path: `f${i}.txt` }, `r${i}`));
		for (let i = 1; i <= 4; i++)
			script.push(callTool("write", { path: `w${i}.txt`, content: lines(155, `w${i}`) }, `w${i}`));
		script.push(callTool("read", { path: "big.txt" }, "big"));
		for (let i = 6; i <= 11; i++) script.push(callTool("read", { path: `f${i}.txt` }, `r${i}`));
		script.push(reply("done"));
		const s = await startScenario({
			window: 16000,
			files,
			settings: { masking: { keepTurns: 2 } },
			// pi compacts at window - reserveTokens: the same point as featherweight's 75% threshold.
			piSettings: { compaction: { enabled: true, reserveTokens: 4000, keepRecentTokens: 2000 } },
			script,
		});
		await s.prompt("Read the files then write the reports.");
		const requests = s.requests;
		const saved = s.savedOutputs();
		const records = await s.end();

		// Which Requests a Masking batch or a Handoff was recorded for: the record comes before the
		// Request's own call record.
		const rewritten: ("mask" | "handoff" | undefined)[] = [];
		let pending: "mask" | "handoff" | undefined;
		for (const r of records) {
			if (r.ev === "handoff") pending = "handoff";
			else if (r.ev === "mask") pending ??= "mask";
			else if (r.ev === "call") {
				rewritten.push(pending);
				pending = undefined;
			}
		}
		expect(rewritten).toHaveLength(requests.length);
		expect(rewritten.filter((x) => x === "handoff")).toHaveLength(1);
		const handoffAt = rewritten.indexOf("handoff");
		// Masking ran both before and after the Handoff.
		expect(rewritten.slice(0, handoffAt)).toContain("mask");
		expect(rewritten.slice(handoffAt + 1)).toContain("mask");

		// Timestamps are pi's bookkeeping and are not sent to the model.
		const sent = (r: Request) => r.messages.map((m) => ({ ...m, timestamp: undefined }));
		for (let i = 1; i < requests.length; i++) {
			const before = sent(requests[i - 1] as Request);
			const now = sent(requests[i] as Request);
			if (rewritten[i] === "handoff") continue;
			if (rewritten[i] === "mask") {
				// A Masking batch never touches the system message or the Task.
				expect(now.slice(0, 2), `Request ${i}`).toEqual(before.slice(0, 2));
				continue;
			}
			expect(now.slice(0, before.length), `Request ${i} extends Request ${i - 1}`).toEqual(before);
		}

		// The Handoff's Request: the note, the last reply, and its unread result cut to its Budget
		// with the Anchor after it.
		const handoff = turnsOf(requests[handoffAt] as Request);
		expect(handoff.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(textOf(handoff[0])).toContain("<handoff>");
		const kept = textOf(handoff[2]);
		expect(kept).toContain("big line 1 ");
		expect(kept).not.toContain("big line 150 ");
		expect(kept).toContain("[Cut at the handoff to save context");
		expect(kept.trimEnd().endsWith("</task_anchor>")).toBe(true);
		expect(Object.entries(saved).find(([path]) => path.endsWith("/big.full.txt"))?.[1]).toContain(
			"big line 150 ",
		);

		// Every Placeholder in the last Request points to a Saved output that exists.
		const placeholders = turnsOf(requests.at(-1) as Request)
			.map((m) => /Full text saved to (.+?); read that file/.exec(textOf(m))?.[1])
			.filter((path) => path !== undefined);
		expect(placeholders.length).toBeGreaterThan(0);
		const savedNames = Object.keys(saved).map((path) => path.split("/").at(-1));
		for (const path of placeholders) expect(savedNames).toContain(path.split(/[\\/]/).at(-1));
	});
});

describe("turn_end: idle unload, length recovery, then the Completion gate", () => {
	test("a cut-off reply and a final answer each get one continuation, from one feature", async () => {
		let checksBeforeFinalAnswer = -1;
		let edited = false;
		const s = await startScenario({
			files: {
				"AGENTS.md": "completion-checks:\n- npm test\n",
				"a.txt": "one\n",
				"f1.txt": lines(20, "f1"),
			},
			// A loaded tool goes idle on the fourth Turn, and every Turn starts a Masking batch, so the
			// unload falls on the same turn_end as the cut-off reply.
			settings: { tools: { idleTurns: 4 }, masking: { trigger: "turns", keepTurns: 1, batchTurns: 1 } },
			tools: [
				{
					name: "widget_lookup",
					label: "widget_lookup",
					description: "Look up a widget by its part number",
					parameters: Type.Object({ part: Type.String() }),
					execute: async () => ({ content: [{ type: "text", text: "widget 7" }], details: {} }),
				},
			],
			// Passes on the untouched files, fails once a.txt is changed.
			runCheck: () =>
				edited
					? { code: 1, output: "FAIL test/a.test.ts > reads one\n1 failed", timedOut: false }
					: { code: 0, output: "1 passed", timedOut: false },
			script: [
				callTool("tool_search", { query: "widget part number" }),
				callTool("write", { path: "a.txt", content: "two\n" }),
				callTool("read", { path: "f1.txt" }),
				() => {
					edited = true;
					return reply("Let me think about this for a long", "length");
				},
				() => {
					checksBeforeFinalAnswer = s.checkRuns.length;
					return reply("Done.");
				},
				reply("The failing test checks the old text; nothing more to change."),
			],
		});
		await s.prompt("Change a.txt to say two.");
		const [, , , beforeCutOff, afterCutOff, afterFinalAnswer] = s.requests;

		// The cut-off reply: the idle tool is unloaded and length recovery alone continues the
		// Prompt. The Completion gate has only taken its baseline.
		expect(declaredTools(beforeCutOff)).toContain("widget_lookup");
		expect(declaredTools(afterCutOff)).not.toContain("widget_lookup");
		const added = (r: Request | undefined, n: number) => turnsOf(r as Request).slice(n);
		const cutOff = added(afterCutOff, turnsOf(beforeCutOff as Request).length);
		expect(cutOff.map((m) => m.role)).toEqual(["assistant", "user"]);
		expect(textOf(cutOff[1])).toMatch(/^\[Output limit\]/);
		expect(checksBeforeFinalAnswer).toBe(1);

		// The final answer: the Completion gate alone continues it, with one Send-back.
		const final = added(afterFinalAnswer, turnsOf(afterCutOff as Request).length);
		expect(final.map((m) => m.role)).toEqual(["assistant", "user"]);
		expect(textOf(final[1])).toMatch(/^\[Completion check 1 of 3\]/);
		expect(s.checkRuns).toEqual(["npm test", "npm test"]);

		expect(actions(await s.end())).toEqual([
			"gate:baseline",
			"mask",
			"mask",
			"unload",
			"repair:length_recovery",
			"mask",
			"gate:fail",
			"mask",
		]);
	});
});

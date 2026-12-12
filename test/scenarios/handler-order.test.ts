/**
 * Scenarios for features that share one pi event. Each runs the whole extension in a real pi
 * session (see scenario.ts) and reads Requests, Telemetry records and Saved outputs, plus the
 * working directory's files and the Completion checks its fake runner was asked to run.
 */

import { Type } from "typebox";
import { afterEach, describe, expect, test } from "vitest";
import type { TelemetryRecord } from "../../src/telemetry/log.ts";
import {
	callTool,
	cleanUpScenarios,
	declaredTools,
	messagesOf,
	type Request,
	reply,
	resultText,
	startScenario,
	textOf,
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

		const saved = s.savedOutput("w1.full.txt") ?? "";
		expect(saved).toContain(warning);
		expect(saved).toContain(long("b"));
		expect(saved.length).toBeGreaterThan(result.length);

		expect(actions(await s.end())).toEqual(["repair:syntax_warning", "cap"]);
	});

	const longLine = (i: number) => `const v${i} = "${"y".repeat(1200)}";`;
	const repeated = ["const alpha = computeAlpha(1, 2, 3);", "const beta = computeBeta(4, 5, 6);"];
	const syntaxHeadline = "Warning: a.ts now has a syntax error: Unexpected token at line 3.";
	const duplicateHeadline =
		"Warning: the last 2 lines of your new text in a.ts (lines 8-9) are the same as the 2 lines right after it (lines 10-11), so they are probably duplicated now.";
	/** An edit that gets a syntax warning and a duplicate-lines warning; `lines` are the file's first six. */
	const twoNotes = (lines: string[], window: number) =>
		startScenario({
			window,
			files: { "a.ts": `${lines.join("\n")}\n// anchor\n${repeated.join("\n")}\n` },
			syntax: async () => ({ ok: false, message: "Unexpected token", line: 3 }),
			script: [
				callTool(
					"edit",
					{ path: "a.ts", edits: [{ oldText: "// anchor", newText: `// anchor\n${repeated.join("\n")}` }] },
					"e1",
				),
				reply("done"),
			],
		});

	test("two repair notes on a result over its Budget each keep their headline", async () => {
		// The syntax warning's excerpt alone (six lines of 1,200 characters) is over the Budget.
		const s = await twoNotes([1, 2, 3, 4, 5, 6].map(longLine), 8000);
		await s.prompt("Edit a.ts.");

		const result = resultText(s.requests[1], "e1") ?? "";
		expect(result).toContain(syntaxHeadline);
		expect(result).toContain(duplicateHeadline);
		expect(result).toContain("[Output truncated to save context");

		const saved = s.savedOutput("e1.full.txt") ?? "";
		expect(saved).toContain(syntaxHeadline);
		expect(saved).toContain(duplicateHeadline);
		expect(saved).toContain(longLine(6));
		expect(saved).toContain(`\`\`\`\n${repeated.join("\n")}\n\`\`\``);
		expect(saved.length).toBeGreaterThan(result.length);

		expect(actions(await s.end())).toEqual(["repair:syntax_warning", "repair:duplicate", "cap"]);
	});

	test("two repair notes within the Budget put both headlines before the first excerpt", async () => {
		const s = await twoNotes(
			["const a = 1;", "const b = 2;", "const c = ;", "const d = 4;", "const e = 5;", ""],
			32768,
		);
		await s.prompt("Edit a.ts.");

		const result = resultText(s.requests[1], "e1") ?? "";
		const firstExcerpt = result.indexOf("```");
		expect(firstExcerpt).toBeGreaterThan(-1);
		for (const headline of [syntaxHeadline, duplicateHeadline]) {
			expect(result).toContain(headline);
			expect(result.indexOf(headline)).toBeLessThan(firstExcerpt);
		}
		expect(result).toContain("const c = ;");
		expect(result).toContain(repeated.join("\n"));

		expect(actions(await s.end())).toEqual(["repair:syntax_warning", "repair:duplicate"]);
	});

	test("a result is left alone when capping it would not make it shorter", async () => {
		const message = `Unexpected end of input ${"after the opening brace ".repeat(6)}`.trim();
		const s = await startScenario({
			window: 8000,
			// Budget: 0.5% of 8000 tokens, about 160 characters; the truncation line alone is longer.
			settings: { caps: { toolOutputFraction: 0.005 } },
			syntax: async () => ({ ok: false, message }),
			script: [callTool("write", { path: "data.json", content: "{" }, "w1"), reply("done")],
		});
		await s.prompt("Write data.json.");

		const result = resultText(s.requests[1], "w1") ?? "";
		const warning = `Warning: data.json now has a syntax error: ${message}.`;
		expect(result).toContain(warning);
		expect(result.indexOf(warning) + warning.length).toBeGreaterThan(160);
		expect(result).not.toContain("[Output truncated to save context");
		expect(s.savedOutputs()).toEqual({});

		expect(actions(await s.end())).toEqual(["repair:syntax_warning"]);
	});
});

describe("tool_call: the loop guard, then repair", () => {
	test("repeats of an edit that repair rewrites count as the same call", async () => {
		// The model sends the same under-indented edit each time. Repair matches it to the file and
		// re-indents it, and each edit removes one level of nesting, so the rewritten arguments
		// differ from call to call while the model's own arguments do not.
		const edit = () =>
			callTool("edit", {
				path: "a.py",
				edits: [{ oldText: "if b:\n    if a:\n        pass", newText: "if a:\n    pass" }],
			});
		const s = await startScenario({
			files: { "a.py": "def f():\n    if b:\n        if b:\n            if a:\n                pass\n" },
			settings: { loopGuard: { stopAt: 3 } },
			script: [edit(), edit(), edit()],
		});
		await s.prompt("Remove the wrappers.");

		// The third call is stopped before it runs, and the Prompt ends there.
		expect(s.requests).toHaveLength(3);
		expect(s.file("a.py")).toBe("def f():\n    if a:\n        pass\n");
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
		// remove, so the Transcript reaches the Handoff threshold; more reads after it start Masking again.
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
		const savedNames = Object.keys(s.savedOutputs()).map((path) => path.split("/").at(-1));
		const savedBig = s.savedOutput("big.full.txt");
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
				// A Masking batch replaces what older Turns hold, in place: it leaves the system message
				// and the first message alone, and never drops or reorders a message.
				expect(now.slice(0, 2), `Request ${i}`).toEqual(before.slice(0, 2));
				const shape = (messages: typeof now) =>
					messages.map((m) => (m.role === "toolResult" ? `result:${m.toolCallId}` : m.role));
				expect(shape(now).slice(0, before.length), `Request ${i}`).toEqual(shape(before));
				continue;
			}
			expect(now.slice(0, before.length), `Request ${i} extends Request ${i - 1}`).toEqual(before);
		}

		// The Handoff's Request: the Handoff note, the last reply, and its unread result cut to its Budget
		// with the Anchor after it.
		const handoff = messagesOf(requests[handoffAt] as Request);
		expect(handoff.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(textOf(handoff[0])).toContain("<handoff>");
		const kept = textOf(handoff[2]);
		expect(kept).toContain("big line 1 ");
		expect(kept).not.toContain("big line 150 ");
		expect(kept).toContain("[Cut at the handoff to save context");
		expect(kept.trimEnd().endsWith("</task_anchor>")).toBe(true);
		expect(savedBig).toContain("big line 150 ");

		// Every Placeholder in the last Request points to a Saved output that exists.
		const placeholders = messagesOf(requests.at(-1) as Request)
			.map((m) => /Full text saved to (.+?); read that file/.exec(textOf(m))?.[1])
			.filter((path) => path !== undefined);
		expect(placeholders.length).toBeGreaterThan(0);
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
		const added = (r: Request | undefined, n: number) => messagesOf(r as Request).slice(n);
		const cutOff = added(afterCutOff, messagesOf(beforeCutOff as Request).length);
		expect(cutOff.map((m) => m.role)).toEqual(["assistant", "user"]);
		expect(textOf(cutOff[1])).toMatch(/^\[Output limit\]/);
		expect(checksBeforeFinalAnswer).toBe(1);

		// The final answer: the Completion gate alone continues it, with one Send-back.
		const final = added(afterFinalAnswer, messagesOf(afterCutOff as Request).length);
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

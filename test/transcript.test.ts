import { describe, expect, it } from "vitest";
import {
	currentPlan,
	currentTask,
	handoffNoteOf,
	isAnchor,
	isAnchorPart,
	isHandoffNote,
	isPlaceholder,
	type Message,
	notePlan,
	notePlanSection,
	noteTask,
	noteTaskSection,
	PLAN_TOOL_NAME,
	type PlanStep,
	parsePlan,
	parsePlanText,
	planProgress,
	renderPlan,
	textOf,
	turnCount,
} from "../src/transcript.ts";

const user = (content: unknown): Message => ({ role: "user", content });
const reply = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] });
const planCall = (id: string, steps: unknown): Message => ({
	role: "assistant",
	content: [{ type: "toolCall", id, name: "plan", arguments: { steps } }],
});
const result = (id: string, tool: string, text: string, isError = false): Message => ({
	role: "toolResult",
	toolCallId: id,
	toolName: tool,
	content: [{ type: "text", text }],
	isError,
});
const summary = (text: string): Message => ({ role: "compactionSummary", summary: text });

const ANCHOR = "<task_anchor>\nTask: old\n</task_anchor>";
const STEPS: PlanStep[] = [
	{ text: "find it", status: "done" },
	{ text: "fix it", status: "doing" },
	{ text: "test it", status: "todo" },
];
const PLAN_TEXT = "[x] find it\n[>] fix it\n[ ] test it";
/** A Handoff note as the handoff feature writes it. */
const NOTE =
	"<handoff>\nContext was compacted.\n\nTask (the user's latest request, as written):\n<task>\nFix the login bug.\n\nIt fails on Safari.\n</task>\n\n" +
	`Plan (1/3 done):\n<plan>\n${PLAN_TEXT}\n</plan>\n\nStatus and next step:\nfixing\n</handoff>`;
const BARE_NOTE = "<handoff>\nStatus and next step:\nnothing recorded\n</handoff>";

describe("text of a message", () => {
	const cases: [string, unknown, string][] = [
		["a string", "hello", "hello"],
		[
			"text parts, joined by newlines",
			[
				{ type: "text", text: "a" },
				{ type: "text", text: "b" },
			],
			"a\nb",
		],
		[
			"only the text parts",
			[
				{ type: "thinking", thinking: "hm" },
				{ type: "text", text: "a" },
				{ type: "image", data: "…" },
				{ type: "toolCall", id: "1", name: "read", arguments: {} },
			],
			"a",
		],
		["a text part without text", [{ type: "text" }, null, { type: "text", text: "a" }], "a"],
		["nothing", undefined, ""],
		["an object", { text: "no" }, ""],
	];
	it.each(cases)("%s", (_name, content, expected) => {
		expect(textOf(content)).toBe(expected);
	});
});

describe("recognising what featherweight wrote", () => {
	it.each<[string, Message, boolean]>([
		["a user message that is an Anchor", user([{ type: "text", text: ANCHOR }]), true],
		["an Anchor given as a string", user(ANCHOR), true],
		["an ordinary user message", user("fix <task_anchor> handling"), false],
		["a tool result carrying an Anchor", result("a", "read", ANCHOR), false],
	])("isAnchor: %s", (_name, message, expected) => {
		expect(isAnchor(message)).toBe(expected);
	});

	it.each<[string, unknown, boolean]>([
		["an Anchor part", { type: "text", text: ANCHOR }, true],
		["other text", { type: "text", text: "file contents" }, false],
		["an image", { type: "image" }, false],
		["nothing", undefined, false],
	])("isAnchorPart: %s", (_name, part, expected) => {
		expect(isAnchorPart(part)).toBe(expected);
	});

	it.each<[string, Message, string | undefined]>([
		["a Handoff", summary(NOTE), NOTE],
		["pi's own compaction summary", summary("The user asked for…"), undefined],
		["a user message quoting a note", user(NOTE), undefined],
		["a summary with no text", { role: "compactionSummary" }, undefined],
	])("handoffNoteOf: %s", (_name, message, expected) => {
		expect(handoffNoteOf(message)).toBe(expected);
		expect(isHandoffNote(NOTE)).toBe(true);
		expect(isHandoffNote("Summary: <handoff>")).toBe(false);
	});

	it.each<[string, string, boolean]>([
		["a Placeholder", "[Output hidden to save context (3 lines). Full text saved to /x.]", true],
		["an error Placeholder", "[Error output hidden to save context (1 line).]", true],
		["tool output", "line 1\n[Output hidden to save context", false],
		["empty text", "", false],
	])("isPlaceholder: %s", (_name, text, expected) => {
		expect(isPlaceholder(text)).toBe(expected);
	});
});

describe("Turn count", () => {
	it.each<[string, Message[], number]>([
		["an empty Transcript", [], 0],
		["a Prompt with no reply yet", [user("go")], 0],
		[
			"one Turn per assistant message, whatever its tool results",
			[user("go"), planCall("p", STEPS), result("p", "plan", "ok"), result("q", "read", "ok"), reply("done")],
			2,
		],
	])("%s", (_name, messages, expected) => {
		expect(turnCount(messages)).toBe(expected);
	});
});

describe("current Task", () => {
	const cases: [string, Message[], string | undefined, string | undefined][] = [
		["nothing in an empty Transcript", [], undefined, undefined],
		["the latest user message", [user("first"), reply("ok"), user("second")], undefined, "second"],
		["text parts, trimmed", [user([{ type: "text", text: "  second \n" }])], undefined, "second"],
		["skipping Anchors", [user("first"), user("second"), user(ANCHOR)], undefined, "second"],
		["skipping empty user messages", [user("first"), user("  ")], undefined, "first"],
		[
			"the Handoff note's Task when the user message was replaced",
			[summary(NOTE), reply("carrying on")],
			undefined,
			"Fix the login bug.\n\nIt fails on Safari.",
		],
		["a user message after a Handoff", [summary(NOTE), user("now do this")], undefined, "now do this"],
		[
			"the Handoff note over a user message before it",
			[user("stale"), summary(NOTE)],
			undefined,
			"Fix the login bug.\n\nIt fails on Safari.",
		],
		[
			"past pi's own compaction summary",
			[user("first"), summary("The user asked for…"), reply("ok")],
			undefined,
			"first",
		],
		["nothing when the Handoff note has no Task", [user("stale"), summary(BARE_NOTE)], undefined, undefined],
		[
			"the previous note's Task when it arrives apart from the messages",
			[reply("carrying on"), result("a", "read", "ok")],
			NOTE,
			"Fix the login bug.\n\nIt fails on Safari.",
		],
		["a user message over the previous note", [user("newer")], NOTE, "newer"],
		[
			"nothing from a previous summary that is not a Handoff note",
			[reply("ok")],
			"<task>\nx\n</task>",
			undefined,
		],
	];
	it.each(cases)("%s", (_name, messages, previous, expected) => {
		expect(currentTask(messages, previous)).toBe(expected);
	});
});

describe("current Plan", () => {
	const one: PlanStep[] = [{ text: "one", status: "doing" }];
	const cases: [string, Message[], string | undefined, PlanStep[] | undefined][] = [
		["nothing in an empty Transcript", [], undefined, undefined],
		["nothing before the first plan call", [user("task"), reply("ok")], undefined, undefined],
		[
			"the latest plan call",
			[user("task"), planCall("p1", one), result("p1", "plan", "Plan saved"), planCall("p2", STEPS)],
			undefined,
			STEPS,
		],
		[
			"skipping a plan call that failed",
			[
				user("task"),
				planCall("p1", one),
				result("p1", "plan", "Plan saved"),
				planCall("p2", []),
				result("p2", "plan", "steps must list at least one step", true),
			],
			undefined,
			one,
		],
		[
			"the last of several calls in one Turn",
			[
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "a", name: "plan", arguments: { steps: one } },
						{ type: "toolCall", id: "b", name: "read", arguments: { path: "x" } },
						{ type: "toolCall", id: "c", name: "plan", arguments: { steps: STEPS } },
					],
				},
			],
			undefined,
			STEPS,
		],
		[
			"the Handoff note's Plan when the plan call was replaced",
			[summary(NOTE), reply("on it")],
			undefined,
			STEPS,
		],
		[
			"a plan call after a Handoff",
			[summary(NOTE), planCall("p", one), result("p", "plan", "Plan saved")],
			undefined,
			one,
		],
		["the Handoff note over a plan call before it", [planCall("p", one), summary(NOTE)], undefined, STEPS],
		[
			"nothing when the Handoff note has no Plan",
			[planCall("p", one), summary(BARE_NOTE)],
			undefined,
			undefined,
		],
		[
			"the previous note's Plan when it arrives apart from the messages",
			[user("task"), result("a", "read", "ok")],
			NOTE,
			STEPS,
		],
		["a plan call over the previous note", [planCall("p", one)], NOTE, one],
		[
			"nothing from a previous summary that is not a Handoff note",
			[user("task")],
			`<plan>\n${PLAN_TEXT}\n</plan>`,
			undefined,
		],
	];
	it.each(cases)("%s", (_name, messages, previous, expected) => {
		expect(currentPlan(messages, previous)).toEqual(expected);
	});

	it("is read from the tool named plan", () => {
		expect(PLAN_TOOL_NAME).toBe("plan");
	});
});

describe("plan tool steps", () => {
	it.each<[string, unknown, PlanStep[] | undefined]>([
		["steps with a status", { steps: STEPS }, STEPS],
		[
			"trimmed text, with empty steps dropped",
			{ steps: [{ text: " a ", status: "done" }, { text: "" }, { text: "  ", status: "doing" }] },
			[{ text: "a", status: "done" }],
		],
		["a bare string as a todo step", { steps: ["b"] }, [{ text: "b", status: "todo" }]],
		["an unknown status as todo", { steps: [{ text: "c", status: "x" }] }, [{ text: "c", status: "todo" }]],
		["an empty list", { steps: [] }, []],
		["arguments without steps", {}, undefined],
		["no arguments", undefined, undefined],
	])("%s", (_name, args, expected) => {
		expect(parsePlan(args)).toEqual(expected);
	});
});

describe("Plan text", () => {
	it("renders one marked line per step", () => {
		expect(renderPlan(STEPS)).toBe(PLAN_TEXT);
		expect(planProgress(STEPS)).toBe("1/3 done");
	});

	it.each<[string, string, PlanStep[]]>([
		["marked lines", PLAN_TEXT, STEPS],
		["indented lines", "  [x] find it\n\t[>] fix it\n  [ ] test it", STEPS],
		["only the marked lines", `Plan (1/3 done):\n${PLAN_TEXT}\n\nnotes`, STEPS],
		["nothing in other text", "no plan here\n[y] not a mark", []],
	])("parses %s", (_name, text, expected) => {
		expect(parsePlanText(text)).toEqual(expected);
	});

	it.each<[string, PlanStep[]]>([
		["every status", STEPS],
		["a single step", [{ text: "only", status: "todo" }]],
		["text that looks like a mark", [{ text: "[x] tick the [ ] box", status: "doing" }]],
		["no steps", []],
	])("round-trips %s", (_name, steps) => {
		expect(parsePlanText(renderPlan(steps))).toEqual(steps);
	});
});

describe("Task and Plan sections of a Handoff note", () => {
	it("reads what the handoff feature wrote", () => {
		expect(noteTask(NOTE)).toBe("Fix the login bug.\n\nIt fails on Safari.");
		expect(notePlan(NOTE)).toEqual(STEPS);
		expect(noteTask(BARE_NOTE)).toBeUndefined();
		expect(notePlan(BARE_NOTE)).toBeUndefined();
	});

	it("round-trips a Task and a Plan through their sections", () => {
		const task = "Fix the login bug.\n\nIt fails on Safari.";
		expect(noteTaskSection(task)).toBe(`<task>\n${task}\n</task>`);
		expect(notePlanSection(STEPS)).toBe(`<plan>\n${PLAN_TEXT}\n</plan>`);
		const note = `<handoff>\n${noteTaskSection(task)}\n\n${notePlanSection(STEPS)}\n</handoff>`;
		expect(noteTask(note)).toBe(task);
		expect(notePlan(note)).toEqual(STEPS);
	});
});

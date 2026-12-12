import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { editsOf, findDuplicate, notFoundHint, repairIndentation } from "../src/repair/edits.ts";
import {
	closestTool,
	exampleFor,
	noChangeHint,
	schemaHint,
	similarPaths,
	unknownToolHint,
} from "../src/repair/hints.ts";
import { registerLoopGuard, registerRepair, stableKey } from "../src/repair/index.ts";
import { checkSyntax } from "../src/repair/syntax.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { formatSummary, summarizeSession } from "../src/telemetry/stats.ts";
import { fakePi } from "./fake-pi.ts";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "fw-repair-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("duplicate check", () => {
	const fn = (name: string) => `function ${name}() {\n\treturn computeSomething(${name});\n}\n`;

	it("finds new text that repeats the lines right after it", () => {
		// The model replaced `a` but copied the following function `b` into its new text.
		const edit = { oldText: fn("a"), newText: `${fn("a2")}\n${fn("b")}` };
		const file = `${fn("a2")}\n${fn("b")}\n${fn("b")}\n${fn("c")}`;
		const d = findDuplicate(file, edit);
		expect(d?.side).toBe("after");
		expect(d?.block).toEqual(["function b() {", "\treturn computeSomething(b);", "}"]);
		expect(d?.inEdit).toEqual([5, 7]);
		expect(d?.neighbour).toEqual([9, 11]);
	});

	it("finds new text that repeats the lines right before it", () => {
		const edit = { oldText: fn("b"), newText: `${fn("a")}\n${fn("b2")}` };
		const file = `${fn("a")}\n${fn("a")}\n${fn("b2")}`;
		const d = findDuplicate(file, edit);
		expect(d?.side).toBe("before");
		expect(d?.block.slice(0, 2)).toEqual(["function a() {", "\treturn computeSomething(a);"]);
	});

	it("ignores closing braces, and repetition that was already there", () => {
		expect(findDuplicate("x\n}\n}\n", { oldText: "y\n}", newText: "x\n}" })).toBeUndefined();
		const block = "const value = compute(1);\nconst other = compute(2);";
		// The old text already ended with the same lines, so nothing new was duplicated.
		expect(
			findDuplicate(`a\n${block}\n${block}\n`, { oldText: `b\n${block}`, newText: `a\n${block}` }),
		).toBeUndefined();
	});

	it("reads both edit shapes", () => {
		expect(editsOf({ edits: [{ oldText: "a", newText: "b" }] })).toEqual([{ oldText: "a", newText: "b" }]);
		expect(editsOf({ edits: '[{"oldText":"a","newText":"b"}]' })).toHaveLength(1);
		expect(editsOf({ oldText: "a", newText: "b" })).toHaveLength(1);
	});
});

describe("edit not found", () => {
	it("shows the real lines where the old text's first line is, without line numbers", () => {
		const file = "one\n  const x = 1;\n  const y = 2;\nfour\n";
		const hint = notFoundHint(file, "const x = 1;\nconst y = 3;");
		expect(hint).toContain(
			"Lines 1-5, exactly as they are in the file:\n```\none\n  const x = 1;\n  const y = 2;\nfour\n\n```",
		);
		expect(notFoundHint(file, "missing line")).toContain("is not in the file either");
		expect(
			hint.startsWith(
				"Your oldText differs from the file at line 3, from character 11 of the trimmed line:\nfile:    const y = 2;\noldText: const y = 3;",
			),
		).toBe(true);
	});

	it("names a one-character slip the model keeps repeating", () => {
		const file = 'const a = 1;\nconst MARK = { done: "[x]", doing: "[>]", todo: "[ ]" };\n';
		const hint = notFoundHint(file, 'const a = 1;\nconst MARK = { done: "[x]", doing: "[>", todo: "[ ]" };');
		expect(hint).toContain(
			'differs from the file at line 2, from character 39 of the trimmed line:\nfile:    const MARK = { done: "[x]", doing: "[>]", todo: "[ ]" };\noldText: const MARK = { done: "[x]", doing: "[>", todo: "[ ]" };',
		);
	});
});

describe("indentation repair", () => {
	const file =
		"export function clip(text: string): string {\n\tif (text.length > 10) {\n\t\treturn text.slice(0, 10);\n\t}\n\treturn text;\n}\n";

	it("matches old text written with spaces to the file's tabs, and re-indents the new text", () => {
		const r = repairIndentation(file, {
			oldText: "    if (text.length > 10) {\n        return text.slice(0, 10);\n    }\n",
			newText: "    if (text.length > 20) {\n        return text.slice(0, 20);\n    }\n",
		});
		expect(r).toEqual({
			oldText: "\tif (text.length > 10) {\n\t\treturn text.slice(0, 10);\n\t}",
			newText: "\tif (text.length > 20) {\n\t\treturn text.slice(0, 20);\n\t}",
			from: 2,
			to: 4,
		});
		const applied = file.replace(r?.oldText ?? "", r?.newText ?? "");
		expect(applied).toContain(
			"\tif (text.length > 20) {\n\t\treturn text.slice(0, 20);\n\t}\n\treturn text;",
		);
	});

	it("converts indentation the old text never used by units", () => {
		const r = repairIndentation(file, {
			oldText: "    return text;\n}",
			newText: '    if (!text) {\n        return "";\n    }\n    return text;\n}',
		});
		expect(r?.newText).toBe('\tif (!text) {\n\t\treturn "";\n\t}\n\treturn text;\n}');
	});

	it("puts a new line deeper than any old line inside the matched block's offset", () => {
		// The model wrote the block one level too shallow and wrapped it in a new `if`.
		const py = "def f():\n    if a:\n        pass\n";
		const r = repairIndentation(py, {
			oldText: "if a:\n    pass",
			newText: "if b:\n    if a:\n        pass",
		});
		expect(r?.newText).toBe("    if b:\n        if a:\n            pass");
	});

	it("takes one level from the step between two matched lines, not from the block's offset", () => {
		const py = "class C:\n    def f(self):\n        if a:\n            pass\n";
		const r = repairIndentation(py, {
			oldText: "if a:\n    pass",
			newText: "if b:\n    if a:\n        if c:\n            pass",
		});
		expect(r?.newText).toBe(
			"        if b:\n            if a:\n                if c:\n                    pass",
		);
	});

	it("keeps the model's own nesting when the old text has a single indentation", () => {
		const py = "def f():\n    x = load()\n    return compute(x)\n";
		const r = repairIndentation(py, {
			oldText: "x = load()\nreturn compute(x)",
			newText: "x = load()\nif x:\n    return compute(x)",
		});
		expect(r?.newText).toBe("    x = load()\n    if x:\n        return compute(x)");
	});

	it("keeps the nesting when the old text is one indentation too deep", () => {
		const py = "x = load()\nreturn compute(x)\n";
		const r = repairIndentation(py, {
			oldText: "    x = load()\n    return compute(x)",
			newText: "    x = load()\n    if x:\n        return compute(x)",
		});
		expect(r?.newText).toBe("x = load()\nif x:\n    return compute(x)");
	});

	it("converts a single indentation that is not a whole number of the file's levels", () => {
		// Two spaces in a file indented by four: the model's level, not an offset.
		const py = "def f():\n    x = load()\n    return compute(x)\n";
		const r = repairIndentation(py, {
			oldText: "  x = load()\n  return compute(x)",
			newText: "  x = load()\n  if x:\n    return compute(x)",
		});
		expect(r?.newText).toBe("    x = load()\n    if x:\n        return compute(x)");
	});

	it("leaves exact matches, missing text and ambiguous matches alone", () => {
		expect(repairIndentation(file, { oldText: "\treturn text;", newText: "x" })).toBeUndefined();
		expect(repairIndentation(file, { oldText: "  return nothing;", newText: "x" })).toBeUndefined();
		const twice = "a() {\n\tfoo(bar);\n}\nb() {\n\tfoo(bar);\n}\n";
		expect(repairIndentation(twice, { oldText: "  foo(bar);", newText: "x" })).toBeUndefined();
	});
});

describe("syntax checks", () => {
	it("parses JSON, JavaScript, TypeScript and Python", { timeout: 30000 }, async () => {
		const cwd = process.cwd();
		expect(await checkSyntax("a.json", '{"a": 1}', cwd)).toEqual({ ok: true });
		expect(await checkSyntax("a.json", '{\n"a": 1,\n}', cwd)).toMatchObject({ ok: false });
		expect(await checkSyntax("a.js", "export const a = 1;", cwd)).toEqual({ ok: true });
		expect(await checkSyntax("a.js", "const a = 1;\nconst b = ;", cwd)).toMatchObject({ ok: false, line: 2 });
		expect(await checkSyntax("a.ts", "const a: number = 1;", cwd)).toEqual({ ok: true });
		// Type errors are not syntax errors.
		expect(await checkSyntax("a.ts", 'const a: number = "x";', cwd)).toEqual({ ok: true });
		expect(await checkSyntax("a.ts", "function f() {\n\treturn 1;\n\n", cwd)).toMatchObject({ ok: false });
		expect(await checkSyntax("a.tsx", "const x = <div>hi</div>;", cwd)).toEqual({ ok: true });
		const py = await checkSyntax("a.py", "def f():\n    return 1\n", cwd);
		if (py) {
			expect(py).toEqual({ ok: true });
			expect(await checkSyntax("a.py", "x = 1\ndef f(:\n", cwd)).toMatchObject({ ok: false, line: 2 });
		}
		expect(await checkSyntax("a.rs", "fn main( {", cwd)).toBeUndefined();
		// A folder without typescript falls back to the copy installed with the extension.
		expect(await checkSyntax("a.ts", "function f() {\n", tmpdir())).toMatchObject({ ok: false });
	});
});

describe("tool hints", () => {
	const tools = [
		{
			name: "read",
			parameters: {
				type: "object",
				properties: { path: { type: "string" }, offset: { type: "number" } },
				required: ["path"],
			},
		},
		{
			name: "bash",
			parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
		},
		{
			name: "mcp__docs__query",
			parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
		},
	];

	it("finds the tool the model meant", () => {
		expect(closestTool("read_file", tools)?.name).toBe("read");
		expect(closestTool("run_shell", tools)?.name).toBe("bash");
		expect(closestTool("baash", tools)?.name).toBe("bash");
		expect(closestTool("deploy", tools)).toBeUndefined();
		expect(unknownToolHint("read_file", tools, ["read", "bash"])).toBe(
			"There is no tool called read_file. Did you mean read? Call it as read(path, offset?).",
		);
		expect(unknownToolHint("mcp__docs__querry", tools, ["read", "bash"])).toContain(
			"It is off: load it with tool_search first, then call mcp__docs__query(q).",
		);
		expect(unknownToolHint("deploy", tools, ["read", "bash"])).toBe(
			"There is no tool called deploy. Use one of: read, bash.",
		);
	});

	it("gives an example call from the schema", () => {
		const edit = {
			type: "object",
			properties: {
				path: { type: "string" },
				edits: {
					type: "array",
					items: {
						type: "object",
						properties: { oldText: { type: "string" }, newText: { type: "string" } },
						required: ["oldText", "newText"],
					},
				},
			},
			required: ["path", "edits"],
		};
		expect(exampleFor(edit)).toEqual({ path: "...", edits: [{ oldText: "...", newText: "..." }] });
		expect(schemaHint({ name: "edit", parameters: edit })).toBe(
			'Correct shape: edit(path, edits). Example arguments: {"path":"...","edits":[{"oldText":"...","newText":"..."}]}',
		);
	});
});

describe("repair hooks", () => {
	type Result = { content: { type: string; text: string }[]; isError?: boolean } | undefined;

	function setup(over: Record<string, unknown> = {}) {
		const pi = fakePi([
			{
				name: "read",
				parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			},
			{ name: "edit" },
		]);
		const bus = new EventBus();
		const events: FeatherweightEvents["repair"][] = [];
		bus.on("repair", (e) => events.push(e));
		registerRepair(pi.api, mergeSettings(DEFAULT_SETTINGS, { repair: over }), bus);
		const ctx = { cwd: dir, hasUI: false };
		// Runs a file tool the way pi does: tool_call, the change, then tool_result.
		const tool = async (
			toolName: string,
			input: Record<string, unknown>,
			apply: () => void,
			resultText = "Successfully replaced 1 block(s).",
			isError = false,
		) => {
			await pi.emit("tool_call", { toolName, toolCallId: "t1", input }, ctx);
			apply();
			const [h] = pi.handlers.get("tool_result") ?? [];
			return (await h?.(
				{ toolName, toolCallId: "t1", input, content: [{ type: "text", text: resultText }], isError },
				ctx,
			)) as Result;
		};
		return { pi, events, tool };
	}

	it("points a read of a missing path at files with that name", async () => {
		const { tool, events } = setup();
		mkdirSync(join(dir, "django", "db", "migrations"), { recursive: true });
		mkdirSync(join(dir, "other"), { recursive: true });
		writeFileSync(join(dir, "django", "db", "migrations", "serializer.py"), "x = 1\n");
		writeFileSync(join(dir, "other", "serializer.py"), "y = 2\n");
		const missing = join(dir, "db", "migrations", "serializer.py");
		const r = await tool(
			"read",
			{ path: missing },
			() => {},
			`ENOENT: no such file or directory, access '${missing}'`,
			true,
		);
		const hint = r?.content.at(-1)?.text ?? "";
		expect(hint).toContain(
			"doesn't exist. Files with that name: django/db/migrations/serializer.py, other/serializer.py",
		);
		expect(events.map((e) => e.kind)).toEqual(["path_hint"]);
		expect(
			await tool("read", { path: join(dir, "nope.py") }, () => {}, "ENOENT: no such file", true),
		).toBeUndefined();
	});

	it("says where the new text already is when an edit changes nothing", async () => {
		const { tool } = setup();
		const file = join(dir, "a.py");
		writeFileSync(file, "def f():\n    return compute(1)\n");
		const edit = {
			path: file,
			edits: [{ oldText: "    return compute(1)", newText: "    return compute(1)" }],
		};
		const r = await tool(
			"edit",
			edit,
			() => {},
			`No changes made to ${file}. The replacement produced identical content.`,
			true,
		);
		expect(r?.content.at(-1)?.text).toContain("already has your newText (its first line is at line 2)");
	});

	it("undoes an edit that breaks a file that parsed before", async () => {
		const { tool, events } = setup();
		// JavaScript, so the check does not depend on a typescript package next to the temp folder.
		const file = join(dir, "a.js");
		const good = "function f() {\n\treturn 1;\n}\n";
		writeFileSync(file, good);
		const r = await tool("edit", { path: "a.js", edits: [{ oldText: "}\n", newText: "\n" }] }, () =>
			writeFileSync(file, "function f() {\n\treturn 1;\n\n"),
		);
		expect(r?.isError).toBe(true);
		expect(r?.content[0]?.text).toContain(
			"Undone: this edit left a.js with a syntax error, so the file was put back the way it was before the call.",
		);
		expect(readFileSync(file, "utf8")).toBe(good);
		expect(events).toEqual([{ kind: "reverted", tool: "edit" }]);
	});

	it("only warns when the file was already broken, or when reverting is off", async () => {
		const file = join(dir, "a.json");
		const s1 = setup();
		writeFileSync(file, "{,}");
		const r = await s1.tool("write", { path: "a.json" }, () => writeFileSync(file, '{"a": 1,}'));
		expect(r?.isError).toBeUndefined();
		expect(r?.content.at(-1)?.text).toContain("Warning: a.json now has a syntax error");
		expect(readFileSync(file, "utf8")).toBe('{"a": 1,}');

		const s2 = setup({ revertBrokenEdits: false });
		writeFileSync(file, "{}");
		const r2 = await s2.tool("write", { path: "a.json" }, () => writeFileSync(file, "{"));
		expect(r2?.content.at(-1)?.text).toContain("now has a syntax error");
		expect(readFileSync(file, "utf8")).toBe("{");
	});

	it("warns about duplicated lines after an edit", async () => {
		const { tool, events } = setup();
		const file = join(dir, "a.py");
		const block = "def helper():\n    return compute_value(1)\n";
		writeFileSync(file, `def main():\n    pass\n\n${block}`);
		const edit = { oldText: "def main():\n    pass\n", newText: `def main():\n    run()\n\n${block}` };
		const r = await tool("edit", { path: "a.py", edits: [edit] }, () =>
			writeFileSync(file, `def main():\n    run()\n\n${block}\n${block}`),
		);
		expect(r?.content.at(-1)?.text).toContain("are probably duplicated now");
		expect(events.map((e) => e.kind)).toEqual(["duplicate"]);
	});

	it("fixes an edit's indentation in place before it runs", async () => {
		const { pi, events } = setup();
		const file = join(dir, "a.ts");
		writeFileSync(file, "function f() {\n\treturn 1;\n}\n");
		const input = { path: "a.ts", edits: [{ oldText: "  return 1;", newText: "  return 2;" }] };
		await pi.emit("tool_call", { toolName: "edit", toolCallId: "t9", input }, { cwd: dir });
		expect(input.edits[0]).toEqual({ oldText: "\treturn 1;", newText: "\treturn 2;" });
		writeFileSync(file, "function f() {\n\treturn 2;\n}\n");
		const [h] = pi.handlers.get("tool_result") ?? [];
		const r = (await h?.(
			{ toolName: "edit", toolCallId: "t9", input, content: [{ type: "text", text: "ok" }], isError: false },
			{ cwd: dir },
		)) as { content: { text: string }[] };
		expect(r.content.at(-1)?.text).toContain("was matched to lines 2-2 and your newText was re-indented");
		expect(events.map((e) => e.kind)).toEqual(["indent_fixed"]);
	});

	it("adds the real lines when an edit's text is not found", async () => {
		const { tool } = setup();
		writeFileSync(join(dir, "a.txt"), "alpha\n  beta gamma\ndelta\n");
		const r = await tool(
			"edit",
			{ path: "a.txt", edits: [{ oldText: "beta gamma\ndelta!", newText: "x" }] },
			() => {},
			"Could not find the exact text in a.txt. The old text must match exactly including all whitespace and newlines.",
			true,
		);
		expect(r?.content.at(-1)?.text).toContain("\n  beta gamma\n");
	});

	it("adds hints to unknown-tool and validation errors", async () => {
		const { pi, events } = setup();
		const [h] = pi.handlers.get("message_end") ?? [];
		const msg = (text: string) => ({
			message: { role: "toolResult", isError: true, toolName: "x", content: [{ type: "text", text }] },
		});
		const r1 = (await h?.(msg("Tool read_file not found"), {})) as {
			message: { content: { text: string }[] };
		};
		expect(r1.message.content.at(-1)?.text).toBe(
			"There is no tool called read_file. Did you mean read? Call it as read(path).",
		);
		const r2 = (await h?.(msg('Validation failed for tool "read":\n  - path: must be string'), {})) as {
			message: { content: { text: string }[] };
		};
		expect(r2.message.content.at(-1)?.text).toBe(
			'Correct shape: read(path). Example arguments: {"path":"..."}',
		);
		expect(await h?.(msg("some other error"), {})).toBeUndefined();
		expect(events.map((e) => e.kind)).toEqual(["tool_hint", "schema_hint"]);
	});
});

describe("path and no-change hints", () => {
	it("prefers the match sharing the most trailing path parts", () => {
		mkdirSync(join(dir, "a", "x"), { recursive: true });
		mkdirSync(join(dir, "b", "y", "x"), { recursive: true });
		writeFileSync(join(dir, "a", "x", "f.py"), "");
		writeFileSync(join(dir, "b", "y", "x", "f.py"), "");
		expect(similarPaths(dir, join(dir, "y", "x", "f.py"))).toEqual(["b/y/x/f.py", "a/x/f.py"]);
	});

	it("falls back to saying nothing changed", () => {
		expect(noChangeHint("a\n", [{ oldText: "zz", newText: "zz" }])).toContain("nothing changed");
	});
});

describe("loop guard", () => {
	function setup(stopAt = 8) {
		const pi = fakePi();
		const bus = new EventBus();
		const events: FeatherweightEvents["repair"][] = [];
		bus.on("repair", (e) => events.push(e));
		registerLoopGuard(pi.api, { ...DEFAULT_SETTINGS, loopGuard: { enabled: true, stopAt } }, bus);
		const notify = vi.fn();
		const ctx = { hasUI: true, ui: { notify } };
		let id = 0;
		const call = async (toolName: string, input: unknown) => {
			const [h] = pi.handlers.get("tool_call") ?? [];
			return (await h?.({ toolName, toolCallId: `c${++id}`, input }, ctx)) as
				| { block: boolean; reason: string; terminate?: boolean }
				| undefined;
		};
		return { pi, events, call, notify };
	}

	it("lets repeats run and stops only at the 8th identical call in a row", async () => {
		const { call, events, notify } = setup();
		for (let i = 1; i < 8; i++) expect(await call("read", { path: "a", limit: 5 })).toBeUndefined();
		expect(events).toEqual([]);
		const stop = await call("read", { limit: 5, path: "a" });
		expect(stop).toMatchObject({ block: true, terminate: true });
		expect(stop?.reason).toContain("8th identical read call in a row");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Stopped"), "warning");
		expect(events.map((e) => e.kind)).toEqual(["loop_stop"]);
	});

	it("starts over after a different call or a new prompt, and ignores plan", async () => {
		const { pi, call, events } = setup(3);
		await call("bash", { command: "npm test" });
		await call("bash", { command: "npm test" });
		await call("read", { path: "a" });
		expect(await call("bash", { command: "npm test" })).toBeUndefined();
		expect(await call("bash", { command: "npm test" })).toBeUndefined();
		await pi.emit("before_agent_start", {});
		expect(await call("bash", { command: "npm test" })).toBeUndefined();
		await call("plan", { steps: [] });
		expect(await call("bash", { command: "npm test" })).toBeUndefined();
		for (let i = 0; i < 4; i++) expect(await call("plan", { steps: [] })).toBeUndefined();
		expect(events).toEqual([]);
		expect(await call("bash", { command: "npm test" })).toMatchObject({ terminate: true });
	});

	it("keys arguments in any order", () => {
		expect(stableKey({ b: 1, a: [{ d: 2, c: 3 }] })).toBe(stableKey({ a: [{ c: 3, d: 2 }], b: 1 }));
	});
});

describe("repair stats", () => {
	it("shows a kind it does not know by its raw name, so old logs still display", () => {
		const t = "2026-01-01T00:00:00Z";
		const call = {
			t,
			ev: "call",
			session: "s",
			model: "m",
			slots: { system: 1, tools: 1, turns: 1 },
			prompt: 1,
			cached: 0,
			out: 1,
		};
		const rep = (kind: string) => ({ t, ev: "repair", session: "s", kind, tool: "bash" });
		const text = formatSummary(
			summarizeSession(
				[call, rep("repeat_warn"), rep("repeat_warn"), rep("repeat_block"), rep("duplicate")] as never,
				"s",
			),
		);
		expect(text).toContain("Repairs: 1 duplicate warnings, 2 repeat_warn, 1 repeat_block");
	});

	it("summarizes repairs and the loop guard", () => {
		const t = "2026-01-01T00:00:00Z";
		const call = {
			t,
			ev: "call",
			session: "s",
			model: "m",
			slots: { system: 1, tools: 1, turns: 1 },
			prompt: 1,
			cached: 0,
			out: 1,
		};
		const rep = (kind: string) => ({ t, ev: "repair", session: "s", kind, tool: "edit" });
		const text = formatSummary(
			summarizeSession(
				[call, rep("duplicate"), rep("duplicate"), rep("reverted"), rep("loop_stop")] as never,
				"s",
			),
		);
		expect(text).toContain("Repairs: 2 duplicate warnings, 1 broken edits undone");
		expect(text).toContain("Loop guard: 1 runs stopped");
	});
});

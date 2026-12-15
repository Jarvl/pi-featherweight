import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { editsOf, notFoundHint } from "../src/repair/edits.ts";
import {
	closestTool,
	exampleFor,
	noChangeHint,
	schemaHint,
	similarPaths,
	unknownToolHint,
} from "../src/repair/hints.ts";
import { registerLoopGuard, registerRepair, stableKey } from "../src/repair/index.ts";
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

describe("edit shapes", () => {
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
				[call, rep("repeat_warn"), rep("repeat_warn"), rep("repeat_block"), rep("edit_hint")] as never,
				"s",
			),
		);
		expect(text).toContain("Repairs: 1 edit-not-found hints, 2 repeat_warn, 1 repeat_block");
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
				[call, rep("edit_hint"), rep("edit_hint"), rep("path_hint"), rep("loop_stop")] as never,
				"s",
			),
		);
		expect(text).toContain("Repairs: 2 edit-not-found hints, 1 missing-path hints");
		expect(text).toContain("Loop guard: 1 runs stopped");
	});
});

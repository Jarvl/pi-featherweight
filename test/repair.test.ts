import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { exampleFor, schemaHint, unknownToolHint } from "../src/repair/hints.ts";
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
			exposure: "direct",
			parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
		},
	];

	it("lists the tools that are on for a name that matches no tool", () => {
		for (const name of ["read_file", "git", "sed", "rm", "baash", "deploy"])
			expect(unknownToolHint(name, tools, ["read", "bash"])).toBe(
				`There is no tool called ${name}. Use one of: read, bash.`,
			);
	});

	it("says a tool is off only for its exact name", () => {
		expect(unknownToolHint("mcp__docs__query", tools, ["read", "bash"])).toBe(
			"There is no tool called mcp__docs__query. It exists but is off: find it with tool_search and load it, then call mcp__docs__query(q).",
		);
		expect(unknownToolHint("mcp__docs__querry", tools, ["read", "bash"])).not.toContain("tool_search");
		expect(unknownToolHint("MCP__docs__query", tools, ["read", "bash"])).not.toContain("tool_search");
	});

	it("does not send the model to tool_search for a tool it cannot load", () => {
		const hidden = [...tools, { name: "internal__thing", exposure: "hidden", parameters: {} }];
		expect(unknownToolHint("internal__thing", hidden as never, ["read", "bash"])).toBe(
			"There is no tool called internal__thing. Use one of: read, bash.",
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

	it("returns a failed read or edit exactly as pi reports it", async () => {
		const { tool, events } = setup();
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "serializer.py"), "x = 1\n");
		writeFileSync(join(dir, "a.py"), "def f():\n    return compute(1)\n");
		const missing = join(dir, "serializer.py");
		const enoent = `ENOENT: no such file or directory, access '${missing}'`;
		expect(await tool("read", { path: missing }, () => {}, enoent, true)).toBeUndefined();
		const notFound = "Could not find the exact text in a.py. The old text must match exactly.";
		const missingText = { path: "a.py", edits: [{ oldText: "return compute(2)", newText: "x" }] };
		expect(await tool("edit", missingText, () => {}, notFound, true)).toBeUndefined();
		const same = { path: "a.py", edits: [{ oldText: "return compute(1)", newText: "return compute(1)" }] };
		const noChange = "No changes made to a.py. The replacement produced identical content.";
		expect(await tool("edit", same, () => {}, noChange, true)).toBeUndefined();
		expect(events).toEqual([]);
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
		expect(r1.message.content.at(-1)?.text).toMatch(/^There is no tool called read_file\. Use one of: /);
		expect(r1.message.content.at(-1)?.text).not.toMatch(/did you mean/i);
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
		expect(text).toContain("Repairs: 2 repeat_warn, 1 repeat_block, 1 edit_hint");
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
				[call, rep("tool_hint"), rep("tool_hint"), rep("schema_hint"), rep("loop_stop")] as never,
				"s",
			),
		);
		expect(text).toContain("Repairs: 2 wrong-tool hints, 1 argument hints");
		expect(text).toContain("Loop guard: 1 runs stopped");
	});
});

import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { detectChecks, parseAgentsBlock } from "../src/gate/detect.ts";
import { failureCount, failureNames, newFailures } from "../src/gate/failures.ts";
import { couldNotStart, GATE_MESSAGE_TYPE, type RunResult, registerGate, tailOf } from "../src/gate/index.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { formatSummary, summarizeSession } from "../src/telemetry/stats.ts";
import { fakePi } from "./fake-pi.ts";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "fw-gate-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const put = (name: string, text: string) => {
	mkdirSync(join(dir, name, ".."), { recursive: true });
	writeFileSync(join(dir, name), text);
};
const commands = () => detectChecks(dir, { tests: true }).checks.map((c) => c.command);

describe("check detection", () => {
	it("uses package.json scripts with the lockfile's package manager, cheapest first", () => {
		put(
			"package.json",
			JSON.stringify({ scripts: { test: "vitest", lint: "biome check .", typecheck: "tsc" } }),
		);
		put("node_modules/.bin/vitest", "");
		expect(commands()).toEqual(["npm run typecheck", "npm run lint", "npm test"]);
		put("pnpm-lock.yaml", "");
		expect(commands()).toEqual(["pnpm run typecheck", "pnpm run lint", "pnpm run test"]);
		expect(detectChecks(dir, { tests: false }).checks.map((c) => c.command)).toEqual([
			"pnpm run typecheck",
			"pnpm run lint",
		]);
	});

	it("falls back to tsc when there is a tsconfig and a local tsc, and skips npm's placeholder test", () => {
		put("package.json", JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
		expect(commands()).toEqual([]);
		put("tsconfig.json", "{}");
		expect(commands()).toEqual([]);
		put("node_modules/.bin/tsc", "");
		expect(commands()).toEqual(["npx tsc --noEmit"]);
	});

	it("skips package.json scripts whose tools are not installed, and uses the repo's other files", () => {
		// Sphinx keeps a package.json for browser tests it never installs, and runs pytest from make.
		put(
			"package.json",
			JSON.stringify({ scripts: { test: "./node_modules/.bin/karma start --single-run" } }),
		);
		put("Makefile", "test:\n\t@$(PYTHON) -m pytest -v $(TEST)\n");
		expect(commands()).toEqual(["make test"]);
		put("package.json", JSON.stringify({ scripts: { test: "jest", lint: "node lint.js" } }));
		expect(commands()).toEqual(["npm run lint"]);
		put("node_modules/.bin/jest", "");
		expect(commands()).toEqual(["npm run lint", "npm test"]);
	});

	it("finds Python, Rust, Go, .NET and Makefile checks", async () => {
		put(
			"pyproject.toml",
			'[tool.ruff]\nline-length = 100\n[tool.mypy]\nstrict = true\n[project]\ndependencies = ["pytest"]',
		);
		expect(commands()).toEqual(["python -m mypy .", "python -m ruff check", "python -m pytest -q"]);
		await rm(join(dir, "pyproject.toml"));
		put("Cargo.toml", "[package]");
		expect(commands()).toEqual(["cargo check", "cargo test"]);
		await rm(join(dir, "Cargo.toml"));
		put("go.mod", "module x");
		expect(commands()).toEqual(["go vet ./...", "go test ./..."]);
		await rm(join(dir, "go.mod"));
		put("App.csproj", "<Project/>");
		expect(commands()).toEqual(["dotnet build --no-restore", "dotnet test --no-build"]);
		await rm(join(dir, "App.csproj"));
		put("Makefile", "build:\n\tcc x.c\ntest:\n\t./t\nlint:\n\tlint x\n");
		expect(commands()).toEqual(["make lint", "make test"]);
		await rm(join(dir, "Makefile"));
		expect(detectChecks(dir, { tests: true }).source).toBe("none");
	});

	it("lets AGENTS.md override or switch off detection", () => {
		put("package.json", JSON.stringify({ scripts: { test: "vitest" } }));
		put("AGENTS.md", "# Notes\n\ncompletion-checks:\n- npm run lint\n- `npm test -- --run`\n\nOther text\n");
		expect(detectChecks(dir, { tests: true })).toEqual({
			checks: [
				{ kind: "custom", command: "npm run lint" },
				{ kind: "custom", command: "npm test -- --run" },
			],
			source: "agents",
		});
		put("AGENTS.md", "completion-checks: none\n");
		expect(detectChecks(dir, { tests: true })).toEqual({ checks: [], source: "off" });
		expect(parseAgentsBlock("no block here")).toBeUndefined();
	});
});

describe("checks that cannot start", () => {
	it("tells setup problems from failures", () => {
		const r = (code: number | null, output: string, timedOut = false) =>
			couldNotStart({ code, output, timedOut });
		expect(r(127, "bash: tsc: command not found")).toBe("bash: tsc: command not found");
		expect(r(9009, "")).toBe("exit code 9009");
		expect(r(null, "Working directory does not exist: /x")).toBe("Working directory does not exist: /x");
		expect(r(null, "", true)).toBeUndefined();
		expect(r(2, "src/a.ts(3,1): error TS2304: Cannot find name 'x'.")).toBeUndefined();
		expect(r(1, "Error: ENOENT: no such file or directory, open 'x.json'")).toBeUndefined();
	});
});

describe("failure output", () => {
	it("keeps the end, cut at a line, without colour codes", () => {
		expect(tailOf("\u001b[31merror\u001b[0m\r\n", 100)).toEqual({ text: "error", cut: false });
		const out = tailOf("line one\nline two\nline three\nfinal error", 25);
		expect(out).toEqual({ text: "line three\nfinal error", cut: true });
	});
});

describe("gate hook", () => {
	type Msg = Record<string, unknown>;
	const planCall = (steps: { text: string; status: string }[]): Msg => ({
		role: "assistant",
		content: [{ type: "toolCall", id: "p", name: "plan", arguments: { steps } }],
	});

	function setup(results: RunResult[], over: Record<string, unknown> = {}) {
		const pi = fakePi();
		const bus = new EventBus();
		const events: FeatherweightEvents["gate"][] = [];
		bus.on("gate", (e) => events.push(e));
		let tree = "clean";
		const run = vi.fn(
			async (_cmd: string, _cwd?: string, _opts?: unknown) =>
				results.shift() ?? { code: 0, output: "ok", timedOut: false },
		);
		const settings = mergeSettings(DEFAULT_SETTINGS, { masking: { outputsDir: dir }, gate: over });
		registerGate(pi.api, settings, bus, {
			run,
			fingerprint: async () => tree,
			detect: () => ({
				checks: [
					{ kind: "typecheck", command: "npm run typecheck" },
					{ kind: "test", command: "npm test" },
				],
				source: "detected",
			}),
		});
		const notify = vi.fn();
		const setStatus = vi.fn();
		const ctx = {
			cwd: dir,
			hasUI: true,
			ui: { notify, setStatus },
			model: { id: "m", contextWindow: 10000 },
			sessionManager: { getSessionId: () => "s1" },
			signal: undefined as AbortSignal | undefined,
			pending: false,
			hasPendingMessages: () => ctx.pending,
		};
		const final: Msg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] };
		const settle = async (messages: Msg[] = [], outcome = "completed", message: Msg = final) => {
			const [h] = pi.handlers.get("turn_end") ?? [];
			return (await h?.(
				{
					outcome,
					message,
					toolResults: [],
					entries: [],
					continue: false,
					context: { contextMessages: messages },
				},
				ctx,
			)) as { entries: { customType: string; content: string }[]; continue: boolean } | undefined;
		};
		const prompt = () => pi.emit("before_agent_start", {}, ctx);
		const edit = (toolName = "edit", isError = false) =>
			pi.emit("tool_execution_end", { toolName, isError }, ctx);
		// The model's edit as pi runs it: tool_call before the change, tool_execution_end after.
		const editCall = async (toolName = "edit") => {
			await pi.emit("tool_call", { toolName, toolCallId: "t", input: {} }, ctx);
			await edit(toolName);
		};
		return {
			pi,
			ctx,
			run,
			events,
			settle,
			prompt,
			edit,
			editCall,
			notify,
			setStatus,
			change: (t: string) => (tree = t),
		};
	}

	it("shows the checks it found in the status line", async () => {
		const { pi, ctx, setStatus } = setup([]);
		await pi.emit("session_start", {}, ctx);
		expect(setStatus).toHaveBeenCalledWith("fw-gate", "checks: typecheck, test");
	});

	it("does nothing when no files changed", async () => {
		const { settle, prompt, run } = setup([]);
		await prompt();
		expect(await settle()).toBeUndefined();
		expect(run).not.toHaveBeenCalled();
	});

	it("runs checks cheapest first after an edit and sends the first failure back", async () => {
		const { settle, prompt, edit, run, events } = setup([
			{ code: 2, output: "src/a.ts(3,1): error TS2304: Cannot find name 'x'.", timedOut: false },
		]);
		await prompt();
		await edit();
		const r = await settle();
		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0]?.[0]).toBe("npm run typecheck");
		expect(r?.continue).toBe(true);
		const msg = r?.entries[0];
		expect(msg?.customType).toBe(GATE_MESSAGE_TYPE);
		expect(msg?.content).toContain(
			"[Completion check 1 of 3] You said you were done, but `npm run typecheck` failed with exit code 2.",
		);
		expect(msg?.content).toContain("error TS2304");
		expect(events).toEqual([
			{ result: "fail", check: "npm run typecheck", round: 1, ms: expect.any(Number) },
		]);
	});

	it("notices changes made outside edit and write, and passes when checks pass", async () => {
		const { settle, prompt, run, change, events } = setup([]);
		await prompt();
		change("after bash");
		expect(await settle()).toBeUndefined();
		expect(run).toHaveBeenCalledTimes(2);
		expect(events.map((e) => e.result)).toEqual(["pass"]);
		// A failed edit is not a change.
		const s2 = setup([]);
		await s2.prompt();
		await s2.edit("edit", true);
		expect(await s2.settle()).toBeUndefined();
		expect(s2.run).not.toHaveBeenCalled();
	});

	it("does not re-run when nothing changed after a failure, and gives up after the last round", async () => {
		const fail = { code: 1, output: "1 failed", timedOut: false };
		const { settle, prompt, edit, run, notify, events } = setup([fail, fail, fail, fail], { maxRounds: 2 });
		await prompt();
		await edit();
		expect((await settle())?.continue).toBe(true);
		// The model answered without changing anything.
		expect(await settle()).toBeUndefined();
		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("still fails and nothing changed"),
			"warning",
		);
		await edit();
		expect((await settle())?.entries[0]?.content).toContain("[Completion check 2 of 2]");
		await edit();
		expect(await settle()).toBeUndefined();
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("still fails after 2 rounds"), "warning");
		expect(run).toHaveBeenCalledTimes(3);
		expect(events.map((e) => e.result)).toEqual(["fail", "fail", "gave_up"]);
		// A new prompt starts the rounds again.
		await prompt();
		await edit();
		expect((await settle())?.entries[0]?.content).toContain("[Completion check 1 of 2]");
	});

	it("reports a timeout, and saves long output to a file", async () => {
		const long = Array.from({ length: 2000 }, (_, i) => `test line ${i}`).join("\n");
		const { settle, prompt, edit } = setup([{ code: null, output: long, timedOut: true }]);
		await prompt();
		await edit();
		const text = (await settle())?.entries[0]?.content ?? "";
		expect(text).toContain("`npm run typecheck` timed out after 120 s.");
		expect(text).toContain("The end of its output: The full output is saved to");
		expect(text).toContain("test line 1999");
		expect(text).not.toContain("test line 0\n");
		// 5% of 10,000 tokens at 4 characters per token, plus the message around it.
		expect(text.length).toBeLessThan(2000 + 600);
	});

	it("runs only on a final answer, and not while user messages are queued", async () => {
		const { settle, prompt, edit, run, ctx } = setup([]);
		await prompt();
		await edit();
		const toolTurn = {
			role: "assistant",
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "x", name: "read" }],
		};
		expect(await settle([], "completed", toolTurn)).toBeUndefined();
		ctx.pending = true;
		expect(await settle()).toBeUndefined();
		expect(run).not.toHaveBeenCalled();
		ctx.pending = false;
		expect(await settle()).toBeUndefined();
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("passes the run's abort signal to the check and stops when it fires", async () => {
		const ac = new AbortController();
		const { settle, prompt, edit, run, ctx, events } = setup([]);
		ctx.signal = ac.signal;
		run.mockImplementationOnce(async () => {
			ac.abort();
			return { code: null, output: "aborted", timedOut: false };
		});
		await prompt();
		await edit();
		expect(await settle()).toBeUndefined();
		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0]?.[2]).toMatchObject({ signal: ac.signal });
		expect(events).toEqual([]);
	});

	it("treats a check that cannot start as a setup problem for the user", async () => {
		const { settle, prompt, edit, run, notify, events, setStatus } = setup([
			{
				code: 1,
				output:
					"\n> typecheck\n> tsc\n\n'\"node\"' is not recognized as an internal or external command,\noperable program or batch file.",
				timedOut: false,
			},
		]);
		await prompt();
		await edit();
		expect(await settle()).toBeUndefined();
		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("could not start, so the gate is off"),
			"warning",
		);
		expect(setStatus).toHaveBeenLastCalledWith("fw-gate", "checks: off, `npm run typecheck` could not start");
		expect(events.map((e) => e.result)).toEqual(["cannot_start"]);
		// Off for the rest of the session.
		await edit();
		expect(await settle()).toBeUndefined();
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("skips aborted runs", async () => {
		const { settle, prompt, edit, run, ctx } = setup([]);
		await prompt();
		await edit();
		expect(await settle([], "aborted")).toBeUndefined();
		const ac = new AbortController();
		ac.abort();
		ctx.signal = ac.signal;
		expect(await settle()).toBeUndefined();
		expect(run).not.toHaveBeenCalled();
	});

	it("reminds once about plan steps made this prompt that are not done", async () => {
		const { pi, settle, prompt, events } = setup([]);
		const plan = planCall([
			{ text: "fix it", status: "done" },
			{ text: "add a test", status: "todo" },
		]);
		// A plan from an earlier prompt does not count.
		await prompt();
		expect(await settle([plan])).toBeUndefined();
		await pi.emit("tool_execution_end", { toolName: "plan", isError: false });
		const r = await settle([plan]);
		expect(r?.entries[0]?.content).toContain("Your plan still has steps that are not done:\n- add a test");
		expect(await settle([plan])).toBeUndefined();
		expect(events.map((e) => e.result)).toEqual(["plan"]);
	});

	const sphinxBefore = {
		code: 1,
		output:
			"tests/test_a.py::test_x PASSED\nFAILED tests/test_util_i18n.py::test_format_date - AssertionError: x\nFAILED tests/test_build.py::test_html - OSError\n== 2 failed, 98 passed in 85.2s ==",
		timedOut: false,
	};

	it("runs a baseline before the first edit and lets failures that were already there pass", async () => {
		const { settle, prompt, editCall, run, events, notify } = setup([
			{ code: 0, output: "ok", timedOut: false },
			sphinxBefore,
			{ code: 0, output: "ok", timedOut: false },
			{ ...sphinxBefore, output: sphinxBefore.output.replace("85.2s", "90.1s") },
		]);
		await prompt();
		await editCall();
		expect(run).toHaveBeenCalledTimes(2);
		// A second edit in the same prompt runs no new baseline.
		await editCall();
		expect(run).toHaveBeenCalledTimes(2);
		expect(await settle()).toBeUndefined();
		expect(run).toHaveBeenCalledTimes(4);
		expect(events.map((e) => e.result)).toEqual(["baseline", "preexisting"]);
		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("only with failures that were there before"),
			"info",
		);
	});

	it("sends back only the failures the change added", async () => {
		const { settle, prompt, editCall } = setup([
			{ code: 0, output: "ok", timedOut: false },
			sphinxBefore,
			{ code: 0, output: "ok", timedOut: false },
			{
				...sphinxBefore,
				output: `FAILED tests/test_util_i18n.py::test_babel - KeyError\n${sphinxBefore.output}`,
			},
		]);
		await prompt();
		await editCall();
		const msg = (await settle())?.entries[0]?.content ?? "";
		expect(msg).toContain(
			"2 failures were already there before your change; ignore them. New since your change:\n- tests/test_util_i18n.py::test_babel",
		);
		expect(msg).not.toContain("- tests/test_build.py::test_html");
	});

	it("sends back a failure in a check that passed before the change", async () => {
		const { settle, prompt, editCall, events } = setup([
			{ code: 0, output: "ok", timedOut: false },
			{ code: 0, output: "ok", timedOut: false },
			{ code: 2, output: "src/a.ts(3,1): error TS2304: Cannot find name 'x'.", timedOut: false },
		]);
		await prompt();
		await editCall();
		const msg = (await settle())?.entries[0]?.content ?? "";
		expect(msg).toContain("`npm run typecheck` failed with exit code 2.\nIts output:");
		expect(events.map((e) => e.result)).toEqual(["baseline", "fail"]);
	});

	it("reuses the last check results as the next prompt's baseline while the files stay the same", async () => {
		const { settle, prompt, editCall, run, change } = setup([
			{ code: 0, output: "ok", timedOut: false },
			sphinxBefore,
			{ code: 0, output: "ok", timedOut: false },
			sphinxBefore,
		]);
		await prompt();
		await editCall();
		expect(await settle()).toBeUndefined();
		expect(run).toHaveBeenCalledTimes(4);
		await prompt();
		await editCall();
		expect(run).toHaveBeenCalledTimes(4);
		// Files changed since (say, by the user): the baseline runs again.
		change("user edit");
		await prompt();
		await editCall();
		expect(run).toHaveBeenCalledTimes(6);
	});

	it("can run without a baseline", async () => {
		const { settle, prompt, editCall, run } = setup([sphinxBefore], { baseline: false });
		await prompt();
		await editCall();
		expect(run).not.toHaveBeenCalled();
		expect((await settle())?.continue).toBe(true);
	});

	it("can be switched off", () => {
		const pi = fakePi();
		registerGate(pi.api, mergeSettings(DEFAULT_SETTINGS, { gate: { enabled: false } }));
		expect(pi.handlers.size).toBe(0);
	});
});

describe("failure names", () => {
	it("finds failed tests in common runners' output, without timings", () => {
		const out = [
			"FAILED tests/test_x.py::test_y - AssertionError: assert 1 == 2",
			`FAILED tests/test_long.py::test_page - assert '${"x".repeat(2000)}'`,
			"ERROR: test_z (auth_tests.test_forms.T)",
			"FAIL: test_w (auth_tests.test_forms.T)",
			"not ok 3 - adds numbers",
			" FAIL  test/a.test.ts > math > adds (12ms)",
			"--- FAIL: TestParse (0.00s)",
			"test tests::parse ... FAILED",
			"\u001b[31mnot ok 4 - colored\u001b[0m",
			// Log lines with positions don't count once a test is named.
			"links.txt:12: [broken] http://x: object at 0x7fe629362550",
			"all good here",
		].join("\n");
		expect(failureNames(out)).toEqual([
			"tests/test_x.py::test_y",
			"tests/test_long.py::test_page",
			"test_z (auth_tests.test_forms.T)",
			"test_w (auth_tests.test_forms.T)",
			"adds numbers",
			"test/a.test.ts > math > adds",
			"TestParse",
			"tests::parse",
			"colored",
		]);
	});

	it("reads node --test's spec reporter, which the PC's shell gets", () => {
		const before = [
			"✖ old failure (0.876072ms)",
			"✔ passes (0.092548ms)",
			"ℹ tests 2",
			"ℹ pass 1",
			"ℹ fail 1",
			"",
			"✖ failing tests:",
			"",
			"test at a.test.mjs:2:1",
			"✖ old failure (0.876072ms)",
			"  AssertionError [ERR_ASSERTION]: 1 == 2",
		].join("\n");
		const after = [
			"✖ old failure (0.91ms)",
			"✔ passes (0.1ms)",
			"▶ suite",
			"  ✖ new failure (3.69348ms)",
			"✖ suite (3.82162ms)",
			"ℹ fail 2",
			"",
			"✖ failing tests:",
		].join("\n");
		expect(failureNames(before)).toEqual(["old failure"]);
		expect(failureNames(after)).toEqual(["old failure", "new failure", "suite"]);
		expect(failureCount(after)).toBe(2);
		const fresh = newFailures(
			{ code: 1, timedOut: false, failures: failureNames(before) },
			{ code: 1, timedOut: false, failures: failureNames(after) },
		);
		expect(fresh).toEqual(["new failure", "suite"]);
	});

	it("reads failure counts from summary lines", () => {
		expect(failureCount("# tests 3\n# pass 1\n# fail 2\n# cancelled 0")).toBe(2);
		expect(failureCount("===== 11 failed, 1737 passed, 41 skipped in 83.55s =====")).toBe(11);
		expect(failureCount(" Tests  2 failed | 30 passed (32)")).toBe(2);
		expect(failureCount("Ran 5 tests in 0.1s\n\nFAILED (failures=2, errors=1)")).toBe(3);
		expect(failureCount("all fine")).toBeUndefined();
	});

	it("finds type errors and lint findings without positions when no test is named", () => {
		const out = [
			"src/a.ts(3,1): error TS2304: Cannot find name 'x'.",
			"src/a.ts(9,4): error TS2304: Cannot find name 'x'.",
			"pkg/mod.py:12: error: Incompatible types",
			"pkg/mod.py:3:5: F401 'os' imported but unused",
			"Found 3 errors.",
		].join("\n");
		expect(failureNames(out)).toEqual([
			"src/a.ts: error TS2304: Cannot find name 'x'.",
			"pkg/mod.py: error: Incompatible types",
			"pkg/mod.py: F401 'os' imported but unused",
		]);
	});

	it("compares a failure with the baseline", () => {
		const o = (code: number | null, failures: string[], timedOut = false, failCount?: number) => ({
			code,
			failures,
			timedOut,
			failCount,
		});
		expect(newFailures(undefined, o(1, ["a"]))).toBeUndefined();
		expect(newFailures(o(0, []), o(1, ["a"]))).toBeUndefined();
		expect(newFailures(o(1, ["a", "b"]), o(1, ["a"]))).toEqual([]);
		expect(newFailures(o(1, ["a"]), o(1, ["a", "c"]))).toEqual(["c"]);
		// No names: only a summary count that did not grow counts as the same failures.
		expect(newFailures(o(2, []), o(2, []))).toBeUndefined();
		expect(newFailures(o(2, [], false, 3), o(2, [], false, 3))).toEqual([]);
		expect(newFailures(o(2, [], false, 1), o(2, [], false, 2))).toBeUndefined();
		expect(newFailures(o(2, []), o(1, []))).toBeUndefined();
		expect(newFailures(o(1, ["a"]), o(1, []))).toBeUndefined();
		expect(newFailures(o(null, [], true), o(null, [], true))).toEqual([]);
		expect(newFailures(o(1, ["a"]), o(null, [], true))).toBeUndefined();
	});
});

describe("gate stats", () => {
	it("summarizes gate runs", () => {
		const t = "2026-01-01T00:00:00Z";
		const records = [
			{
				t,
				ev: "call" as const,
				session: "s",
				model: "m",
				slots: { system: 1, tools: 1, turns: 1 },
				prompt: 100,
				cached: 0,
				out: 1,
			},
			{
				t,
				ev: "gate" as const,
				session: "s",
				result: "fail" as const,
				check: "npm test",
				round: 1,
				ms: 4000,
			},
			{ t, ev: "gate" as const, session: "s", result: "pass" as const, round: 1, ms: 3000 },
			{ t, ev: "gate" as const, session: "s", result: "plan" as const, round: 0, ms: 0 },
			{ t, ev: "gate" as const, session: "s", result: "baseline" as const, round: 0, ms: 2000 },
			{ t, ev: "gate" as const, session: "s", result: "preexisting" as const, round: 0, ms: 1000 },
		];
		const text = formatSummary(summarizeSession(records as never, "s"));
		expect(text).toContain(
			"Completion checks: 1 passed, 1 failures sent back, 1 unfinished-plan reminders, 1 failing only with earlier failures, 1 baseline runs, 10 s running checks",
		);
	});
});

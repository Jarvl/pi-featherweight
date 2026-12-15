/**
 * An `edit` or `write` runs exactly as pi runs it (ADR 0004): featherweight does not fix its
 * arguments, undo it on disk, or add notes to its result.
 */

import { afterEach, describe, expect, test } from "vitest";
import { callTool, cleanUpScenarios, reply, resultText, startScenario } from "./scenario.ts";

afterEach(cleanUpScenarios);

describe("edit and write are left alone", () => {
	test("an edit whose old text differs only in indentation fails as pi reports it", async () => {
		const original = "function f() {\n\treturn 1;\n}\n";
		const s = await startScenario({
			files: { "a.ts": original },
			script: [
				callTool("edit", { path: "a.ts", edits: [{ oldText: "  return 1;", newText: "  return 2;" }] }, "e1"),
				reply("done"),
			],
		});
		await s.prompt("Change the return value.");

		expect(resultText(s.requests[1], "e1")).toContain("Could not find");
		expect(s.file("a.ts")).toBe(original);
		// The hint on a failed edit is a separate behaviour; nothing else is recorded.
		expect((await s.end()).flatMap((r) => (r.ev === "repair" ? [r.kind] : []))).toEqual(["edit_hint"]);
	});

	test("a write that breaks a file's syntax stays on disk, with pi's own result", async () => {
		const s = await startScenario({
			files: { "a.json": '{"a": 1}\n' },
			script: [callTool("write", { path: "a.json", content: '{"a": 1,}\n' }, "w1"), reply("done")],
		});
		await s.prompt("Write a.json.");

		expect(s.file("a.json")).toBe('{"a": 1,}\n');
		const result = resultText(s.requests[1], "w1") ?? "";
		expect(result).not.toContain("syntax error");
		expect(result).not.toContain("Undone");
		expect((await s.end()).filter((r) => r.ev === "repair")).toEqual([]);
	});

	test("an edit that breaks a file's syntax stays on disk", async () => {
		const s = await startScenario({
			files: { "a.json": '{\n"a": 1,\n"b": 2\n}\n' },
			script: [
				callTool("edit", { path: "a.json", edits: [{ oldText: '"b": 2\n}', newText: '"b": 2,\n}' }] }, "e1"),
				reply("done"),
			],
		});
		await s.prompt("Edit a.json.");

		expect(s.file("a.json")).toBe('{\n"a": 1,\n"b": 2,\n}\n');
		expect(resultText(s.requests[1], "e1")).not.toContain("syntax error");
	});

	test("an edit that duplicates the lines next to it gets no warning", async () => {
		const block = "const alpha = computeAlpha(1, 2, 3);\nconst beta = computeBeta(4, 5, 6);";
		const s = await startScenario({
			files: { "a.ts": `// anchor\n${block}\n` },
			script: [
				callTool(
					"edit",
					{ path: "a.ts", edits: [{ oldText: "// anchor", newText: `// anchor\n${block}` }] },
					"e1",
				),
				reply("done"),
			],
		});
		await s.prompt("Edit a.ts.");

		expect(resultText(s.requests[1], "e1")).not.toContain("duplicated");
		expect((await s.end()).filter((r) => r.ev === "repair")).toEqual([]);
	});
});

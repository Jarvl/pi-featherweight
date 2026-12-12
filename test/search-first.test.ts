import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildAnchor } from "../src/anchor/anchor.ts";
import { registerAnchor } from "../src/anchor/index.ts";
import { buildFileMap, outline } from "../src/caps/filemap.ts";
import { registerCaps } from "../src/caps/index.ts";
import { UnreadTracker, unreadLine } from "../src/caps/unread.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { fakePi } from "./fake-pi.ts";

const notes = (n: number) => {
	const lines = ["# Project notes"];
	for (let i = 0; i < n; i++) {
		if (i % 100 === 0) lines.push(`## Section ${i / 100}`);
		lines.push(`- note ${i}: remember to keep things tidy and documented`);
	}
	return lines.join("\n");
};

describe("file map", () => {
	it("outlines markdown headings and skips code fences", () => {
		const lines = ["# Title", "text", "```", "# not a heading", "```", "## Part"];
		expect(outline("a.md", lines)).toEqual(["1: # Title", "6: ## Part"]);
	});

	it("outlines top-level code definitions", () => {
		const lines = ["import x", "export function a() {", "  const inner = 1;", "}", "class B {}", "def c():"];
		expect(outline("a.ts", lines)).toEqual(["2: export function a() {", "5: class B {}", "6: def c():"]);
	});

	it("gives size, outline, head and a grep hint within its budget", () => {
		const text = notes(1000);
		const map = buildFileMap({ path: "NOTES.md", text, tokens: 15000, capTokens: 4915, maxChars: 4000 });
		expect(map.text.length).toBeLessThanOrEqual(4000);
		expect(map.text).toMatch(
			/^\[File too big to read whole: NOTES\.md has 1,011 lines \(about 15,000 tokens\)/,
		);
		expect(map.text).toContain("use grep on this file first");
		expect(map.text).toContain("2: ## Section 0");
		expect(map.text).toContain(`Lines 1-${map.shownTo}:\n# Project notes`);
		expect(map.totalLines).toBe(1011);
		expect(map.shownTo).toBeGreaterThan(5);
	});
});

describe("unread tracker", () => {
	it("tracks, advances and clears ranges", () => {
		const t = new UnreadTracker();
		t.markUnread("a.md", "/p", 61, 1000);
		expect(unreadLine(t.list())).toBe(
			"Unread: a.md lines 61-1,000. Grep or read these before answering from them.",
		);
		// An absolute path to the same file from another folder; resolve() keeps this right on Windows too.
		t.markRead(resolve("/p", "a.md"), "/x", 61, 400);
		expect(t.list()).toEqual([{ path: "a.md", from: 401, to: 1000 }]);
		t.markRead("a.md", "/p", 500, 900);
		expect(t.list()[0]?.from).toBe(401);
		t.markRead("a.md", "/p", 380, 1000);
		expect(t.list()).toEqual([]);
	});

	it("matches relative, absolute and differently cased paths to one file on Windows", () => {
		const t = new UnreadTracker(3, win32);
		t.markUnread("docs\\A.md", "C:\\proj", 61, 1000);
		t.markRead("c:\\PROJ\\docs\\a.md", "D:\\other", 61, 400);
		expect(t.list()).toEqual([{ path: "docs\\A.md", from: 401, to: 1000 }]);
		t.markRead("docs/a.md", "C:\\proj", 401, 1000);
		expect(t.list()).toEqual([]);
		t.markUnread("docs\\b.md", "C:\\proj", 1, 2);
		t.markSearched({ path: "docs" }, "C:\\Proj");
		expect(t.list()).toEqual([]);
	});

	it("clears on a search of the file, its folder, or a command naming it", () => {
		const t = new UnreadTracker();
		t.markUnread("docs/a.md", "/p", 10, 20);
		t.markUnread("b.log", "/p", 10, 20);
		t.markUnread("c.txt", "/p", 10, 20);
		t.markSearched({ path: "docs" }, "/p");
		t.markSearched({ text: "grep -n port b.log" }, "/p");
		expect(t.list().map((r) => r.path)).toEqual(["c.txt"]);
		expect(unreadLine([])).toBeUndefined();
	});

	it("shows at most three files, newest first", () => {
		const t = new UnreadTracker();
		for (const f of ["a", "b", "c", "d"]) t.markUnread(f, "/p", 1, 2);
		expect(t.list().map((r) => r.path)).toEqual(["d", "c", "b"]);
	});

	it("puts the unread line in the anchor", () => {
		const text = buildAnchor([{ role: "user", content: "find it" }], {
			maxChars: 2000,
			planTool: false,
			unread: "Unread: a.md lines 61-1,000.",
		});
		expect(text).toContain("Task: find it\n\nUnread: a.md lines 61-1,000.");
	});
});

describe("caps hook with file maps", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "fw-map-"));
		mkdirSync(join(dir, "proj"));
		writeFileSync(join(dir, "proj", "NOTES.md"), `${notes(1000)}\nThe release codename is BLUEHERON.\n`);
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	const setup = () => {
		const pi = fakePi();
		const unread = new UnreadTracker();
		const settings = mergeSettings(DEFAULT_SETTINGS, {
			masking: { outputsDir: join(dir, "out") },
			anchor: { minFill: 0, refreshTurns: 1 },
		});
		registerCaps(pi.api, settings, undefined, { unread, counter: () => async () => undefined });
		registerAnchor(pi.api, settings, unread);
		const ctx = { cwd: join(dir, "proj"), model: { id: "m", contextWindow: 10000 } };
		const toolResult = async (event: Record<string, unknown>) => {
			const [h] = pi.handlers.get("tool_result") ?? [];
			return (await h?.({ isError: false, toolCallId: "t", ...event }, ctx)) as
				| { content: { text: string }[] }
				| undefined;
		};
		// Each call adds one turn, so a fresh anchor lands after the newest tool result.
		let turns = 0;
		const anchor = async () => {
			turns++;
			const messages: unknown[] = [{ role: "user", content: "what is the codename?" }];
			for (let i = 0; i < turns; i++)
				messages.push(
					{ role: "assistant", content: [{ type: "toolCall", id: `a${i}`, name: "read", arguments: {} }] },
					{
						role: "toolResult",
						toolCallId: `a${i}`,
						toolName: "read",
						content: [{ type: "text", text: "ok" }],
					},
				);
			const [h] = pi.handlers.get("context") ?? [];
			const r = (await h?.({ messages }, ctx)) as { messages: { content: { text: string }[] }[] } | undefined;
			const text = r?.messages.at(-1)?.content.at(-1)?.text ?? "";
			return text.startsWith("<task_anchor>") ? text : "";
		};
		return { toolResult, anchor };
	};
	const fileText = () => `${notes(1000)}\nThe release codename is BLUEHERON.\n`;

	it("turns a whole-file read over the cap into a map and reminds in the anchor", async () => {
		const { toolResult, anchor } = setup();
		const r = await toolResult({
			toolName: "read",
			input: { path: "NOTES.md" },
			content: [{ type: "text", text: fileText() }],
		});
		const text = r?.content[0]?.text ?? "";
		expect(text).toMatch(/^\[File too big to read whole: NOTES\.md has 1,013 lines/);
		expect(text).not.toContain("BLUEHERON");
		// 15% of 10,000 tokens, half of it for the map, at 4 characters per token.
		expect(text.length).toBeLessThanOrEqual(3100);
		expect(await anchor()).toMatch(/Unread: NOTES\.md lines \d+-1,013\./);

		// A grep of the file clears the reminder.
		await toolResult({
			toolName: "grep",
			input: { pattern: "codename", path: "NOTES.md" },
			content: [{ type: "text", text: "1012: The release codename is BLUEHERON." }],
		});
		expect(await anchor()).not.toContain("Unread");
	});

	it("warns at the top of a capped read with an offset, and clears when the rest is read", async () => {
		const { toolResult, anchor } = setup();
		const lines = fileText().split("\n");
		const r = await toolResult({
			toolName: "read",
			input: { path: "NOTES.md", offset: 1 },
			content: [{ type: "text", text: lines.join("\n") }],
		});
		const text = r?.content[0]?.text ?? "";
		expect(text).toMatch(
			/^\[Partial read: showing lines 1-(\d+) of NOTES\.md \(the file has 1,013 lines\)\. Lines \d+-1,013 were not shown\./,
		);
		const end = Number(/showing lines 1-(\d+)/.exec(text)?.[1]);
		expect(await anchor()).toContain(`Unread: NOTES.md lines ${(end + 1).toLocaleString("en-US")}-1,013.`);

		const rest = lines.slice(end).join("\n");
		await toolResult({
			toolName: "read",
			input: { path: "NOTES.md", offset: end + 1 },
			content: [{ type: "text", text: rest.slice(0, 1000) }],
		});
		expect(await anchor()).toContain("Unread: NOTES.md lines");
		await toolResult({
			toolName: "read",
			input: { path: "NOTES.md", offset: end + 1 },
			content: [
				{
					type: "text",
					text: `${rest.slice(0, 500)}

[Showing lines ${end + 1}-1013 of 1013.]`,
				},
			],
		});
		expect(await anchor()).not.toContain("Unread");
	});

	it("can be switched off", async () => {
		const pi = fakePi();
		registerCaps(pi.api, mergeSettings(DEFAULT_SETTINGS, { caps: { fileMap: false } }), undefined, {
			counter: () => async () => undefined,
		});
		const [h] = pi.handlers.get("tool_result") ?? [];
		const r = (await h?.(
			{
				isError: false,
				toolCallId: "t",
				toolName: "read",
				input: { path: "NOTES.md" },
				content: [{ type: "text", text: fileText() }],
			},
			{ cwd: join(dir, "proj"), model: { id: "m", contextWindow: 10000 } },
		)) as { content: { text: string }[] };
		expect(r.content[0]?.text).toMatch(/^\[Partial read/);
	});
});

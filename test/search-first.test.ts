import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildAnchor } from "../src/anchor/anchor.ts";
import { registerCaps } from "../src/caps/index.ts";
import { UnreadTracker, unreadLine } from "../src/caps/unread.ts";
import { EventBus } from "../src/events.ts";
import { registerRequestRewrite } from "../src/request/index.ts";
import { DEFAULT_SETTINGS, loadSettings, mergeSettings } from "../src/settings.ts";
import { fakePi } from "./fake-pi.ts";

const notes = (n: number) => {
	const lines = ["# Project notes"];
	for (let i = 0; i < n; i++) {
		if (i % 100 === 0) lines.push(`## Section ${i / 100}`);
		lines.push(`- note ${i}: remember to keep things tidy and documented`);
	}
	return lines.join("\n");
};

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

describe("caps hook with capped reads", () => {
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
			outputs: { dir: join(dir, "out") },
			anchor: { minFill: 0, refreshTurns: 1 },
		});
		registerCaps(pi.api, settings, undefined, { unread, counter: () => async () => undefined });
		registerRequestRewrite(pi.api, settings, new EventBus(), { unread });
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
			const sent = (await pi.request(messages, ctx)) as { content: { text: string }[] }[];
			const text = sent.at(-1)?.content.at(-1)?.text ?? "";
			return text.startsWith("<task_anchor>") ? text : "";
		};
		return { toolResult, anchor };
	};
	const fileText = () => `${notes(1000)}\nThe release codename is BLUEHERON.\n`;

	it("keeps the head of a whole-file read over the cap, points to the next offset and reminds in the anchor", async () => {
		const { toolResult, anchor } = setup();
		const r = await toolResult({
			toolName: "read",
			input: { path: "NOTES.md" },
			content: [{ type: "text", text: fileText() }],
		});
		const text = r?.content[0]?.text ?? "";
		expect(text).toMatch(/^\[Partial read: showing lines 1-\d+ of NOTES\.md \(the file has 1,013 lines\)/);
		expect(text).toContain("# Project notes");
		expect(text).toMatch(/offset \d+/);
		expect(text).not.toContain("BLUEHERON");
		// 15% of 10,000 tokens at 4 characters per token, plus the warning and note.
		expect(text.length).toBeLessThanOrEqual(6500);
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

	it("loads an old settings file that still sets fileMap", () => {
		const file = join(dir, "settings.json");
		writeFileSync(file, JSON.stringify({ caps: { fileMap: true, toolOutputFraction: 0.2 } }));
		const { settings, error } = loadSettings(file);
		expect(error).toBeUndefined();
		expect(settings.caps.toolOutputFraction).toBe(0.2);
		expect("fileMap" in settings.caps).toBe(false);
	});
});

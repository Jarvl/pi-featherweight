import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerOutputs } from "../src/outputs/index.ts";
import {
	DEFAULT_SETTINGS,
	type DeepPartial,
	loadSettings,
	mergeSettings,
	type Settings,
} from "../src/settings.ts";
import { fakePi } from "./fake-pi.ts";

describe("Saved output store", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "fw-outputs-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	async function start(session: string, over: DeepPartial<Settings> = {}) {
		const pi = fakePi();
		const settings = mergeSettings(mergeSettings(DEFAULT_SETTINGS, { outputs: { dir } }), over);
		const store = registerOutputs(pi.api, settings);
		await pi.emit(
			"session_start",
			{ reason: "startup" },
			{ sessionManager: { getSessionId: () => session } },
		);
		return store;
	}

	it("saves a text under the session's folder and returns its path", async () => {
		const store = await start("s1");
		const path = store.save({ kind: "original", toolCallId: "c1" }, "everything");
		expect(path).toBe(join(dir, "s1", "c1.full.txt"));
		expect(readFileSync(path as string, "utf8")).toBe("everything");
	});

	it("names the path a tool result would be saved to without writing anything", async () => {
		const store = await start("s1");
		const what = { kind: "original", toolCallId: "c1" } as const;
		expect(store.pathFor(what)).toBe(join(dir, "s1", "c1.full.txt"));
		expect(existsSync(join(dir, "s1"))).toBe(false);
		expect(store.save(what, "everything")).toBe(store.pathFor(what));
	});

	it("keeps the original and the as-sent text of one tool call side by side", async () => {
		const store = await start("s1");
		const original = store.save({ kind: "original", toolCallId: "c1" }, "all of it");
		const sent = store.save({ kind: "sent", toolCallId: "c1" }, "the cut part");
		expect(sent).toBe(join(dir, "s1", "c1.txt"));
		expect(readFileSync(original as string, "utf8")).toBe("all of it");
		expect(readFileSync(sent as string, "utf8")).toBe("the cut part");
	});

	it("writes a tool result once: a second save returns the first file unchanged", async () => {
		const store = await start("s1");
		const first = store.save({ kind: "original", toolCallId: "c1" }, "first");
		const second = store.save({ kind: "original", toolCallId: "c1" }, "second");
		expect(second).toBe(first);
		expect(readFileSync(first as string, "utf8")).toBe("first");
	});

	it("gives every Completion check run its own file", async () => {
		const store = await start("s1");
		const a = store.save({ kind: "check" }, "run 1");
		const b = store.save({ kind: "check" }, "run 2");
		expect(a).toMatch(/[\\/]s1[\\/]gate-\d+\.txt$/);
		expect(b).not.toBe(a);
		expect(readFileSync(a as string, "utf8")).toBe("run 1");
		expect(readFileSync(b as string, "utf8")).toBe("run 2");
	});

	it("keeps unsafe session ids and tool call ids inside the outputs folder", async () => {
		const store = await start("../../etc");
		expect(store.save({ kind: "original", toolCallId: "a/b:c" }, "x")).toBe(
			join(dir, ".._.._etc", "a_b_c.full.txt"),
		);
		const dots = await start("..");
		expect(dots.save({ kind: "sent", toolCallId: ".." }, "x")).toBe(join(dir, "unknown", "unknown.txt"));
	});

	it("returns nothing when the file cannot be written", async () => {
		const blocked = join(dir, "a-file");
		writeFileSync(blocked, "not a folder");
		const store = await start("s1", { outputs: { dir: blocked } });
		expect(store.save({ kind: "original", toolCallId: "c1" }, "x")).toBeUndefined();
		expect(store.save({ kind: "check" }, "x")).toBeUndefined();
	});

	describe("pruning", () => {
		const aged = (name: string, days: number) => {
			mkdirSync(join(dir, name));
			const then = new Date(Date.now() - days * 86_400_000);
			utimesSync(join(dir, name), then, then);
		};

		it("deletes session folders older than the retention period at session start", async () => {
			aged("old", 40);
			aged("new", 1);
			await start("s1");
			expect(existsSync(join(dir, "old"))).toBe(false);
			expect(existsSync(join(dir, "new"))).toBe(true);
		});

		it("still prunes with Masking off", async () => {
			aged("old", 40);
			await start("s1", { masking: { enabled: false } });
			expect(existsSync(join(dir, "old"))).toBe(false);
		});

		it("keeps everything when retention is 0", async () => {
			aged("old", 400);
			await start("s1", { outputs: { retentionDays: 0 } });
			expect(existsSync(join(dir, "old"))).toBe(true);
		});

		it("does nothing when no feature that saves is on", async () => {
			aged("old", 40);
			await start("s1", {
				caps: { enabled: false },
				masking: { enabled: false },
				handoff: { enabled: false },
				gate: { enabled: false },
			});
			expect(existsSync(join(dir, "old"))).toBe(true);
		});
	});
});

describe("outputs settings", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "fw-outputs-settings-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	const load = (json: unknown) => {
		const file = join(dir, "settings.json");
		writeFileSync(file, JSON.stringify(json));
		return loadSettings(file).settings;
	};

	it("still reads the old masking keys", () => {
		const settings = load({ masking: { outputsDir: "/old/place", retentionDays: 7, keepTurns: 4 } });
		expect(settings.outputs).toEqual({ dir: "/old/place", retentionDays: 7 });
		expect(settings.masking.keepTurns).toBe(4);
	});

	it("prefers the outputs block over the old masking keys", () => {
		const settings = load({
			masking: { outputsDir: "/old/place", retentionDays: 7 },
			outputs: { dir: "/new/place" },
		});
		expect(settings.outputs).toEqual({ dir: "/new/place", retentionDays: 7 });
	});

	it("expands ~ in the folder, in either block", () => {
		expect(load({ outputs: { dir: "~/saved" } }).outputs.dir).toBe(join(homedir(), "saved"));
		expect(load({ masking: { outputsDir: "~/saved" } }).outputs.dir).toBe(join(homedir(), "saved"));
	});
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tokensForChars } from "../src/budget/index.ts";
import { EventBus } from "../src/events.ts";
import { messageChars } from "../src/fill.ts";
import { createFeatherweight } from "../src/index.ts";
import { registerRequestRewrite } from "../src/request/index.ts";
import { DEFAULT_SETTINGS, defaultSettings, mergeSettings } from "../src/settings.ts";
import { fakePi } from "./fake-pi.ts";

type Msg = {
	role: string;
	content?: unknown;
	toolCallId?: string;
	toolName?: string;
	usage?: { input: number; output: number };
};

const WINDOW = 10_000;
const ctx = { model: { id: "m", contextWindow: WINDOW }, sessionManager: { getSessionId: () => "s" } };

describe("the Request rewrite", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "fw-request-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("is the only context handler pi sees", () => {
		const pi = fakePi();
		createFeatherweight(pi.api, { settings: defaultSettings(dir) });
		expect(pi.handlers.get("context")).toHaveLength(1);
	});

	it.each([{ trigger: "fill" as const }, { trigger: "turns" as const }])(
		"predicts every Masking batch at the end of the Turn before it ($trigger trigger)",
		async ({ trigger }) => {
			const settings = mergeSettings(DEFAULT_SETTINGS, {
				masking: { trigger, keepTurns: 2, batchTurns: 3 },
				outputs: { dir },
			});
			const pi = fakePi();
			const bus = new EventBus();
			let batches = 0;
			bus.on("mask", () => batches++);
			const rewrite = registerRequestRewrite(pi.api, settings, bus);
			await pi.emit("session_start", { reason: "startup" }, ctx);

			let transcript: Msg[] = [{ role: "user", content: "Fix the bug in parser.py" }];
			let predicted = false;
			const disagreements: string[] = [];
			for (let turn = 0; turn < 40; turn++) {
				const before = batches;
				const sent = await pi.request(transcript, ctx);
				const started = batches > before;
				if (started !== predicted)
					disagreements.push(`Turn ${turn}: predicted ${predicted}, started ${started}`);

				// The model's reply to that Request: its usage counts what was sent, then the reply itself.
				const reply: Msg = {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "t".repeat(300 + ((turn * 131) % 900)) },
						{ type: "toolCall", id: `c${turn}`, name: "read", arguments: { path: `f${turn}` } },
					],
				};
				reply.usage = {
					input: tokensForChars(sent.reduce((n, m) => n + messageChars(m), 0)),
					output: tokensForChars(messageChars(reply)),
				};
				const result: Msg = {
					role: "toolResult",
					toolCallId: `c${turn}`,
					toolName: "read",
					content: [{ type: "text", text: "r".repeat(400 + ((turn * 7919) % 5000)) }],
				};
				predicted = rewrite.willStartMaskingBatch({ message: reply, toolResults: [result] }, ctx);
				transcript = [...transcript, reply, result];
			}
			expect(disagreements).toEqual([]);
			expect(batches).toBeGreaterThan(2);
		},
	);
});

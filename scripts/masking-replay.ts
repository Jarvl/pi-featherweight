#!/usr/bin/env node
// Replays captured SWE-bench sessions through the Request rewrite, to see what Masking would do
// with them under the current code and settings, without a model.
//
//   node --experimental-transform-types scripts/masking-replay.ts <streams dir of one setup> [--window 65536] [--keep-turns 3]
//
// For each task folder holding an `events.jsonl`, every Request of the session is rebuilt from
// the recorded messages and sent through the one `context` handler. Reports, per session and in
// total: the Turns at which a Masking batch started, the closest two batches, and the estimated
// tokens the server reads again after each batch (everything from the first message the batch
// changed to the end of the Request).
//
// Fill comes from the usage recorded in the original run, so the replay cannot tell how Fill
// would have evolved with different Masking. Writes nothing but Saved outputs in a temp folder.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tokensForChars } from "../src/budget/index.ts";
import { EventBus } from "../src/events.ts";
import { type MessageLike, messageChars } from "../src/fill.ts";
import { registerRequestRewrite } from "../src/request/index.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { fakePi } from "../test/fake-pi.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
	const i = args.indexOf(name);
	return i >= 0 ? Number(args.splice(i, 2)[1]) : undefined;
};
const window = flag("--window") ?? 65536;
const keepTurns = flag("--keep-turns");
const dir = args[0];
if (!dir || !existsSync(dir)) {
	console.error(
		"usage: node scripts/masking-replay.ts <streams dir of one setup> [--window N] [--keep-turns N]",
	);
	process.exit(1);
}

/** The messages of a recorded session, in order, without the system message. */
function recorded(file: string): MessageLike[] {
	const out: MessageLike[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		const event = (JSON.parse(line) as { event?: { type?: string; message?: MessageLike } }).event;
		if (event?.type === "message_end" && event.message && event.message.role !== "system")
			out.push(event.message);
	}
	return out;
}

interface Replay {
	requests: number;
	/** Turns in the Request of each Masking batch. */
	batchTurns: number[];
	reread: number;
}

async function replay(messages: MessageLike[], outputs: string): Promise<Replay> {
	const settings = mergeSettings(DEFAULT_SETTINGS, {
		outputs: { dir: outputs },
		masking: keepTurns === undefined ? {} : { keepTurns },
	});
	const pi = fakePi();
	const bus = new EventBus();
	let batches = 0;
	bus.on("mask", () => batches++);
	registerRequestRewrite(pi.api, settings, bus);
	const ctx = {
		model: { id: "replay", contextWindow: window },
		sessionManager: { getSessionId: () => "replay" },
	};
	await pi.emit("session_start", { reason: "startup" }, ctx);

	const result: Replay = { requests: 0, batchTurns: [], reread: 0 };
	let before: string[] = [];
	let turns = 0;
	for (let i = 0; i < messages.length; i++) {
		if (messages[i]?.role !== "assistant") continue;
		// The Request this reply answered: everything recorded before it.
		const had = batches;
		const sent = await pi.request(messages.slice(0, i), ctx);
		result.requests++;
		const now = sent.map((m) => JSON.stringify(m));
		if (batches > had) {
			result.batchTurns.push(turns);
			const first = now.findIndex((m, at) => m !== before[at]);
			const chars = sent.slice(Math.max(0, first)).reduce((n, m) => n + messageChars(m), 0);
			result.reread += tokensForChars(chars);
		}
		before = now;
		turns++;
	}
	return result;
}

const outputs = mkdtempSync(join(tmpdir(), "fw-replay-"));
const total = { sessions: 0, batches: 0, reread: 0, close: 0 };
console.log("| session | requests | batches at Turn | closest | tokens re-read |");
console.log("|---|---|---|---|---|");
for (const task of readdirSync(dir).sort()) {
	const file = join(dir, task, "events.jsonl");
	if (!existsSync(file)) continue;
	const r = await replay(recorded(file), outputs);
	if (r.batchTurns.length === 0) continue;
	const gaps = r.batchTurns.slice(1).map((t, i) => t - (r.batchTurns[i] as number));
	const closest = gaps.length ? Math.min(...gaps) : undefined;
	total.sessions++;
	total.batches += r.batchTurns.length;
	total.reread += r.reread;
	if (closest !== undefined && closest < DEFAULT_SETTINGS.masking.batchTurns) total.close++;
	console.log(`| ${task} | ${r.requests} | ${r.batchTurns.join(", ")} | ${closest ?? ""} | ${r.reread} |`);
}
console.log(
	`\n${total.sessions} sessions with a Masking batch: ${total.batches} batches, ${total.reread} tokens re-read after batches, ` +
		`${total.close} sessions with batches closer than ${DEFAULT_SETTINGS.masking.batchTurns} Turns.`,
);
rmSync(outputs, { recursive: true, force: true });

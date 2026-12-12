import { describe, expect, it } from "vitest";
import { EventBus, type FeatherweightEvents } from "../src/events.ts";
import { isCutOffWithoutAction, LENGTH_MESSAGE_TYPE, registerLengthRecovery } from "../src/repair/length.ts";
import { DEFAULT_SETTINGS } from "../src/settings.ts";
import { fakePi } from "./fake-pi.ts";

const cutOff = { role: "assistant", stopReason: "length", content: [{ type: "thinking", thinking: "..." }] };

function setup(lengthRecovery = 2) {
	const pi = fakePi();
	const bus = new EventBus();
	const events: FeatherweightEvents["repair"][] = [];
	bus.on("repair", (e) => events.push(e));
	registerLengthRecovery(
		pi.api,
		{ ...DEFAULT_SETTINGS, repair: { ...DEFAULT_SETTINGS.repair, lengthRecovery } },
		bus,
	);
	const ctx = { pending: false, hasPendingMessages: () => ctx.pending, signal: undefined };
	const end = async (message: unknown = cutOff, outcome = "completed") => {
		const [h] = pi.handlers.get("turn_end") ?? [];
		return (await h?.({ outcome, message, toolResults: [], entries: [], continue: false }, ctx)) as
			| { entries: { customType: string; content: string }[]; continue: boolean }
			| undefined;
	};
	return { pi, ctx, end, events };
}

describe("length-stop recovery", () => {
	it("recognizes a cut-off reply without a tool call", () => {
		expect(isCutOffWithoutAction(cutOff)).toBe(true);
		expect(isCutOffWithoutAction({ ...cutOff, content: [{ type: "toolCall" }] })).toBe(false);
		expect(isCutOffWithoutAction({ ...cutOff, stopReason: "stop" })).toBe(false);
	});

	it("continues the run up to the limit per prompt, then lets it end", async () => {
		const { pi, end, events } = setup(2);
		const first = await end();
		expect(first?.continue).toBe(true);
		expect(first?.entries[0]?.customType).toBe(LENGTH_MESSAGE_TYPE);
		expect(first?.entries[0]?.content).toContain("make your next tool call now");
		expect((await end())?.continue).toBe(true);
		expect(await end()).toBeUndefined();
		expect(events.map((e) => e.kind)).toEqual(["length_recovery", "length_recovery"]);
		await pi.emit("before_agent_start", {});
		expect((await end())?.continue).toBe(true);
	});

	it("leaves normal endings, aborts, queued user messages and the off setting alone", async () => {
		const { end, ctx } = setup();
		expect(await end({ role: "assistant", stopReason: "stop", content: [] })).toBeUndefined();
		expect(await end(cutOff, "aborted")).toBeUndefined();
		ctx.pending = true;
		expect(await end()).toBeUndefined();
		expect(await setup(0).end()).toBeUndefined();
	});
});

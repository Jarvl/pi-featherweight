import { describe, expect, it, vi } from "vitest";
import { registerHandoff } from "../src/handoff/index.ts";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import { fakePi } from "./fake-pi.ts";

const PI_DEFAULT_RESERVE = 16384;

async function start(opts: { window: number; reserve: number; enabled?: boolean; hasUI?: boolean }) {
	const pi = fakePi();
	const settings = mergeSettings(DEFAULT_SETTINGS, {
		handoff: { enabled: opts.enabled ?? true },
		models: { m: { contextWindow: opts.window } },
	});
	registerHandoff(pi.api, settings, undefined, { reserveTokens: () => opts.reserve });
	const notify = vi.fn();
	await pi.emit(
		"session_start",
		{ reason: "startup" },
		{ model: { id: "m" }, hasUI: opts.hasUI ?? true, ui: { notify } },
	);
	return notify;
}

describe("late Handoff warning", () => {
	it("warns once at session start, naming the setting and the value to use", async () => {
		const notify = await start({ window: 131072, reserve: PI_DEFAULT_RESERVE });
		expect(notify).toHaveBeenCalledTimes(1);
		const [text, level] = notify.mock.calls[0] as [string, string];
		expect(level).toBe("warning");
		expect(text).toContain("compaction.reserveTokens");
		expect(text).toContain("32768");
	});

	it("is silent at 32K and 64K with pi's defaults", async () => {
		expect(await start({ window: 32768, reserve: PI_DEFAULT_RESERVE })).not.toHaveBeenCalled();
		expect(await start({ window: 65536, reserve: PI_DEFAULT_RESERVE })).not.toHaveBeenCalled();
	});

	it("is silent when the reserve already matches a larger Window", async () => {
		expect(await start({ window: 131072, reserve: 32768 })).not.toHaveBeenCalled();
	});

	it("is silent when the Handoff is switched off", async () => {
		expect(
			await start({ window: 131072, reserve: PI_DEFAULT_RESERVE, enabled: false }),
		).not.toHaveBeenCalled();
	});
});

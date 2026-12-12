import { describe, expect, it } from "vitest";
import { piArgs, runPi, scriptedPi } from "../bench/pi-runner.ts";

const model = { name: "small", model: "llama.cpp/small" };
const run = (host: ReturnType<typeof scriptedPi>, timeoutMs = 60_000) =>
	runPi(host, { model, setup: "stock", prompt: "Fix the bug", timeoutMs });

describe("the pi runner", () => {
	it("collects JSON lines that arrive split across chunks", async () => {
		const host = scriptedPi((pi) => {
			pi.stdout('{"type":"agent_st');
			pi.stdout('art"}\n{"type":"turn_start"}\r\n{"type":');
			pi.stdout('"agent_end"}');
			pi.exit(0);
		});
		const ran = await run(host);
		expect(ran.events.map((e) => e.event)).toEqual([
			{ type: "agent_start" },
			{ type: "turn_start" },
			{ type: "agent_end" },
		]);
		expect(ran.events.every((e) => typeof e.t === "number")).toBe(true);
		expect(ran).toMatchObject({ timedOut: false, code: 0, stderr: "" });
	});

	it("ignores lines that are not JSON objects", async () => {
		const host = scriptedPi((pi) => {
			pi.stdout('warming up\n{"type":"agent_start"}\n\n42\nnull\n{"type":"agent_end"}\nbye');
			pi.exit(0);
		});
		const ran = await run(host);
		expect(ran.events.map((e) => e.event)).toEqual([{ type: "agent_start" }, { type: "agent_end" }]);
	});

	it("keeps only the tail of stderr", async () => {
		const host = scriptedPi((pi) => {
			pi.stderr("x".repeat(5000));
			pi.stderr("the end");
			pi.exit(3);
		});
		const ran = await run(host);
		expect(ran.code).toBe(3);
		expect(ran.stderr).toHaveLength(4000);
		expect(ran.stderr.endsWith("xthe end")).toBe(true);
	});

	it("kills pi at the timeout and keeps the events so far", async () => {
		const host = scriptedPi((pi) => {
			pi.stdout('{"type":"agent_start"}\n');
			// never exits on its own
		});
		const ran = await run(host, 20);
		expect(host.kills).toBe(1);
		expect(ran).toMatchObject({ timedOut: true, code: null });
		expect(ran.events.map((e) => e.event)).toEqual([{ type: "agent_start" }]);
	});

	it("does not kill a pi that ended before the timeout", async () => {
		const host = scriptedPi((pi) => pi.exit(0));
		const ran = await run(host, 20);
		await new Promise((r) => setTimeout(r, 60));
		expect(host.kills).toBe(0);
		expect(ran.timedOut).toBe(false);
	});

	it("reports a pi that could not start, without waiting for the timeout", async () => {
		const host = scriptedPi((pi) => pi.fail(new Error("Could not start pi: spawn pi ENOENT")));
		const ran = await run(host);
		expect(ran).toMatchObject({ events: [], timedOut: false, code: null });
		expect(ran.stderr).toContain("Could not start pi: spawn pi ENOENT");
	});

	it("gives both Benchmark arms the same arguments, apart from the featherweight entry", () => {
		const thinking = { ...model, thinking: "low" };
		const stock = piArgs(thinking, "stock", "Fix the bug", "/fw/index.ts");
		const featherweight = piArgs(thinking, "featherweight", "Fix the bug", "/fw/index.ts");
		const at = featherweight.indexOf("/fw/index.ts");
		expect(featherweight.slice(at - 1, at + 1)).toEqual(["-e", "/fw/index.ts"]);
		expect([...featherweight.slice(0, at - 1), ...featherweight.slice(at + 1)]).toEqual(stock);
		expect(stock).not.toContain("/fw/index.ts");
		// The Task text is the last argument, after `--`, so it is never read as a flag.
		expect(stock.slice(-2)).toEqual(["--", "Fix the bug"]);
	});

	it("starts pi with the arm's arguments and the host's featherweight entry", async () => {
		let started: string[] = [];
		const host = scriptedPi((pi, args) => {
			started = args;
			pi.exit(0);
		}, "/host/fw.ts");
		await runPi(host, { model, setup: "featherweight", prompt: "Fix the bug", timeoutMs: 1000 });
		expect(started).toEqual(piArgs(model, "featherweight", "Fix the bug", "/host/fw.ts"));
	});
});

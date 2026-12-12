#!/usr/bin/env node
// Digest of a SWE-bench run, to root-cause featherweight's failures without reading raw logs.
//
//   node scripts/swe-digest.ts [results dir, default bench/results/swe] [--max-lines 160] > digest.md
//
// 1. Pass counts per model and setup. 2. Each task, stock vs featherweight per model.
// 3. For each featherweight run that failed where stock passed, ended with no patch, or hit
//    the time limit: a timeline of its tool calls with featherweight's own events (masking,
//    caps, handoff, repair, gate) between them, and how the paired stock run went.
// Reads results.jsonl, the grader's per-task reports, and streams/. Writes nothing.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TimedEvent } from "../bench/lib.ts";
import type { SweResult } from "../bench/swe-lib.ts";
import { TelemetryLog, type TelemetryRecord } from "../src/telemetry/log.ts";

/** A results line with the verdict this script works out for it. */
type Result = SweResult & { verdict?: "pass" | "fail" | "empty" | "ungraded" | "grader error" };

/** The parts of pi's events the timeline reads. */
interface PiEvent {
	type?: string;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	args?: Record<string, unknown>;
	result?: { content?: { text?: string }[] };
	message?: {
		role?: string;
		stopReason?: string;
		content?: { type?: string; text?: string }[];
		usage?: { input: number; cacheRead?: number; output: number };
	};
}
type Timed = Omit<TimedEvent, "event"> & { event: PiEvent };

const args = process.argv.slice(2);
const flagAt = args.indexOf("--max-lines");
const maxLines = flagAt >= 0 ? Number(args.splice(flagAt, 2)[1]) : 160;
const dir = args[0] ?? "bench/results/swe";
const RUN_ID = "fw-bench";

const jsonl = <T>(path: string): T[] =>
	existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.filter((l) => l.trim())
				.flatMap((l) => {
					try {
						return [JSON.parse(l)];
					} catch {
						return [];
					}
				})
		: [];
const runName = (r: Result) => `${r.model}__${r.setup}__run${r.run}`;
const short = (s: unknown, n = 90) => {
	const t = String(s ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// Last line per (model, setup, run, task) wins, as in the runner.
const byKey = new Map<string, Result>();
for (const r of jsonl<Result>(join(dir, "results.jsonl"))) byKey.set(`${runName(r)}/${r.task}`, r);
const results = [...byKey.values()];
for (const r of results) {
	if (r.patchFiles === 0) {
		r.verdict = "empty";
		continue;
	}
	const report = join(dir, "grader", "logs", "run_evaluation", RUN_ID, runName(r), r.task, "report.json");
	if (!existsSync(report)) {
		r.verdict = "ungraded";
		continue;
	}
	try {
		r.verdict = JSON.parse(readFileSync(report, "utf8"))[r.task]?.resolved ? "pass" : "fail";
	} catch {
		r.verdict = "grader error";
	}
}

const out: string[] = [];
const p = (s = "") => out.push(s);
const models = [...new Set(results.map((r) => r.model))].sort();
const tasks = [...new Set(results.map((r) => r.task))].sort();

p(`# SWE digest: ${dir}`);
p();
p("## Totals");
p();
p(
	"| model | setup | runs | pass | fail | empty | ungraded | timeouts | median calls | median peak prompt | median s |",
);
p("|---|---|---|---|---|---|---|---|---|---|---|");
const median = (xs: unknown[]) => {
	const s = xs.filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
	return s.length ? s[Math.floor(s.length / 2)] : "";
};
for (const m of models)
	for (const s of ["stock", "featherweight"]) {
		const rs = results.filter((r) => r.model === m && r.setup === s);
		if (!rs.length) continue;
		const n = (v: Result["verdict"]) => rs.filter((r) => r.verdict === v).length;
		p(
			`| ${m} | ${s} | ${rs.length} | ${n("pass")} | ${n("fail")} | ${n("empty")} | ${n("ungraded") + n("grader error")} | ${rs.filter((r) => r.reason === "timeout").length} | ${median(rs.map((r) => r.calls))} | ${median(rs.map((r) => r.promptPeak))} | ${median(rs.map((r) => r.wallSec))} |`,
		);
	}

p();
p("## Per task (stock / featherweight)");
p();
p(`| task | ${models.join(" | ")} |`);
p(`|---|${models.map(() => "---").join("|")}|`);
const cell = (r: Result | undefined) =>
	r
		? `${r.verdict}${r.reason === "timeout" ? " (timeout)" : ""} ${r.calls ?? "?"}c ${Math.round(r.wallSec ?? 0)}s`
		: "-";
for (const t of tasks)
	p(
		`| ${t} | ${models
			.map((m) => {
				const s = results.find((r) => r.task === t && r.model === m && r.setup === "stock");
				const f = results.find((r) => r.task === t && r.model === m && r.setup === "featherweight");
				return `${cell(s)} / ${cell(f)}`;
			})
			.join(" | ")} |`,
	);

// Featherweight runs worth a closer look.
const look = results.filter((r) => {
	if (r.setup !== "featherweight") return false;
	const stock = results.find((s) => s.setup === "stock" && s.model === r.model && s.task === r.task);
	return (
		r.verdict === "empty" || r.reason === "timeout" || (r.verdict !== "pass" && stock?.verdict === "pass")
	);
});

/** The Telemetry records of a featherweight Benchmark run, read with telemetry's own reader. */
const telemetryOf = (streamDir: string): Promise<TelemetryRecord[]> =>
	new TelemetryLog(join(streamDir, "featherweight", "telemetry")).readAll();

function describeFw(e: TelemetryRecord) {
	const { t, session, ev, ...rest } = e;
	return `${ev} ${short(JSON.stringify(rest), 160)}`;
}

async function timeline(r: Result): Promise<string[]> {
	const streamDir = join(dir, "streams", runName(r), r.task);
	const events = jsonl<Timed>(join(streamDir, "events.jsonl"));
	const t0 = events[0]?.t;
	if (t0 === undefined) return ["(no events kept for this run)"];
	const rows: { ms: number; line: string }[] = [];
	const starts = new Map<string | undefined, Timed>();
	let lastText = "";
	for (const { t, event: e } of events) {
		if (e.type === "tool_execution_start") starts.set(e.toolCallId, { t, event: e });
		if (e.type === "tool_execution_end") {
			const s = starts.get(e.toolCallId);
			const a = s?.event.args ?? {};
			const arg = a.command ?? a.path ?? a.pattern ?? a.query ?? JSON.stringify(a);
			const text = (e.result?.content ?? []).map((c) => c.text ?? "").join("\n");
			rows.push({
				ms: s?.t ?? t,
				line: `${e.toolName}${e.isError ? " ERR" : ""} ${short(arg)} -> ${text.length} chars${e.isError ? `: ${short(text, 100)}` : ""}`,
			});
		}
		if (e.type === "message_end" && e.message?.role === "assistant") {
			const txt = (e.message.content ?? [])
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join(" ");
			if (txt.trim()) lastText = txt;
			const u = e.message.usage;
			if (u)
				rows.push({
					ms: t,
					line: `  · reply ${e.message.stopReason}, prompt ${u.input + (u.cacheRead ?? 0)} (cached ${u.cacheRead ?? 0}), out ${u.output}`,
				});
		}
		if (e.type === "compaction_end")
			rows.push({ ms: t, line: `COMPACTION ${short(JSON.stringify(e), 120)}` });
	}
	for (const e of await telemetryOf(streamDir))
		if (!["call", "tool", "toolset"].includes(e.ev))
			rows.push({ ms: Date.parse(e.t), line: `FW ${describeFw(e)}` });
	rows.sort((a, b) => a.ms - b.ms);
	const lines = rows.map((x) => `+${Math.round((x.ms - t0) / 1000)}s ${x.line}`);
	const cut =
		lines.length > maxLines
			? [
					...lines.slice(0, maxLines / 2),
					`… ${lines.length - maxLines} lines left out …`,
					...lines.slice(-maxLines / 2),
				]
			: lines;
	return [...cut, "", `Last reply text: ${short(lastText, 400)}`];
}

function toolMix(r: Result) {
	const events = jsonl<Timed>(join(dir, "streams", runName(r), r.task, "events.jsonl"));
	const mix = new Map<string, number>();
	let errors = 0;
	for (const { event: e } of events)
		if (e.type === "tool_execution_end") {
			const name = String(e.toolName);
			mix.set(name, (mix.get(name) ?? 0) + 1);
			if (e.isError) errors++;
		}
	return `${[...mix].map(([k, v]) => `${k} ${v}`).join(", ")}; ${errors} errors`;
}

p();
p(`## Featherweight runs to look at (${look.length})`);
for (const r of look) {
	const stock = results.find((s) => s.setup === "stock" && s.model === r.model && s.task === r.task);
	p();
	p(`### ${r.model} / ${r.task}: ${r.verdict}${r.reason === "timeout" ? " (timeout)" : ""}`);
	p();
	p(
		`featherweight: ${r.calls} calls, ${r.wallSec} s, peak prompt ${r.promptPeak}, stop ${r.stopReason ?? "?"}${r.error ? `, error ${short(r.error, 120)}` : ""}, patch ${r.patchFiles} files +${r.patchAdded}/-${r.patchRemoved}; tools: ${toolMix(r)}`,
	);
	if (stock)
		p(
			`stock: ${stock.verdict}, ${stock.calls} calls, ${stock.wallSec} s, peak prompt ${stock.promptPeak}, patch ${stock.patchFiles} files +${stock.patchAdded}/-${stock.patchRemoved}; tools: ${toolMix(stock)}`,
		);
	p();
	p("```");
	for (const l of await timeline(r)) p(l);
	p("```");
}
console.log(out.join("\n"));

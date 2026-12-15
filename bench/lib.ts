/**
 * Pure parts of the benchmark runner: reading pi's JSON event stream into metrics, finding
 * changed files, run order, and the summary table. `run.ts` does the process and file work.
 */

import { loadSettings, type Settings } from "../src/settings.ts";
import { malformedKind } from "../src/telemetry/malformed.ts";

/** One line of `pi --mode json` output, with the time the runner received it. */
export interface TimedEvent {
	t: number;
	event: Record<string, unknown>;
}

export interface CallMetrics {
	/** All prompt tokens: uncached input plus cache reads and writes. */
	prompt: number;
	/** Prompt tokens the server had to process (not served from its cache). */
	uncached: number;
	cached: number;
	output: number;
	/** Seconds from the request starting to the first streamed token. */
	prefillSec?: number;
	/** Seconds from the first streamed token to the end of the message. */
	decodeSec?: number;
}

export interface StreamMetrics {
	calls: CallMetrics[];
	toolCalls: number;
	toolErrors: number;
	/** Tool calls to a tool that does not exist, and calls whose arguments the tool rejected. Also counted in `toolErrors`. */
	unknownTools: number;
	badArguments: number;
	compactions: number;
	/** The last non-empty text the assistant wrote. */
	answer: string;
	/** True when pi reported the run settled (not killed or crashed). */
	settled: boolean;
}

interface Usage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * Reads metrics from pi's JSON events. Speed is measured the same way for every model and
 * server, from when events arrive: a request starts at the event before the assistant's
 * `message_start`, its first token is the first `message_update`, and it ends at `message_end`.
 */
export function parseStream(events: readonly TimedEvent[]): StreamMetrics {
	const out: StreamMetrics = {
		calls: [],
		toolCalls: 0,
		toolErrors: 0,
		unknownTools: 0,
		badArguments: 0,
		compactions: 0,
		answer: "",
		settled: false,
	};
	let prevT: number | undefined;
	let open: { start: number; first?: number } | undefined;
	for (const { t, event } of events) {
		const type = event.type;
		const message = (event.message ?? {}) as Record<string, unknown>;
		if (type === "message_start" && message.role === "assistant") {
			open = { start: prevT ?? t };
		} else if (type === "message_update" && open && open.first === undefined) {
			open.first = t;
		} else if (type === "message_end" && message.role === "assistant") {
			const u = (message.usage ?? {}) as Usage;
			const uncached = num(u.input) + num(u.cacheWrite);
			const cached = num(u.cacheRead);
			const call: CallMetrics = { prompt: uncached + cached, uncached, cached, output: num(u.output) };
			if (open?.first !== undefined) {
				call.prefillSec = (open.first - open.start) / 1000;
				call.decodeSec = (t - open.first) / 1000;
			}
			out.calls.push(call);
			const parts = Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : [];
			const text = parts
				.filter((p) => p.type === "text")
				.map((p) => String(p.text ?? ""))
				.join("");
			if (text.trim()) out.answer = text;
			open = undefined;
		} else if (type === "tool_execution_end") {
			out.toolCalls++;
			if (event.isError === true) {
				out.toolErrors++;
				const kind = malformedKind(event.result);
				if (kind === "unknown_tool") out.unknownTools++;
				else if (kind === "bad_arguments") out.badArguments++;
			}
		} else if (type === "compaction_end" && event.result && event.aborted !== true) {
			out.compactions++;
		} else if (type === "agent_settled") {
			out.settled = true;
		}
		prevT = t;
	}
	return out;
}

export interface RunTotals {
	calls: number;
	promptTotal: number;
	promptPeak: number;
	outputTotal: number;
	/** Share of prompt tokens served from the server's cache, 0-1. */
	cacheHit: number;
	/** Prompt processing speed, uncached prompt tokens per second. */
	ppTps?: number;
	/** Generation speed, output tokens per second. */
	tgTps?: number;
}

/** Calls shorter than this are left out of speed figures: their timing is mostly noise. */
const MIN_SECONDS = 0.05;

export function totals(calls: readonly CallMetrics[]): RunTotals {
	const sum = (f: (c: CallMetrics) => number, cs = calls) => cs.reduce((n, c) => n + f(c), 0);
	const promptTotal = sum((c) => c.prompt);
	const pp = calls.filter((c) => (c.prefillSec ?? 0) >= MIN_SECONDS && c.uncached > 0);
	const tg = calls.filter((c) => (c.decodeSec ?? 0) >= MIN_SECONDS && c.output > 0);
	const rate = (tokens: number, sec: number) => (sec > 0 ? Math.round((tokens / sec) * 10) / 10 : undefined);
	return {
		calls: calls.length,
		promptTotal,
		promptPeak: calls.reduce((m, c) => Math.max(m, c.prompt), 0),
		outputTotal: sum((c) => c.output),
		cacheHit: promptTotal > 0 ? sum((c) => c.cached) / promptTotal : 0,
		ppTps: pp.length
			? rate(
					sum((c) => c.uncached, pp),
					sum((c) => c.prefillSec ?? 0, pp),
				)
			: undefined,
		tgTps: tg.length
			? rate(
					sum((c) => c.output, tg),
					sum((c) => c.decodeSec ?? 0, tg),
				)
			: undefined,
	};
}

/** Glob to RegExp for paths with forward slashes: `**` spans folders, `*` stays within one. */
export function globToRegExp(glob: string): RegExp {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i] as string;
		if (ch === "*" && glob[i + 1] === "*") {
			re += ".*";
			i++;
			if (glob[i + 1] === "/") i++;
		} else if (ch === "*") re += "[^/]*";
		else if (ch === "?") re += "[^/]";
		else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${re}$`);
}

/** Paths that differ between two snapshots (path → content hash): added, removed or changed. */
export function changedFiles(
	before: ReadonlyMap<string, string>,
	after: ReadonlyMap<string, string>,
): string[] {
	const out = new Set<string>();
	for (const [path, hash] of after) if (before.get(path) !== hash) out.add(path);
	for (const path of before.keys()) if (!after.has(path)) out.add(path);
	return [...out].sort();
}

export function outOfScope(changed: readonly string[], allowed: readonly string[]): string[] {
	const res = allowed.map(globToRegExp);
	return changed.filter((p) => !res.some((r) => r.test(p)));
}

export interface PlannedRun {
	model: string;
	setup: string;
	task: string;
	run: number;
}

export const runKey = (r: PlannedRun) => `${r.model}|${r.setup}|${r.task}|${r.run}`;

/**
 * The run order. All of one model's runs come together, so the server never swaps models
 * mid-benchmark. Within a model, each task runs in every setup back to back, and the setup
 * that goes first alternates from one round to the next, so a warm cache favours neither.
 */
export function plan(
	models: readonly string[],
	setups: readonly string[],
	tasks: readonly string[],
	runs: number,
): PlannedRun[] {
	const out: PlannedRun[] = [];
	for (const model of models) {
		for (let run = 1; run <= runs; run++) {
			tasks.forEach((task, i) => {
				const order = (run + i) % 2 === 1 ? setups : [...setups].reverse();
				for (const setup of order) out.push({ model, setup, task, run });
			});
		}
	}
	return out;
}

/** The featherweight settings a run used, or that featherweight was not loaded (the stock arm). */
export type RunSettings = { loaded: false } | { loaded: true; settings: Settings };

/**
 * What a run records about its settings. The featherweight arm reads `file` as the extension
 * does (defaults, then the file's changes; a missing or unreadable file means the defaults).
 */
export function runSettings(setup: string, file?: string): RunSettings {
	if (setup !== "featherweight") return { loaded: false };
	return { loaded: true, settings: loadSettings(file).settings };
}

/** One line of the results file. */
export interface RunResult extends PlannedRun, RunTotals {
	pass: boolean;
	/** Why a run failed: the failing check, "timeout", "out of scope", or "pi exited". */
	reason?: string;
	changed: string[];
	outOfScope: string[];
	wallSec: number;
	toolCalls: number;
	toolErrors: number;
	/** Malformed calls among the tool errors; absent in results from before they were counted. */
	unknownTools?: number;
	badArguments?: number;
	compactions: number;
	window?: number;
	remote?: boolean;
	/** Seconds of this run during which a run in the other lane (local or remote) was also going. */
	overlapSec?: number;
	answer: string;
	/** The featherweight settings this run used. Absent in results written before this was recorded. */
	settings?: RunSettings;
	at: string;
}

const median = (xs: number[]) => {
	if (xs.length === 0) return undefined;
	const s = [...xs].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

function stat(xs: (number | undefined)[], digits = 0): string {
	const v = xs.filter((x): x is number => typeof x === "number");
	const m = median(v);
	if (m === undefined) return "-";
	const f = (x: number) => (digits ? x.toFixed(digits) : Math.round(x).toLocaleString("en-US"));
	if (v.length === 1) return f(m);
	return `${f(m)} (${f(Math.min(...v))}-${f(Math.max(...v))})`;
}

/**
 * A Markdown summary: one row per model, setup and task, then one per model and setup over
 * all tasks. Numbers are medians with the range in brackets.
 */
export function summarize(
	results: readonly RunResult[],
	options: { perTask?: boolean; allLabel?: string } = {},
): string {
	const perTask = options.perTask ?? true;
	const allLabel = options.allLabel ?? "(all tasks)";
	const groups = new Map<string, RunResult[]>();
	const add = (key: string, r: RunResult) => groups.set(key, [...(groups.get(key) ?? []), r]);
	for (const r of results) {
		if (perTask) add(`${r.model}\t${r.setup}\t${r.task}`, r);
		add(`${r.model}\t${r.setup}\t${allLabel}`, r);
	}
	const head =
		"| model | setup | task | pass | wall s | calls | prompt tokens | peak prompt | output tokens | cache hit | prompt tok/s | gen tok/s | tool errors | unknown tool | bad arguments | compactions | out of scope |";
	const rows = [head, `|${"---|".repeat(17)}`];
	const keys = [...groups.keys()].sort((a, b) => {
		const [ma, sa, ta] = a.split("\t");
		const [mb, sb, tb] = b.split("\t");
		const all = (t?: string) => (t === allLabel ? 1 : 0);
		return (
			(ma ?? "").localeCompare(mb ?? "") ||
			all(ta) - all(tb) ||
			(ta ?? "").localeCompare(tb ?? "") ||
			(sa ?? "").localeCompare(sb ?? "")
		);
	});
	for (const key of keys) {
		const rs = groups.get(key) ?? [];
		const [model, setup, task] = key.split("\t");
		const remote = rs.some((r) => r.remote) ? " (remote)" : "";
		rows.push(
			`| ${model}${remote} | ${setup} | ${task} | ${rs.filter((r) => r.pass).length}/${rs.length} | ${stat(rs.map((r) => r.wallSec))} | ${stat(rs.map((r) => r.calls))} | ${stat(rs.map((r) => r.promptTotal))} | ${stat(rs.map((r) => r.promptPeak))} | ${stat(rs.map((r) => r.outputTotal))} | ${stat(
				rs.map((r) => r.cacheHit * 100),
			)}% | ${stat(
				rs.map((r) => r.ppTps),
				1,
			)} | ${stat(
				rs.map((r) => r.tgTps),
				1,
			)} | ${stat(rs.map((r) => r.toolErrors))} | ${stat(rs.map((r) => r.unknownTools))} | ${stat(rs.map((r) => r.badArguments))} | ${stat(rs.map((r) => r.compactions))} | ${rs.filter((r) => r.outOfScope.length > 0).length}/${rs.length} |`,
		);
	}
	const notes = [
		"",
		"Numbers are medians, with the range in brackets. Speeds are measured by the runner from pi's event stream, the same way for every model: prompt tok/s is uncached prompt tokens over the time to the first token, and gen tok/s is output tokens over the time from the first token to the end of each reply.",
	];
	const overlapped = results.filter((r) => !r.remote && (r.overlapSec ?? 0) > 0);
	if (overlapped.length > 0) {
		const share = overlapped.map((r) => (r.overlapSec ?? 0) / Math.max(r.wallSec, 0.1));
		notes.push(
			`${overlapped.length} of ${results.filter((r) => !r.remote).length} local runs overlapped with remote runs (median ${Math.round((median(share) ?? 0) * 100)}% of their time). The remote lane's pi process and test commands share this machine's CPU, so local speeds in those runs may be slightly lower.`,
		);
	}
	if (results.some((r) => r.remote))
		notes.push(
			"Models marked (remote) run on another machine, so their times and speeds include the network and are not comparable with local models.",
		);
	return [...rows, ...notes].join("\n");
}

/** Seconds of [start, end] (milliseconds) covered by any of `others`. */
export function overlapSeconds(start: number, end: number, others: readonly [number, number][]): number {
	const cut = others
		.map(([a, b]) => [Math.max(a, start), Math.min(b, end)] as [number, number])
		.filter(([a, b]) => b > a)
		.sort((x, y) => x[0] - y[0]);
	let total = 0;
	let reach = start;
	for (const [a, b] of cut) {
		if (b <= reach) continue;
		total += b - Math.max(a, reach);
		reach = b;
	}
	return total / 1000;
}

/** Context sizes as `pi --list-models` prints them, such as "64K", "65.5K", "1M" or "8192". */
export function parseTokenCount(text: string): number | undefined {
	const m = /^([\d.]+)\s*([KkMm]?)$/.exec(text.trim());
	if (!m) return undefined;
	const n = Number(m[1]);
	const unit = (m[2] ?? "").toUpperCase();
	return Math.round(n * (unit === "K" ? 1000 : unit === "M" ? 1_000_000 : 1));
}

/** The context window `pi --list-models` reports for provider/id, if listed. */
export function windowFromModelList(listing: string, provider: string, id: string): number | undefined {
	for (const line of listing.split(/\r?\n/)) {
		const cols = line.trim().split(/\s{2,}/);
		if (cols[0] === provider && cols[1] === id && cols[2]) return parseTokenCount(cols[2]);
	}
	return undefined;
}

// ---------- shared by the benchmark scripts ----------

/** A model to benchmark: one entry of the models file. */
export interface ModelSpec {
	/** Name used in results. */
	name: string;
	/** pi's `--model` value, as provider/id. */
	model: string;
	/** pi's `--thinking` level. Left out, the model's default is used. */
	thinking?: string;
	/** Runs on another machine: its times are flagged as not comparable with local models. */
	remote?: boolean;
}

/** Readers for a script's command line: `opt("runs", "3")` reads `--runs 5`, `flag("keep")` reads `--keep`. */
export function options(argv: readonly string[]) {
	return {
		opt: (name: string, fallback?: string) => {
			const i = argv.indexOf(`--${name}`);
			return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
		},
		flag: (name: string) => argv.includes(`--${name}`),
	};
}

/** A comma-separated option as its items. */
export const list = (v?: string) =>
	v
		?.split(",")
		.map((s) => s.trim())
		.filter(Boolean);

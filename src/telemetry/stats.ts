import type { RepairKind } from "../events.ts";
import type {
	CallRecord,
	CapRecord,
	GateRecord,
	HandoffRecord,
	MaskRecord,
	SessionRecord,
	TelemetryRecord,
	ToolRecord,
	ToolsetRecord,
	UnloadRecord,
} from "./log.ts";

export interface SessionSummary {
	session: string;
	calls: number;
	/** Mean prompt tokens per call, split by slot. */
	avgSlots: { system: number; tools: number; turns: number; anchor: number };
	avgPrompt: number;
	maxPrompt: number;
	/** Share of prompt tokens served from the KV cache, 0..1. */
	cacheHitRate: number;
	avgPpMs?: number;
	avgTps?: number;
	totalOut: number;
	tools: { name: string; calls: number; failures: number; avgOutChars: number }[];
	compactions: number;
	/** Malformed tool calls: a tool that does not exist, and arguments the tool rejects. */
	malformed: { unknownTool: number; badArguments: number };
	/** The latest declared tool set, largest schema first. */
	toolset?: { name: string; tokens: number }[];
	searches: number;
	/** Tools the catalog loaded this session, in order. */
	loaded: string[];
	/** Masking batches, and the latest batch's hidden outputs and estimated tokens saved per request. */
	masking: { batches: number; hidden: number; saved: number };
	/** Tools unloaded after sitting idle, in order. */
	unloaded: string[];
	/** Tool results cut to the output cap, and the estimated tokens removed. */
	capped: { count: number; cutTokens: number; counted: number };
	handoffs: { count: number; avgNote: number; avgBefore: number; harnessOnly: number };
	/** Repair and loop-guard actions, by kind. */
	repairs: Record<string, number>;
	/** Completion gate runs: checks passed, failures sent back, prompts it gave up on, plan reminders, seconds spent. */
	gate: {
		passed: number;
		failed: number;
		gaveUp: number;
		plan: number;
		cannotStart: number;
		/** Baseline runs before the first edit, and gate runs that failed only with failures already there. */
		baseline: number;
		preexisting: number;
		seconds: number;
	};
	/** Average chars/4 estimate and llama.cpp's real prompt count, over calls that have both. */
	estimate?: { est: number; real: number };
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** The id of the most recent session that made a model call, or else of the latest record. */
export function latestSession(records: readonly TelemetryRecord[]): string | undefined {
	for (let i = records.length - 1; i >= 0; i--) if (records[i]?.ev === "call") return records[i]?.session;
	return records.at(-1)?.session;
}

export function summarizeSession(records: readonly TelemetryRecord[], session: string): SessionSummary {
	const mine = records.filter((r) => r.session === session);
	const calls = mine.filter((r): r is CallRecord => r.ev === "call");
	const tools = mine.filter((r): r is ToolRecord => r.ev === "tool");
	const sessionEvents = mine.filter((r): r is SessionRecord => r.ev === "session");
	const toolsets = mine.filter((r): r is ToolsetRecord => r.ev === "toolset");
	const searches = tools.filter((t) => t.tool === "tool_search");
	const masks = mine.filter((r): r is MaskRecord => r.ev === "mask");
	const unloads = mine.filter((r): r is UnloadRecord => r.ev === "unload");
	const caps = mine.filter((r): r is CapRecord => r.ev === "cap");
	const handoffs = mine.filter((r): r is HandoffRecord => r.ev === "handoff");
	const gates = mine.filter((r): r is GateRecord => r.ev === "gate");
	const repairs: Record<string, number> = {};
	for (const r of mine) if (r.ev === "repair") repairs[r.kind] = (repairs[r.kind] ?? 0) + 1;

	const estimated = calls.filter((c) => c.est !== undefined && c.est > 0 && c.prompt > 0);
	const promptTotal = calls.reduce((a, c) => a + c.prompt, 0);
	const cachedTotal = calls.reduce((a, c) => a + c.cached, 0);
	const pp = calls.map((c) => c.pp_ms).filter((v): v is number => v !== undefined);
	const tps = calls.map((c) => c.tps).filter((v): v is number => v !== undefined);

	const byTool = new Map<string, ToolRecord[]>();
	for (const t of tools) byTool.set(t.tool, [...(byTool.get(t.tool) ?? []), t]);

	return {
		session,
		calls: calls.length,
		avgSlots: {
			system: Math.round(avg(calls.map((c) => c.slots.system))),
			tools: Math.round(avg(calls.map((c) => c.slots.tools))),
			turns: Math.round(avg(calls.map((c) => c.slots.turns))),
			anchor: Math.round(avg(calls.map((c) => c.slots.anchor ?? 0))),
		},
		avgPrompt: Math.round(avg(calls.map((c) => c.prompt))),
		maxPrompt: Math.max(0, ...calls.map((c) => c.prompt)),
		cacheHitRate: promptTotal ? cachedTotal / promptTotal : 0,
		avgPpMs: pp.length ? Math.round(avg(pp)) : undefined,
		avgTps: tps.length ? Math.round(avg(tps) * 10) / 10 : undefined,
		totalOut: calls.reduce((a, c) => a + c.out, 0),
		tools: [...byTool.entries()]
			.map(([name, rs]) => ({
				name,
				calls: rs.length,
				failures: rs.filter((r) => !r.ok).length,
				avgOutChars: Math.round(avg(rs.map((r) => r.out_chars))),
			}))
			.sort((a, b) => b.calls - a.calls),
		malformed: {
			unknownTool: tools.filter((t) => t.malformed === "unknown_tool").length,
			badArguments: tools.filter((t) => t.malformed === "bad_arguments").length,
		},
		compactions: sessionEvents.filter((e) => e.kind === "compaction").length,
		toolset: toolsets
			.at(-1)
			?.tools.map(({ name, tokens }) => ({ name, tokens }))
			.sort((a, b) => b.tokens - a.tokens),
		searches: searches.length,
		loaded: searches.flatMap((t) => t.loaded ?? []),
		masking: { batches: masks.length, hidden: masks.at(-1)?.hidden ?? 0, saved: masks.at(-1)?.saved ?? 0 },
		unloaded: unloads.flatMap((u) => u.tools),
		capped: {
			count: caps.length,
			cutTokens: caps.reduce((n, c) => n + c.from - c.to, 0),
			counted: caps.filter((c) => c.counted).length,
		},
		handoffs: {
			count: handoffs.length,
			avgNote: Math.round(avg(handoffs.map((h) => h.note))),
			avgBefore: Math.round(avg(handoffs.map((h) => h.before))),
			harnessOnly: handoffs.filter((h) => !h.model).length,
		},
		repairs,
		gate: {
			passed: gates.filter((g) => g.result === "pass").length,
			failed: gates.filter((g) => g.result === "fail").length,
			gaveUp: gates.filter((g) => g.result === "gave_up").length,
			plan: gates.filter((g) => g.result === "plan").length,
			cannotStart: gates.filter((g) => g.result === "cannot_start").length,
			baseline: gates.filter((g) => g.result === "baseline").length,
			preexisting: gates.filter((g) => g.result === "preexisting").length,
			seconds: Math.round(gates.reduce((n, g) => n + g.ms, 0) / 1000),
		},
		estimate: estimated.length
			? {
					est: Math.round(avg(estimated.map((c) => c.est ?? 0))),
					real: Math.round(avg(estimated.map((c) => c.prompt))),
				}
			: undefined,
	};
}

export function formatSummary(s: SessionSummary): string {
	if (s.calls === 0) return `No model calls recorded for session ${s.session}.`;
	const pct = (x: number) => `${Math.round(x * 100)}%`;
	const lines = [
		`Session ${s.session}: ${s.calls} model calls`,
		`Prompt tokens: avg ${s.avgPrompt}, max ${s.maxPrompt} (system ${s.avgSlots.system}, tools ${s.avgSlots.tools}, turns ${s.avgSlots.turns}${s.avgSlots.anchor ? `, anchor ${s.avgSlots.anchor}` : ""})`,
		`Cache hit rate: ${pct(s.cacheHitRate)}`,
	];
	if (s.avgPpMs !== undefined || s.avgTps !== undefined) {
		lines.push(
			`Speed: prompt processing ${s.avgPpMs ?? "?"} ms avg, generation ${s.avgTps ?? "?"} tok/s avg`,
		);
	}
	lines.push(`Output tokens: ${s.totalOut}. Compactions: ${s.compactions}`);
	if (s.tools.length) {
		lines.push("Tools:");
		for (const t of s.tools) {
			const fail = t.failures ? `, ${t.failures} failed` : "";
			lines.push(`  ${t.name}: ${t.calls} calls${fail}, avg output ${t.avgOutChars} chars`);
		}
	}
	if (s.malformed.unknownTool + s.malformed.badArguments > 0) {
		lines.push(
			`Malformed tool calls: ${s.malformed.unknownTool} unknown tool, ${s.malformed.badArguments} bad arguments`,
		);
	}
	if (s.toolset?.length) {
		const total = s.toolset.reduce((n, t) => n + t.tokens, 0);
		lines.push(`Declared tools: ${s.toolset.length}, about ${total} tokens of schemas`);
		lines.push(`  ${s.toolset.map((t) => `${t.name} ~${t.tokens}`).join(", ")}`);
	}
	if (s.searches > 0) {
		const loaded = s.loaded.length ? s.loaded.join(", ") : "none";
		lines.push(`Catalog: ${s.searches} searches, loaded ${loaded}`);
	}
	if (s.masking.batches > 0) {
		lines.push(
			`Masking: ${s.masking.batches} batches, ${s.masking.hidden} outputs hidden, about ${s.masking.saved} tokens saved per request`,
		);
	}
	if (s.unloaded.length > 0) lines.push(`Unloaded when idle: ${s.unloaded.join(", ")}`);
	if (s.capped.count > 0) {
		const how =
			s.capped.counted === s.capped.count
				? "counted by llama.cpp"
				: s.capped.counted === 0
					? "estimated at 4 characters per token"
					: `${s.capped.counted} counted by llama.cpp, the rest estimated`;
		lines.push(
			`Capped outputs: ${s.capped.count}, about ${s.capped.cutTokens} tokens kept out of context (${how})`,
		);
	}
	if (s.handoffs.count > 0) {
		const failed = s.handoffs.harnessOnly ? `, ${s.handoffs.harnessOnly} written without the model` : "";
		lines.push(
			`Handoffs: ${s.handoffs.count}, notes avg ${s.handoffs.avgNote} tokens, replacing avg ${s.handoffs.avgBefore} tokens of context${failed}`,
		);
	}
	const repairLabels: Record<Exclude<RepairKind, "loop_stop">, string> = {
		duplicate: "duplicate warnings",
		reverted: "broken edits undone",
		syntax_warning: "syntax warnings",
		indent_fixed: "edits with indentation fixed",
		edit_hint: "edit-not-found hints",
		path_hint: "missing-path hints",
		tool_hint: "wrong-tool hints",
		schema_hint: "argument hints",
		length_recovery: "replies cut off at the output limit, continued",
	};
	const { loop_stop: loopStops, ...others } = s.repairs;
	const labels: Record<string, string> = repairLabels;
	const edits = [
		...Object.keys(labels).filter((kind) => others[kind]),
		// A kind this version does not know (an older log's) is shown by its raw name.
		...Object.keys(others).filter((kind) => !(kind in labels)),
	].map((kind) => `${others[kind]} ${labels[kind] ?? kind}`);
	if (edits.length) lines.push(`Repairs: ${edits.join(", ")}`);
	if (loopStops) lines.push(`Loop guard: ${loopStops} runs stopped`);
	const g = s.gate;
	if (g.passed + g.failed + g.gaveUp + g.plan + g.cannotStart + g.baseline + g.preexisting > 0) {
		const parts = [`${g.passed} passed`, `${g.failed} failures sent back`];
		if (g.gaveUp) parts.push(`${g.gaveUp} still failing after the last round`);
		if (g.plan) parts.push(`${g.plan} unfinished-plan reminders`);
		if (g.cannotStart) parts.push(`${g.cannotStart} could not start`);
		if (g.preexisting) parts.push(`${g.preexisting} failing only with earlier failures`);
		if (g.baseline) parts.push(`${g.baseline} baseline runs`);
		lines.push(`Completion checks: ${parts.join(", ")}, ${g.seconds} s running checks`);
	}
	if (s.estimate) {
		const pct = Math.round((s.estimate.real / s.estimate.est) * 100);
		lines.push(
			`Token estimate: 4 characters per token gives ${s.estimate.est} per prompt on average; llama.cpp counted ${s.estimate.real} (${pct}% of the estimate)`,
		);
	}
	return lines.join("\n");
}

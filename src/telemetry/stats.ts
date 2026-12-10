import type { CallRecord, SessionRecord, TelemetryRecord, ToolRecord } from "./log.ts";

export interface SessionSummary {
	session: string;
	calls: number;
	/** Mean prompt tokens per call, split by slot. */
	avgSlots: { system: number; tools: number; turns: number };
	avgPrompt: number;
	maxPrompt: number;
	/** Share of prompt tokens served from the KV cache, 0..1. */
	cacheHitRate: number;
	avgPpMs?: number;
	avgTps?: number;
	totalOut: number;
	tools: { name: string; calls: number; failures: number; avgOutChars: number }[];
	compactions: number;
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** The id of the session with the most recent record, if any. */
export function latestSession(records: readonly TelemetryRecord[]): string | undefined {
	return records.at(-1)?.session;
}

export function summarizeSession(records: readonly TelemetryRecord[], session: string): SessionSummary {
	const mine = records.filter((r) => r.session === session);
	const calls = mine.filter((r): r is CallRecord => r.ev === "call");
	const tools = mine.filter((r): r is ToolRecord => r.ev === "tool");
	const sessionEvents = mine.filter((r): r is SessionRecord => r.ev === "session");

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
		compactions: sessionEvents.filter((e) => e.kind === "compaction").length,
	};
}

export function formatSummary(s: SessionSummary): string {
	if (s.calls === 0) return `No model calls recorded for session ${s.session}.`;
	const pct = (x: number) => `${Math.round(x * 100)}%`;
	const lines = [
		`Session ${s.session}: ${s.calls} model calls`,
		`Prompt tokens: avg ${s.avgPrompt}, max ${s.maxPrompt} (system ${s.avgSlots.system}, tools ${s.avgSlots.tools}, turns ${s.avgSlots.turns})`,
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
	return lines.join("\n");
}

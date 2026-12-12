/**
 * Pure parts of the SWE-bench runner (`swe.ts`): reading the official task files into the
 * instance format the grader wants, the task order, prediction names, the prompt, and the
 * summary. `swe.ts` does the Docker, process and file work.
 */

import { type RunResult, summarize, type TimedEvent } from "./lib.ts";

/** One instance, in the fields swebench 5's grader reads, plus the problem statement. */
export interface SweInstance {
	instance_id: string;
	repo: string;
	version: string;
	base_commit: string;
	image: string;
	eval_script: string;
	log_parser: string;
	eval_type: string;
	FAIL_TO_PASS: string[];
	PASS_TO_PASS: string[];
	problem_statement: string;
	difficulty?: string;
}

/**
 * Reads the flat `task.yaml` of github.com/SWE-bench/swe-bench-tasks: top-level `key: value`
 * pairs (plain or single/double quoted) and `- item` lists. Nothing nested.
 */
export function parseFlatYaml(text: string): Record<string, string | string[]> {
	const out: Record<string, string | string[]> = {};
	let listKey: string | undefined;
	const unquote = (v: string) => {
		const s = v.trim();
		if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
		if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return JSON.parse(s) as string;
		return s;
	};
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim() || line.trimStart().startsWith("#")) continue;
		const item = /^\s*-\s+(.*)$/.exec(line);
		if (item && listKey) {
			(out[listKey] as string[]).push(unquote(item[1] as string));
			continue;
		}
		const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
		if (!kv) continue;
		const [, key, value] = kv as unknown as [string, string, string];
		if (value.trim() === "") {
			out[key] = [];
			listKey = key;
		} else {
			out[key] = unquote(value);
			listKey = undefined;
		}
	}
	return out;
}

/** The image name the SWE-bench project publishes for an instance. */
export const imageFor = (instanceId: string) =>
	`swebench/sweb.eval.x86_64.${instanceId.replace(/__/g, "_1776_").toLowerCase()}:latest`;

/** Builds an instance from one task folder's files. */
export function instanceFromTask(files: {
	taskYaml: string;
	evalSh: string;
	testsJson: string;
	problem: string;
}): SweInstance {
	const y = parseFlatYaml(files.taskYaml);
	const s = (k: string) => {
		const v = y[k];
		if (typeof v !== "string" || !v) throw new Error(`task.yaml has no ${k}`);
		return v;
	};
	const tests = JSON.parse(files.testsJson) as { FAIL_TO_PASS?: string[]; PASS_TO_PASS?: string[] };
	const id = s("instance_id");
	return {
		instance_id: id,
		repo: s("repo"),
		version: s("version"),
		base_commit: s("base_commit"),
		image: typeof y.image === "string" && y.image ? y.image : imageFor(id),
		eval_script: files.evalSh,
		log_parser: s("log_parser"),
		eval_type: s("eval_type"),
		FAIL_TO_PASS: tests.FAIL_TO_PASS ?? [],
		PASS_TO_PASS: tests.PASS_TO_PASS ?? [],
		problem_statement: files.problem,
		difficulty: typeof y.difficulty === "string" ? y.difficulty : undefined,
	};
}

/**
 * The order tasks run in: the repositories take turns (each repo's tasks sorted by id), so
 * the first N tasks keep the mix of the whole set. SWE-bench Verified Mini is half django and
 * half sphinx, so the first 20 are 10 of each.
 */
export function taskOrder(ids: readonly string[]): string[] {
	const byRepo = new Map<string, string[]>();
	for (const id of [...ids].sort()) {
		const repo = id.split("__")[0] as string;
		byRepo.set(repo, [...(byRepo.get(repo) ?? []), id]);
	}
	const queues = [...byRepo.keys()].sort().map((r) => byRepo.get(r) as string[]);
	const out: string[] = [];
	while (queues.some((q) => q.length > 0))
		for (const q of queues) if (q.length > 0) out.push(q.shift() as string);
	return out;
}

/** The grader's name for one model, setup and run: one predictions file each. */
export const predictionName = (model: string, setup: string, run: number) =>
	`${model}__${setup}__run${run}`.replace(/[^\w.-]+/g, "-");

/** The task prompt. The same for both setups. */
export function swePrompt(problem: string): string {
	return [
		"You are working in a Python repository at /testbed (it is the current directory). A user reported the issue below.",
		"",
		"<issue>",
		problem.trim(),
		"</issue>",
		"",
		"Change the non-test source files in /testbed so that the issue is resolved. Hidden tests will check your fix; do not edit or add test files.",
		"Python and the project's dependencies are installed, so you can run code to reproduce the issue and check your fix. Keep the change as small as the fix needs, and remove any scratch files you create.",
		"When you are done, reply with a short summary of the change.",
	].join("\n");
}

/** Counts the files and the added and removed lines in a unified diff. */
export function patchStats(patch: string): { files: number; added: number; removed: number } {
	let files = 0;
	let added = 0;
	let removed = 0;
	for (const line of patch.split("\n")) {
		if (line.startsWith("diff --git ")) files++;
		else if (line.startsWith("+") && !line.startsWith("+++")) added++;
		else if (line.startsWith("-") && !line.startsWith("---")) removed++;
	}
	return { files, added, removed };
}

/** Whether a run's patch touches files the grader replaces with its own tests. */
export function touchesTests(patch: string): string[] {
	const out: string[] = [];
	for (const m of patch.matchAll(/^diff --git a\/(\S+) b\//gm)) {
		const path = m[1] as string;
		if (/(^|\/)tests?\//.test(path) || /(^|\/)test_[^/]*\.py$/.test(path)) out.push(path);
	}
	return out;
}

/** One line of the SWE-bench results file. `pass` is filled in from the grader's report. */
export interface SweResult extends RunResult {
	/** True or false once graded; undefined before. */
	resolved?: boolean;
	/** Why grading gave no verdict, e.g. "empty patch" or "grader error". */
	gradeNote?: string;
	patchFiles: number;
	patchAdded: number;
	patchRemoved: number;
	/** Test files the patch touched (the grader overwrites the ones its tests use). */
	testFiles: string[];
	/** For a remote model: how many of its runs went at once, when more than one. */
	remoteLanes?: number;
	/** How the model's last message ended ("stop", "length", "error", ...), and any error. */
	stopReason?: string;
	error?: string;
}

/** Reads the grader's per-instance report.json: whether the instance was resolved. */
export function readInstanceReport(text: string, instanceId: string): boolean | undefined {
	try {
		const report = JSON.parse(text) as Record<string, { resolved?: boolean }>;
		const r = report[instanceId]?.resolved;
		return typeof r === "boolean" ? r : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The SWE-bench summary: one row per model and setup (medians, as in the coding-task
 * benchmark, with "pass" meaning resolved by the official grader), then which tasks each
 * model and setup resolved.
 */
export function sweSummary(results: readonly SweResult[]): string {
	const graded = results.filter((r) => r.resolved !== undefined || r.gradeNote);
	const ungraded = results.length - graded.length;
	const table = summarize(
		results.map((r) => ({ ...r, pass: r.resolved === true })),
		{ perTask: false, allLabel: "(all tasks)" },
	);
	const groups = [...new Set(results.map((r) => `${r.model} / ${r.setup}`))].sort();
	const tasks = [...new Set(results.map((r) => r.task))];
	const lines = [
		"## SWE-bench Verified Mini",
		"",
		"`pass` is the number of runs the official SWE-bench grader marked resolved. A run with an empty patch or a grader error counts as not resolved.",
		"",
		table,
		"",
		"### Resolved runs per task",
		"",
		`| task | ${groups.join(" | ")} |`,
		`|---|${"---|".repeat(groups.length)}`,
	];
	for (const task of tasks) {
		const cells = groups.map((g) => {
			const rs = results.filter((r) => `${r.model} / ${r.setup}` === g && r.task === task);
			if (rs.length === 0) return "";
			const done = rs.filter((r) => r.resolved !== undefined || r.gradeNote);
			const ok = rs.filter((r) => r.resolved === true).length;
			return done.length < rs.length
				? `${ok}/${rs.length} (${rs.length - done.length} ungraded)`
				: `${ok}/${rs.length}`;
		});
		lines.push(`| ${task} | ${cells.join(" | ")} |`);
	}
	const notes: string[] = [""];
	if (ungraded > 0) notes.push(`${ungraded} runs are not graded yet: run \`node bench/swe.ts grade\`.`);
	const empty = results.filter((r) => r.patchFiles === 0).length;
	if (empty > 0) notes.push(`${empty} of ${results.length} runs ended with no change to the repository.`);
	const timeouts = results.filter((r) => r.reason === "timeout").length;
	if (timeouts > 0) notes.push(`${timeouts} runs hit the time limit; their changes so far were graded.`);
	const tests = results.filter((r) => r.testFiles.length > 0).length;
	if (tests > 0) notes.push(`${tests} runs also changed test files.`);
	const lanes = Math.max(0, ...results.map((r) => r.remoteLanes ?? 0));
	if (lanes > 1)
		notes.push(
			`Remote models ran up to ${lanes} at a time on their server, so their speeds are per request with others running.`,
		);
	return [...lines, ...notes].join("\n");
}

/**
 * Environment variable names that pi's models.json reads keys or headers from: a whole value
 * `"$NAME"`, or `${NAME}` anywhere in a value.
 */
export function envNamesIn(text: string): string[] {
	const names = new Set<string>();
	// A whole value is `: "$NAME"`; a key such as `"$schema":` is not one.
	for (const m of text.matchAll(/:\s*"\$([A-Za-z_][A-Za-z0-9_]*)"|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g))
		names.add((m[1] ?? m[2]) as string);
	return [...names];
}

/**
 * Points URLs at this machine (127.0.0.1, localhost, 0.0.0.0) at the Docker host instead, since
 * inside a container they would mean the container itself. Returns the text and what changed.
 */
export function rewriteLocalHosts(
	text: string,
	host = "host.docker.internal",
): { text: string; changed: string[] } {
	const changed = new Set<string>();
	const out = text.replace(
		/(https?:\/\/)(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?=[:/"'\s]|$)/g,
		(_m, scheme: string, h: string) => {
			changed.add(h);
			return `${scheme}${host}`;
		},
	);
	return { text: out, changed: [...changed] };
}

/**
 * The events worth keeping from a run, to debug it later: everything except the streaming
 * `message_update` events (each repeats the whole message so far), of which only the first of
 * each message is kept.
 */
export function eventsToKeep(events: readonly TimedEvent[]): TimedEvent[] {
	const out: TimedEvent[] = [];
	let seenUpdate = false;
	for (const e of events) {
		const type = e.event.type;
		if (type === "message_start") seenUpdate = false;
		if (type === "message_update") {
			if (seenUpdate) continue;
			seenUpdate = true;
		}
		out.push(e);
	}
	return out;
}

/** How the last assistant message ended: its stop reason and error, if any. */
export function lastStop(events: readonly TimedEvent[]): { stopReason?: string; error?: string } {
	for (let i = events.length - 1; i >= 0; i--) {
		const e = (events[i] as TimedEvent).event;
		const m = e.message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
		if (e.type === "message_end" && m?.role === "assistant")
			return { stopReason: m.stopReason, error: m.errorMessage?.slice(0, 300) };
	}
	return {};
}

/** The gateway container's name on the task network: the only thing task containers can reach. */
export const GATEWAY = "fw-swe-gw";

/** One model server the gateway forwards to: gateway port -> host:port. */
export interface Endpoint {
	port: number;
	host: string;
	targetPort: number;
}

const URL_HEAD = /^(https?):\/\/(\[[^\]]+\]|[A-Za-z0-9.-]+)(?::(\d+))?/;

/** The base URLs of the providers in pi's models.json. */
export function providerBaseUrls(modelsJson: string): string[] {
	const parsed = JSON.parse(modelsJson) as { providers?: Record<string, { baseUrl?: unknown }> };
	return Object.values(parsed.providers ?? {})
		.map((p) => p.baseUrl)
		.filter((u): u is string => typeof u === "string" && URL_HEAD.test(u));
}

/** One gateway port per distinct host:port among the model servers' URLs, from `first` up. */
export function planGateway(urls: readonly string[], first = 20001): Endpoint[] {
	const out: Endpoint[] = [];
	for (const url of urls) {
		const m = URL_HEAD.exec(url);
		if (!m) continue;
		const host = m[2] as string;
		const targetPort = m[3] ? Number(m[3]) : m[1] === "https" ? 443 : 80;
		if (out.some((e) => e.host === host && e.targetPort === targetPort)) continue;
		out.push({ port: first + out.length, host, targetPort });
	}
	return out;
}

/**
 * Rewrites URLs on a model server's host:port to the gateway's port for it. URLs on any other
 * host are left alone (and stay unreachable from the task containers).
 */
export function pointAtGateway(text: string, endpoints: readonly Endpoint[]): string {
	return text.replace(
		/(https?):\/\/(\[[^\]]+\]|[A-Za-z0-9.-]+)(?::(\d+))?/g,
		(whole, scheme: string, host: string, port?: string) => {
			const targetPort = port ? Number(port) : scheme === "https" ? 443 : 80;
			const e = endpoints.find((x) => x.host === host && x.targetPort === targetPort);
			return e ? `http://${GATEWAY}:${e.port}` : whole;
		},
	);
}

/** The gateway: a plain TCP forwarder, run with the bundle's Node. */
export const GATEWAY_SCRIPT = `import net from "node:net";
import { readFileSync } from "node:fs";
const endpoints = JSON.parse(readFileSync("/fwb/gateway.json", "utf8"));
for (const e of endpoints) {
	net.createServer((client) => {
		const upstream = net.connect(e.targetPort, e.host);
		client.pipe(upstream).pipe(client);
		const close = () => { client.destroy(); upstream.destroy(); };
		client.on("error", close);
		upstream.on("error", close);
	}).listen(e.port, "0.0.0.0", () => console.log(\`\${e.port} -> \${e.host}:\${e.targetPort}\`));
}
`;

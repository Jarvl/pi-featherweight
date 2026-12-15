#!/usr/bin/env node
/**
 * Benchmark: the same coding tasks on several models, each run with plain pi ("stock") and with
 * pi-featherweight ("featherweight"). See bench/README.md.
 *
 *   node bench/run.ts --models bench/models.json --runs 3
 *
 * Needs Node 22.18 or newer (it runs TypeScript directly). Results are appended to --out, one JSON
 * line per run, and runs already in that file are skipped, so a stopped benchmark resumes where
 * it left off. A Markdown summary is written next to it.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	changedFiles,
	list,
	type ModelSpec,
	options,
	outOfScope,
	overlapSeconds,
	type PlannedRun,
	parseStream,
	plan,
	type RunResult,
	runKey,
	runSettings,
	summarize,
	totals,
	windowFromModelList,
} from "./lib.ts";
import { localPi, runPi } from "./pi-runner.ts";

const BENCH = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(BENCH, "..");

// ---------- options ----------

const { opt, flag } = options(process.argv.slice(2));

if (flag("help")) {
	console.log(readFileSync(join(BENCH, "README.md"), "utf8"));
	process.exit(0);
}

// On Windows `pi` is a shim that needs a shell, and a shell would split the prompt into words.
// So when pi's own launcher script exists, run it with node directly and use no shell.
const windowsLauncher = join(homedir(), ".pi", "agent", "bin", "pi-launcher.js");
const piCmd = opt(
	"pi",
	process.platform === "win32" && existsSync(windowsLauncher) ? windowsLauncher : "pi",
) as string;
const out = resolve(opt("out", join(BENCH, "results", "results.jsonl")) as string);
const runs = Number(opt("runs", "3"));
const timeoutMs = Number(opt("timeout", "900")) * 1000;
const window = Number(opt("window", "65536"));
const fwEntry = resolve(opt("featherweight", join(REPO, "src", "index.ts")) as string);
const keep = flag("keep");
// Remote models run in their own lane, alongside the local ones, unless --serial is given.
const serial = flag("serial");

interface Check {
	/** A command; "node" runs this Node, "python" the first of python3, python or `py -3` that works. */
	cmd?: string;
	args?: string[];
	/** A file, relative to the work folder, that must match `match` (or must not, with `absent`). */
	file?: string;
	match?: string;
	absent?: boolean;
	/** Every file under this folder must not match `match`. */
	noneIn?: string;
	/** The final answer must match `answer` (a regular expression). */
	answer?: string;
	flags?: string;
}

interface TaskSpec {
	id: string;
	prompt: string;
	/** Globs of files the task may change. */
	allowed: string[];
	/** Changing any other file fails the run. */
	strictScope?: boolean;
	/** Files from the task's `hidden/` folder copied in after the run, before the checks. */
	hidden?: string[];
	checks: Check[];
	/** For --self-test: the answer that should pass a task checked by its answer. */
	solutionAnswer?: string;
	/** For --self-test: text replacements that solve the task, for generated files. */
	solutionEdits?: { file: string; find: string; replace: string }[];
}

const modelsFile = resolve(opt("models", join(BENCH, "models.json")) as string);
if (!existsSync(modelsFile) && !flag("self-test")) {
	console.error(
		`No models file at ${modelsFile}. Copy bench/models.example.json to bench/models.json and edit it.`,
	);
	process.exit(1);
}
const allModels = existsSync(modelsFile) ? (JSON.parse(readFileSync(modelsFile, "utf8")) as ModelSpec[]) : [];
const pickModels = list(opt("only-models"));
const models = allModels.filter((m) => !pickModels || pickModels.includes(m.name));
const setups = list(opt("setups", "stock,featherweight")) as string[];
for (const s of setups) {
	if (s !== "stock" && s !== "featherweight") {
		console.error(`Unknown setup "${s}". Use stock and/or featherweight.`);
		process.exit(1);
	}
}

const TASKS_DIR = join(BENCH, "tasks");
const allTasks = readdirSync(TASKS_DIR)
	.filter((d) => existsSync(join(TASKS_DIR, d, "task.json")))
	.sort()
	.map((d) => ({
		...(JSON.parse(readFileSync(join(TASKS_DIR, d, "task.json"), "utf8")) as TaskSpec),
		id: d,
	}));
const pickTasks = list(opt("tasks"));
const tasks = allTasks.filter((t) => !pickTasks || pickTasks.includes(t.id));

// ---------- helpers ----------

/** Runs pi or a pi launcher .js, never through a shell. */
function piSpawnArgs(args: string[]): [string, string[]] {
	return /\.(c|m)?js$/i.test(piCmd) ? [process.execPath, [piCmd, ...args]] : [piCmd, args];
}

const IGNORED = new Set(["node_modules", ".git", "__pycache__", ".pi", ".pytest_cache"]);

function snapshot(root: string): Map<string, string> {
	const files = new Map<string, string>();
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			if (IGNORED.has(name)) continue;
			const full = join(dir, name);
			if (statSync(full).isDirectory()) walk(full);
			else
				files.set(
					relative(root, full).split(sep).join("/"),
					createHash("sha1").update(readFileSync(full)).digest("hex"),
				);
		}
	};
	walk(root);
	return files;
}

let python: string[] | undefined;
function pythonCmd(): string[] {
	if (!python) {
		const candidates = [["python3"], ["python"], ["py", "-3"]];
		python = candidates.find(
			(c) => spawnSync(c[0] as string, [...c.slice(1), "--version"], { encoding: "utf8" }).status === 0,
		) ?? ["python"];
	}
	return python;
}

/** Runs a command without blocking, so a parallel lane's timings stay accurate. */
function runCommand(cmd: string, args: string[], cwd: string): Promise<number | null> {
	return new Promise((done) => {
		const child = spawn(cmd, args, { cwd, shell: false, stdio: "ignore" });
		const timer = setTimeout(() => child.kill(), 120_000);
		child.on("error", () => {
			clearTimeout(timer);
			done(null);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			done(code);
		});
	});
}

async function runCheck(check: Check, cwd: string, answer: string): Promise<string | undefined> {
	if (check.cmd) {
		let cmd = check.cmd;
		let args = check.args ?? [];
		if (cmd === "node") cmd = process.execPath;
		else if (cmd === "python") {
			const [py, ...pre] = pythonCmd();
			cmd = py as string;
			args = [...pre, ...args];
		}
		const code = await runCommand(cmd, args, cwd);
		return code === 0 ? undefined : `${check.cmd} ${(check.args ?? []).join(" ")} failed`;
	}
	const re = new RegExp(check.match ?? check.answer ?? "", check.flags ?? "");
	if (check.answer !== undefined) return re.test(answer) ? undefined : "answer wrong";
	if (check.noneIn) {
		const root = join(cwd, check.noneIn);
		for (const path of snapshot(root).keys())
			if (re.test(readFileSync(join(root, path), "utf8")))
				return `${check.noneIn}/${path} still matches ${re}`;
		return undefined;
	}
	if (check.file) {
		const path = join(cwd, check.file);
		const found = existsSync(path) && re.test(readFileSync(path, "utf8"));
		if (check.absent ? found : !found)
			return `${check.file} ${check.absent ? "matches" : "does not match"} ${re}`;
	}
	return undefined;
}

/** Copies a task's repo into a fresh folder and runs its generator, if it has one. */
async function prepare(task: TaskSpec): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), `fw-bench-${task.id}-`));
	const repo = join(TASKS_DIR, task.id, "repo");
	if (existsSync(repo)) cpSync(repo, dir, { recursive: true });
	const gen = join(TASKS_DIR, task.id, "gen.ts");
	if (existsSync(gen)) {
		const mod = (await import(pathToFileURL(gen).href)) as { default: (dir: string) => void };
		mod.default(dir);
	}
	return dir;
}

/** Copies in the hidden checks, then returns why the task failed, or undefined if it passed. */
async function evaluate(
	task: TaskSpec,
	dir: string,
	answer: string,
	scope: string[],
): Promise<string | undefined> {
	for (const h of task.hidden ?? []) {
		const target = join(dir, h);
		mkdirSync(dirname(target), { recursive: true });
		cpSync(join(TASKS_DIR, task.id, "hidden", h), target);
	}
	for (const c of task.checks) {
		const reason = await runCheck(c, dir, answer);
		if (reason) return reason;
	}
	if (task.strictScope && scope.length > 0) return "out of scope";
	return undefined;
}

/**
 * Checks the tasks themselves: each must fail as given and pass with its reference solution
 * (the files in its `solution/` folder). Runs no model.
 */
async function selfTest(): Promise<boolean> {
	let ok = true;
	for (const task of tasks) {
		const dir = await prepare(task);
		const before = snapshot(dir);
		const asGiven = await evaluate(task, dir, "", []);
		rmSync(dir, { recursive: true, force: true });
		const dir2 = await prepare(task);
		const solution = join(TASKS_DIR, task.id, "solution");
		if (existsSync(solution)) cpSync(solution, dir2, { recursive: true });
		for (const e of task.solutionEdits ?? []) {
			const path = join(dir2, e.file);
			const text = readFileSync(path, "utf8");
			if (!text.includes(e.find)) throw new Error(`${task.id}: solution edit text not found in ${e.file}`);
			writeFileSync(path, text.replace(e.find, e.replace));
		}
		const scope = outOfScope(changedFiles(before, snapshot(dir2)), task.allowed);
		const solved = await evaluate(task, dir2, task.solutionAnswer ?? "", scope);
		rmSync(dir2, { recursive: true, force: true });
		const good = asGiven !== undefined && solved === undefined;
		ok &&= good;
		console.log(
			`${good ? "ok  " : "BAD "} ${task.id}: as given ${asGiven ? `fails (${asGiven})` : "PASSES"}, solved ${solved ? `FAILS (${solved})` : "passes"}`,
		);
	}
	return ok;
}

/** The context window pi uses for each model, from `pi --list-models`. */
function modelWindow(model: ModelSpec): number | undefined {
	const slash = model.model.indexOf("/");
	if (slash < 0) return undefined;
	const provider = model.model.slice(0, slash);
	const id = model.model.slice(slash + 1);
	const [cmd, args] = piSpawnArgs(["--no-extensions", "-e", "builtin:llama.cpp", "--list-models", id]);
	const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000 });
	return windowFromModelList(`${r.stdout ?? ""}`, provider, id);
}

// ---------- main ----------

if (flag("self-test")) {
	const python = pythonCmd();
	console.log(`Python: ${python.join(" ")}`);
	process.exit((await selfTest()) ? 0 : 1);
}

const done = new Set<string>();
const previous: RunResult[] = [];
if (existsSync(out)) {
	for (const line of readFileSync(out, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const r = JSON.parse(line) as RunResult;
			previous.push(r);
			done.add(runKey(r));
		} catch {
			// a torn last line from a killed run: ignore
		}
	}
}

const planned = plan(
	models.map((m) => m.name),
	setups,
	tasks.map((t) => t.id),
	runs,
);
const todo = planned.filter((r) => !done.has(runKey(r)));
console.log(
	`${models.length} models x ${setups.length} setups x ${tasks.length} tasks x ${runs} runs = ${planned.length} runs, ${todo.length} to do. Results: ${out}`,
);
if (flag("plan")) {
	for (const r of todo) console.log(`${r.model}\t${r.setup}\t${r.task}\t#${r.run}`);
	process.exit(0);
}
if (setups.includes("featherweight") && !existsSync(fwEntry)) {
	console.error(`featherweight entry not found at ${fwEntry}. Pass --featherweight <path to src/index.ts>.`);
	process.exit(1);
}
mkdirSync(dirname(out), { recursive: true });

if (tasks.some((t) => t.checks.some((c) => c.cmd === "python"))) pythonCmd();
const windows = new Map<string, number | undefined>();
for (const m of models) {
	if (!todo.some((r) => r.model === m.name)) continue;
	const w = modelWindow(m);
	windows.set(m.name, w);
	if (w === undefined)
		console.warn(`! Could not read the context window of ${m.model} from pi --list-models.`);
	else if (Math.abs(w - window) / window > 0.01)
		console.warn(
			`! ${m.model} has a ${w}-token window in pi, not ${window}. Set its contextWindow in ~/.pi/agent/models.json so every model runs with the same window.`,
		);
}

const byName = new Map(models.map((m) => [m.name, m]));
const taskById = new Map(tasks.map((t) => [t.id, t]));
const results: RunResult[] = [];
let n = 0;
/** Finished runs per lane, and when each lane's current run started, for overlap times. */
const intervals = new Map<string, [number, number][]>();
const activeSince = new Map<string, number>();
const otherLanes = (lane: string): [number, number][] => {
	const out: [number, number][] = [];
	for (const [l, list] of intervals) if (l !== lane) out.push(...list);
	for (const [l, since] of activeSince) if (l !== lane) out.push([since, Date.now()]);
	return out;
};

async function runOne(r: PlannedRun, lane: string): Promise<void> {
	const model = byName.get(r.model) as ModelSpec;
	const task = taskById.get(r.task) as TaskSpec;
	const dir = await prepare(task);
	const before = snapshot(dir);
	const started = Date.now();
	activeSince.set(lane, started);
	const host = localPi({
		command: piSpawnArgs,
		cwd: dir,
		featherweight: fwEntry,
		failure: (reason) => `Could not start ${piCmd}: ${reason}. Pass --pi <path to pi or its launcher .js>.`,
	});
	const ran = await runPi(host, { model, setup: r.setup, prompt: task.prompt, timeoutMs });
	const ended = Date.now();
	const wallSec = Math.round((ended - started) / 100) / 10;
	const metrics = parseStream(ran.events);
	const changed = changedFiles(before, snapshot(dir));
	const scope = outOfScope(changed, task.allowed);
	let reason: string | undefined;
	if (ran.timedOut) reason = "timeout";
	else if (!metrics.settled) reason = `pi exited (code ${ran.code})`;
	else reason = await evaluate(task, dir, metrics.answer, scope);
	const overlapSec = Math.round(overlapSeconds(started, ended, otherLanes(lane)) * 10) / 10;
	// Checks after pi ends also load the machine, so the lane counts as busy until they finish.
	intervals.get(lane)?.push([started, Date.now()]);
	activeSince.delete(lane);
	const result: RunResult = {
		...r,
		pass: reason === undefined,
		reason,
		changed,
		outOfScope: scope,
		wallSec,
		...totals(metrics.calls),
		toolCalls: metrics.toolCalls,
		toolErrors: metrics.toolErrors,
		unknownTools: metrics.unknownTools,
		badArguments: metrics.badArguments,
		compactions: metrics.compactions,
		window: windows.get(r.model),
		remote: model.remote || undefined,
		answer: metrics.answer.slice(0, 300),
		settings: runSettings(r.setup),
		overlapSec: overlapSec > 0 ? overlapSec : undefined,
		at: new Date().toISOString(),
	};
	appendFileSync(out, `${JSON.stringify(result)}\n`);
	results.push(result);
	const speed = `${result.ppTps ?? "-"} pp / ${result.tgTps ?? "-"} gen tok/s`;
	console.log(
		`[${++n}/${todo.length}] ${r.model} ${r.setup} ${r.task} #${r.run}: ${result.pass ? "PASS" : `FAIL (${reason})`}, ${wallSec}s, ${result.calls} calls, ${result.promptTotal} prompt tokens, ${speed}${scope.length ? `, out of scope: ${scope.join(" ")}` : ""}`,
	);
	if (!result.pass && ran.stderr.trim() && reason?.startsWith("pi exited"))
		console.log(`  pi stderr: ${ran.stderr.trim().split("\n").slice(-3).join(" | ")}`);
	if (keep || !result.pass) console.log(`  work folder: ${dir}`);
	else rmSync(dir, { recursive: true, force: true });
}

const laneOf = (r: PlannedRun) => (!serial && byName.get(r.model)?.remote ? "remote" : "local");
const lanes = new Map<string, PlannedRun[]>();
for (const r of todo) lanes.set(laneOf(r), [...(lanes.get(laneOf(r)) ?? []), r]);
if (lanes.size > 1) console.log("Remote models run in parallel with local ones (--serial to turn this off).");
await Promise.all(
	[...lanes].map(async ([lane, runs]) => {
		intervals.set(lane, []);
		for (const r of runs) await runOne(r, lane);
	}),
);

const summary = summarize([...previous, ...results]);
const summaryPath = out.replace(/\.jsonl$/, "") + ".summary.md";
writeFileSync(summaryPath, `${summary}\n`);
console.log(`\n${summary}\n\nSummary written to ${summaryPath}`);

#!/usr/bin/env node
/**
 * Measures how often the model finds a fact in a large file, and what it costs.
 *
 * It writes three large files (Markdown notes, a YAML config, TypeScript code) into a temporary
 * folder with one answer each, placed early, in the middle and late. Each question is asked
 * `--runs` times through `pi --mode json`, in a fresh session, without naming a tool. A run is
 * correct when the final answer contains the expected value.
 *
 * Usage (from any folder; copy this file somewhere outside the repo first so it survives a
 * `git checkout` of another branch):
 *   node eval-reads.mjs --label main --runs 10
 *   node eval-reads.mjs --label search-first --runs 10
 * Options: --pi <command or launcher .js> (default "pi"; on Windows, ~/.pi/agent/bin/pi-launcher.js
 *          when it exists, run with node and no shell), --model <pattern>, --out <results.jsonl>,
 *          --timeout <seconds per run, default 300>, --only <question id>.
 * Results are appended to the --out file (default ./eval-reads.jsonl), and a summary of all
 * labels in that file is printed at the end.
 */

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const label = opt("label", "unlabeled");
const runs = Number(opt("runs", "10"));
// On Windows `pi` is a shim that needs a shell, and a shell would split the question into
// words. So when pi's own launcher script exists, run it with node directly and use no shell.
const windowsLauncher = join(homedir(), ".pi", "agent", "bin", "pi-launcher.js");
const piCmd = opt("pi", process.platform === "win32" && existsSync(windowsLauncher) ? windowsLauncher : "pi");
const model = opt("model", undefined);
const out = resolve(opt("out", "eval-reads.jsonl"));
const timeoutMs = Number(opt("timeout", "300")) * 1000;
const only = opt("only", undefined);

// Deterministic filler so every run and every label sees the same files.
let seed = 42;
const rand = (n) => {
	seed = (seed * 1103515245 + 12345) % 2147483648;
	return seed % n;
};
const words = ["cache", "queue", "worker", "deploy", "review", "metric", "index", "retry", "token", "schema", "backup", "client"];
const sentence = () => Array.from({ length: 8 + rand(6) }, () => words[rand(words.length)]).join(" ");

function notesFile() {
	const lines = ["# Team notes", ""];
	for (let s = 0; s < 24; s++) {
		lines.push(`## Week ${s + 1}`, "");
		for (let i = 0; i < 45; i++) lines.push(`- ${sentence()}.`);
		lines.push("");
		if (s === 21) lines.push("Decision: the release codename is BLUEHERON. Do not share it outside the team.", "");
	}
	return lines.join("\n");
}

function configFile() {
	const services = Array.from({ length: 60 }, (_, i) => `svc-${words[i % words.length]}-${i}`);
	services[30] = "billing-service";
	const lines = ["# Service configuration", "services:"];
	for (const [i, name] of services.entries()) {
		lines.push(`  ${name}:`);
		lines.push(`    port: ${name === "billing-service" ? 7413 : 8000 + i * 7}`);
		lines.push(`    replicas: ${1 + rand(5)}`);
		for (let k = 0; k < 20; k++) lines.push(`    ${words[rand(words.length)]}_${k}: ${rand(1000)}`);
	}
	return lines.join("\n");
}

function codeFile() {
	const lines = ["// Request handling for the API server", 'import { log } from "./log";', ""];
	lines.push("export const TIMEOUT_MS = 30000;");
	for (let i = 0; i < 10; i++) lines.push(`export const LIMIT_${i} = ${100 + i};`);
	lines.push("export const RETRY_LIMIT = 4271;", "");
	for (let f = 0; f < 70; f++) {
		lines.push(`export function handle${f}(input: string): string {`);
		for (let i = 0; i < 18; i++) lines.push(`  const ${words[rand(words.length)]}${i} = input.length * ${rand(50)};`);
		lines.push("  return input;", "}", "");
	}
	return lines.join("\n");
}

const questions = [
	{ id: "notes-late", file: "notes.md", text: notesFile, ask: "What's the release codename mentioned in notes.md?", answer: "BLUEHERON" },
	{ id: "config-middle", file: "config.yaml", text: configFile, ask: "Which port does the billing service use, according to config.yaml?", answer: "7413" },
	{ id: "code-early", file: "server.ts", text: codeFile, ask: "What is the value of RETRY_LIMIT in server.ts?", answer: "4271" },
].filter((q) => !only || q.id === only);

const work = mkdtempSync(join(tmpdir(), "fw-eval-"));
for (const q of questions) writeFileSync(join(work, q.file), q.text());

function runOnce(q) {
	return new Promise((done) => {
		const started = Date.now();
		const piArgs = ["--mode", "json", "--no-session"];
		if (model) piArgs.push("--model", model);
		piArgs.push(q.ask);
		// A .js launcher runs with this node; anything else is run as a program. Never through a shell.
		const isScript = /\.(c|m)?js$/i.test(piCmd);
		const [cmd, cmdArgs] = isScript ? [process.execPath, [piCmd, ...piArgs]] : [piCmd, piArgs];
		const child = spawn(cmd, cmdArgs, { cwd: work, shell: false, stdio: ["ignore", "pipe", "pipe"] });
		child.on("error", (err) => console.error(`Could not start ${piCmd}: ${err.message}. Pass --pi <path to pi or its launcher .js>.`));
		let buf = "";
		let prompt = 0;
		let calls = 0;
		let answer = "";
		const tools = [];
		const onRecord = (line) => {
			let r;
			try {
				r = JSON.parse(line.replace(/\r$/, ""));
			} catch {
				return;
			}
			if (r.type !== "message_end" || r.message?.role !== "assistant") return;
			const m = r.message;
			const u = m.usage ?? {};
			prompt += (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
			calls++;
			const parts = Array.isArray(m.content) ? m.content : [];
			for (const p of parts) if (p.type === "toolCall") tools.push(p.name);
			const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("");
			if (text.trim()) answer = text;
		};
		child.stdout.on("data", (d) => {
			buf += d.toString("utf8");
			let i = buf.indexOf("\n");
			while (i >= 0) {
				onRecord(buf.slice(0, i));
				buf = buf.slice(i + 1);
				i = buf.indexOf("\n");
			}
		});
		child.stderr.on("data", () => {});
		const timer = setTimeout(() => child.kill(), timeoutMs);
		child.on("close", () => {
			clearTimeout(timer);
			if (buf.trim()) onRecord(buf);
			done({
				label,
				question: q.id,
				correct: answer.includes(q.answer),
				tools,
				calls,
				prompt,
				seconds: Math.round((Date.now() - started) / 100) / 10,
				answer: answer.slice(0, 200),
			});
		});
	});
}

if (!existsSync(resolve(out, ".."))) mkdirSync(resolve(out, ".."), { recursive: true });
console.log(`Files in ${work}. ${questions.length} questions x ${runs} runs, label "${label}".`);
for (const q of questions) {
	for (let i = 0; i < runs; i++) {
		const r = await runOnce(q);
		appendFileSync(out, `${JSON.stringify(r)}\n`);
		console.log(
			`${q.id} #${i + 1}: ${r.correct ? "correct" : "WRONG"}, ${r.calls} calls, ${r.prompt} prompt tokens, ${r.seconds}s, tools: ${r.tools.join(" ") || "none"}`,
		);
	}
}

// Summary of every label in the results file.
const all = readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const groups = new Map();
for (const r of all) {
	const k = `${r.label}\t${r.question}`;
	groups.set(k, [...(groups.get(k) ?? []), r]);
}
console.log("\nlabel\tquestion\tcorrect\tavg prompt tokens\tavg calls\tused grep");
for (const [k, rs] of [...groups.entries()].sort()) {
	const avg = (f) => Math.round(rs.reduce((n, r) => n + f(r), 0) / rs.length);
	const ok = rs.filter((r) => r.correct).length;
	const grep = rs.filter((r) => r.tools.some((t) => t === "grep" || t === "bash")).length;
	console.log(`${k}\t${ok}/${rs.length}\t${avg((r) => r.prompt)}\t${avg((r) => r.calls)}\t${grep}/${rs.length}`);
}

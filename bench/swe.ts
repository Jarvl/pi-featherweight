#!/usr/bin/env node
/**
 * SWE-bench Verified Mini: real GitHub issues from django and sphinx, each solved by pi inside
 * the task's official Docker image, stock and with pi-featherweight, then scored by the
 * official SWE-bench grader. See bench/README.md, "SWE-bench".
 *
 *   node bench/swe.ts fetch            # task files, and the images of the first --limit tasks
 *   node bench/swe.ts setup --agent-dir /mnt/c/Users/<you>/.pi/agent
 *   node bench/swe.ts check            # each model answers from inside a container
 *   node bench/swe.ts run --limit 20   # resumable; --limit 50 later adds the rest
 *   node bench/swe.ts grade            # official grader, then the summary
 *
 * Runs on Linux (WSL on Windows) with Docker. Model servers are reached from the containers
 * over the network; API keys are passed from this shell's environment by name, never written
 * to disk or put on a command line.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	overlapSeconds,
	type PlannedRun,
	parseStream,
	plan,
	runKey,
	type TimedEvent,
	totals,
	windowFromModelList,
} from "./lib.ts";
import {
	envNamesIn,
	eventsToKeep,
	GATEWAY,
	GATEWAY_SCRIPT,
	instanceFromTask,
	lastStop,
	patchStats,
	planGateway,
	pointAtGateway,
	predictionName,
	providerBaseUrls,
	readInstanceReport,
	rewriteLocalHosts,
	type SweInstance,
	type SweResult,
	swePrompt,
	sweSummary,
	taskOrder,
	touchesTests,
} from "./swe-lib.ts";

const BENCH = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(BENCH, "..");
const DATA = join(BENCH, "swe", "data");
const TASKS_REPO = "https://github.com/SWE-bench/swe-bench-tasks";
const INSTANCES = join(DATA, "instances.jsonl");
const BUNDLE = join(DATA, "bundle");
const PI_PKG = "@earendil-works/pi-coding-agent";
const PI_IN_BUNDLE = `/fwb/pi/node_modules/${PI_PKG}/dist/bundle/cli.js`;

// ---------- options ----------

const [command, ...argv] = process.argv.slice(2);
const opt = (name: string, fallback?: string) => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const flag = (name: string) => argv.includes(`--${name}`);
const list = (v?: string) =>
	v
		?.split(",")
		.map((s) => s.trim())
		.filter(Boolean);

const outDir = resolve(opt("out", join(BENCH, "results", "swe")) as string);
const resultsFile = join(outDir, "results.jsonl");
const predsDir = join(outDir, "preds");
const limit = Number(opt("limit", "20"));
const runs = Number(opt("runs", "3"));
const timeoutMs = Number(opt("timeout", "1200")) * 1000;
const window = Number(opt("window", "65536"));
const NETWORK = "fw-swe-net";
const serial = flag("serial");
// How many runs of remote models go at once (each in its own lane).
const remoteLanes = Math.max(1, Number(opt("remote-lanes", "1")) || 1);
const keep = flag("keep");

interface ModelSpec {
	name: string;
	model: string;
	thinking?: string;
	remote?: boolean;
}

function loadModels(): ModelSpec[] {
	const file = resolve(opt("models", join(BENCH, "models.json")) as string);
	if (!existsSync(file)) {
		console.error(
			`No models file at ${file}. Copy bench/models.example.json to bench/models.json and edit it.`,
		);
		process.exit(1);
	}
	const all = JSON.parse(readFileSync(file, "utf8")) as ModelSpec[];
	const pick = list(opt("only-models"));
	return all.filter((m) => !pick || pick.includes(m.name));
}

// ---------- process helpers ----------

/** Runs a command to the end and returns its output. Never through a shell. */
function sh(cmd: string, args: string[], options: { cwd?: string; input?: string; quiet?: boolean } = {}) {
	const r = spawnSync(cmd, args, {
		cwd: options.cwd,
		input: options.input,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
		stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", options.quiet ? "pipe" : "inherit"],
	});
	return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
}

/** The same, without blocking the event loop, so a parallel lane's timings stay accurate. */
function run(
	cmd: string,
	args: string[],
	timeout = 600_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((done) => {
		const child = spawn(cmd, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => {
			stdout += d.toString("utf8");
		});
		child.stderr.on("data", (d: Buffer) => {
			stderr = (stderr + d.toString("utf8")).slice(-8000);
		});
		const timer = setTimeout(() => child.kill(), timeout);
		child.on("error", (err) => {
			clearTimeout(timer);
			done({ code: null, stdout, stderr: `${stderr}\n${err.message}` });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			done({ code, stdout, stderr });
		});
	});
}

function need(cmd: string, args: string[], hint: string) {
	const r = sh(cmd, args, { quiet: true });
	if (r.code !== 0) {
		console.error(`${cmd} ${args.join(" ")} failed. ${hint}`);
		process.exit(1);
	}
	return r.stdout.trim();
}

// ---------- fetch ----------

function loadInstances(): SweInstance[] {
	if (!existsSync(INSTANCES)) {
		console.error(`No task list at ${INSTANCES}. Run: node bench/swe.ts fetch`);
		process.exit(1);
	}
	return readFileSync(INSTANCES, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as SweInstance);
}

function fetchTasks() {
	const mini = JSON.parse(readFileSync(join(BENCH, "swe", "mini.json"), "utf8")) as { ids: string[] };
	const ids = taskOrder(mini.ids);
	const src = join(DATA, "tasks-src");
	mkdirSync(DATA, { recursive: true });
	if (!existsSync(join(src, ".git"))) {
		console.log(`Cloning the ${ids.length} task folders from ${TASKS_REPO} ...`);
		need(
			"git",
			["clone", "--quiet", "--depth", "1", "--filter=blob:none", "--sparse", TASKS_REPO, src],
			"Check the network and that git is installed.",
		);
	} else need("git", ["-C", src, "pull", "--quiet", "--ff-only"], "Could not update the task files.");
	need("git", ["-C", src, "sparse-checkout", "set", "--no-cone", ...ids.map((id) => `/tasks/${id}/`)], "");
	const commit = need("git", ["-C", src, "rev-parse", "HEAD"], "");
	const lines: string[] = [];
	for (const id of ids) {
		const dir = join(src, "tasks", id);
		const read = (f: string) => readFileSync(join(dir, f), "utf8");
		lines.push(
			JSON.stringify(
				instanceFromTask({
					taskYaml: read("task.yaml"),
					evalSh: read("eval.sh"),
					testsJson: read("tests.json"),
					problem: read("problem_statement.md"),
				}),
			),
		);
	}
	writeFileSync(INSTANCES, `${lines.join("\n")}\n`);
	console.log(`Wrote ${lines.length} tasks to ${INSTANCES} (swe-bench-tasks ${commit.slice(0, 10)}).`);
	if (flag("no-pull")) return;
	const instances = loadInstances().slice(0, limit);
	console.log(
		`Pulling the images of the first ${instances.length} tasks (about 100-250 MB each once layers are shared) ...`,
	);
	for (const [i, inst] of instances.entries()) {
		const r = sh("docker", ["pull", "--quiet", inst.image], { quiet: true });
		console.log(
			`[${i + 1}/${instances.length}] ${inst.instance_id}: ${r.code === 0 ? "ok" : `FAILED ${r.stderr.trim()}`}`,
		);
	}
}

// ---------- setup ----------

function setup() {
	const piVersion = opt("pi-version", "1.9.1") as string;
	const agentDir = resolve(opt("agent-dir", join(homedir(), ".pi", "agent")) as string);
	const fwSettings = resolve(
		opt("fw-settings", join(dirname(agentDir), "featherweight", "settings.json")) as string,
	);
	if (!existsSync(join(agentDir, "models.json")) && !existsSync(join(agentDir, "settings.json"))) {
		console.error(
			`No pi settings found in ${agentDir}. Pass --agent-dir (on WSL: /mnt/c/Users/<you>/.pi/agent).`,
		);
		process.exit(1);
	}
	need(
		"docker",
		["version", "--format", "{{.Server.Version}}"],
		"Start Docker (Docker Desktop with WSL integration on Windows).",
	);
	rmSync(BUNDLE, { recursive: true, force: true });
	mkdirSync(BUNDLE, { recursive: true });

	// Node for the containers: the same version as this one, Linux x64.
	const v = process.version;
	const tar = `node-${v}-linux-x64.tar.xz`;
	console.log(`Downloading Node ${v} for the containers ...`);
	need(
		"curl",
		["-fsSL", "-o", join(DATA, tar), `https://nodejs.org/dist/${v}/${tar}`],
		"Could not download Node.",
	);
	need("tar", ["-xJf", join(DATA, tar), "-C", BUNDLE], "Could not unpack Node (needs xz-utils).");
	renameSync(join(BUNDLE, `node-${v}-linux-x64`), join(BUNDLE, "node"));
	rmSync(join(DATA, tar));

	console.log(`Installing pi ${piVersion} ...`);
	mkdirSync(join(BUNDLE, "pi"));
	need(
		"npm",
		[
			"install",
			"--prefix",
			join(BUNDLE, "pi"),
			"--no-audit",
			"--no-fund",
			"--omit=dev",
			`${PI_PKG}@${piVersion}`,
		],
		"npm install failed.",
	);

	// pi-featherweight as checked out here. It has no runtime dependencies of its own.
	mkdirSync(join(BUNDLE, "featherweight"));
	cpSync(join(REPO, "src"), join(BUNDLE, "featherweight", "src"), { recursive: true });
	cpSync(join(REPO, "package.json"), join(BUNDLE, "featherweight", "package.json"));

	// ripgrep and fd, which pi's grep and find tools otherwise download from GitHub into each
	// fresh container on first use (slow, and the first call can fail while it downloads).
	const bin = join(BUNDLE, "home", ".pi", "agent", "bin");
	mkdirSync(bin, { recursive: true });
	// Pinned, so every run and every machine uses the same versions.
	for (const [repo, name, tag, dir] of [
		["BurntSushi/ripgrep", "rg", "14.1.1", "ripgrep-14.1.1-x86_64-unknown-linux-musl"],
		["sharkdp/fd", "fd", "v10.2.0", "fd-v10.2.0-x86_64-unknown-linux-musl"],
	] as const) {
		const file = join(DATA, `${dir}.tar.gz`);
		need(
			"curl",
			["-fsSL", "-o", file, `https://github.com/${repo}/releases/download/${tag}/${dir}.tar.gz`],
			`Could not download ${name}.`,
		);
		need("tar", ["-xzf", file, "-C", DATA], `Could not unpack ${name}.`);
		cpSync(join(DATA, dir, name), join(bin, name));
		rmSync(join(DATA, dir), { recursive: true, force: true });
		rmSync(file);
		console.log(`Bundled ${name} ${tag}.`);
	}

	// pi's settings and model list; no auth.json (keys come from the environment) and no
	// installed packages (both setups run with --no-extensions anyway).
	const home = join(BUNDLE, "home", ".pi");
	mkdirSync(join(home, "agent"), { recursive: true });
	const envNames = new Set(["LLAMA_API_KEY"]);
	const llamaUrl = rewriteLocalHosts(opt("llama-url", "http://host.docker.internal:9931") as string).text;
	let endpoints: ReturnType<typeof planGateway> = [];
	let modelsText: string | undefined;
	if (existsSync(join(agentDir, "models.json"))) {
		const raw = readFileSync(join(agentDir, "models.json"), "utf8");
		for (const n of envNamesIn(raw)) envNames.add(n);
		const { text, changed } = rewriteLocalHosts(raw);
		if (changed.length)
			console.log(`models.json: URLs on ${changed.join(", ")} are reached through host.docker.internal.`);
		endpoints = planGateway([llamaUrl, ...providerBaseUrls(text)]);
		modelsText = pointAtGateway(text, endpoints);
		const models = JSON.parse(text) as { providers?: Record<string, { apiKey?: string }> };
		for (const [name, p] of Object.entries(models.providers ?? {}))
			if (p.apiKey && !p.apiKey.startsWith("$") && p.apiKey !== "local")
				console.warn(
					`! models.json has a literal API key for provider "${name}". It will be inside the bundle; prefer "$ENV_NAME".`,
				);
	}
	if (!endpoints.length) endpoints = planGateway([llamaUrl]);
	if (modelsText) writeFileSync(join(home, "agent", "models.json"), modelsText);
	// pi's cache of the models each provider offers. Without it pi starts with no models.
	if (existsSync(join(agentDir, "models-store.json")))
		writeFileSync(
			join(home, "agent", "models-store.json"),
			pointAtGateway(
				rewriteLocalHosts(readFileSync(join(agentDir, "models-store.json"), "utf8")).text,
				endpoints,
			),
		);
	// Task containers sit on an internal Docker network with no way out. A gateway container,
	// on that network and the normal one, forwards only to the model servers.
	writeFileSync(join(BUNDLE, "gateway.json"), JSON.stringify(endpoints, null, 2));
	writeFileSync(join(BUNDLE, "gateway.mjs"), GATEWAY_SCRIPT);
	const llamaEndpoint = pointAtGateway(llamaUrl, endpoints);
	writeFileSync(join(BUNDLE, "network.json"), JSON.stringify({ llamaBaseUrl: llamaEndpoint }));
	for (const e of endpoints) console.log(`Gateway port ${e.port} -> ${e.host}:${e.targetPort}`);
	if (endpoints.some((e) => e.targetPort === 443))
		console.warn(
			"! An https model server goes through the gateway as plain TCP; its certificate won't match the gateway's name.",
		);
	if (existsSync(join(agentDir, "settings.json"))) {
		const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as Record<
			string,
			unknown
		>;
		delete settings.packages;
		delete settings.extensions;
		writeFileSync(join(home, "agent", "settings.json"), JSON.stringify(settings, null, 2));
	}
	if (existsSync(fwSettings)) {
		mkdirSync(join(home, "featherweight"), { recursive: true });
		cpSync(fwSettings, join(home, "featherweight", "settings.json"));
	} else console.log(`(No featherweight settings at ${fwSettings}: defaults will be used.)`);
	writeFileSync(join(BUNDLE, "env-names.json"), JSON.stringify([...envNames]));

	// The official grader.
	if (!flag("no-grader")) {
		const venv = join(DATA, "venv");
		if (!existsSync(join(venv, "bin", "python")))
			need("python3", ["-m", "venv", venv], "Install python3-venv.");
		need(
			join(venv, "bin", "python"),
			["-m", "pip", "install", "--quiet", "swebench==5.0.2"],
			"pip install swebench failed.",
		);
	}
	console.log(
		`Bundle ready at ${BUNDLE}. Keys are read from these variables when runs start: ${[...envNames].join(", ")}.`,
	);
}

// ---------- containers ----------

function envNames(): string[] {
	const file = join(BUNDLE, "env-names.json");
	if (!existsSync(file)) {
		console.error("No bundle yet. Run: node bench/swe.ts setup --agent-dir <pi agent folder>");
		process.exit(1);
	}
	return JSON.parse(readFileSync(file, "utf8")) as string[];
}

const PATH_IN =
	"/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:/fwb/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

function network(): { llamaBaseUrl: string } {
	const file = join(BUNDLE, "network.json");
	if (!existsSync(file)) {
		console.error("The bundle predates network isolation. Run setup again.");
		process.exit(1);
	}
	return JSON.parse(readFileSync(file, "utf8")) as { llamaBaseUrl: string };
}

/** Creates the internal task network if needed, and (re)starts the gateway with the bundle's map. */
async function startGateway(image: string): Promise<void> {
	network();
	const exists = await run("docker", ["network", "inspect", NETWORK]);
	if (exists.code !== 0) {
		const r = await run("docker", ["network", "create", "--internal", NETWORK]);
		if (r.code !== 0) throw new Error(`could not create the task network: ${r.stderr.trim()}`);
	}
	await run("docker", ["rm", "-f", GATEWAY]);
	const r = await run("docker", [
		"run",
		"-d",
		"--name",
		GATEWAY,
		"--add-host",
		"host.docker.internal:host-gateway",
		"-v",
		`${BUNDLE}:/fwb:ro`,
		"--entrypoint",
		"/fwb/node/bin/node",
		image,
		"/fwb/gateway.mjs",
	]);
	if (r.code !== 0) throw new Error(`could not start the gateway: ${r.stderr.trim()}`);
	const c = await run("docker", ["network", "connect", "--alias", GATEWAY, NETWORK, GATEWAY]);
	if (c.code !== 0) throw new Error(`could not attach the gateway: ${c.stderr.trim()}`);
	await new Promise((ok) => setTimeout(ok, 1000));
}

/**
 * Checks from inside a task container that the internet is out of reach and the gateway is not.
 * Returns what leaked (empty when isolated) and whether the gateway answered.
 */
async function isolation(
	container: string,
	withPip = false,
): Promise<{ leaks: string[]; gateway: boolean; host: boolean }> {
	const endpoints = JSON.parse(readFileSync(join(BUNDLE, "gateway.json"), "utf8")) as { port: number }[];
	const script = [
		"import socket, sys, urllib.request",
		"leaks = []",
		"for url in ['https://pypi.org/simple/', 'http://example.com/', 'https://github.com/']:",
		"    try:",
		"        urllib.request.urlopen(url, timeout=8); leaks.append(url)",
		"    except Exception:",
		"        pass",
		"for host, port in [('1.1.1.1', 443), ('8.8.8.8', 53)]:",
		"    try:",
		"        socket.create_connection((host, port), timeout=5).close(); leaks.append('%s:%d' % (host, port))",
		"    except Exception:",
		"        pass",
		"try:",
		"    socket.create_connection(('host.docker.internal', 9931), timeout=5).close(); print('HOST REACHABLE')",
		"except Exception:",
		"    pass",
		"try:",
		`    socket.create_connection(('${GATEWAY}', ${endpoints[0]?.port ?? 20001}), timeout=5).close(); print('GATEWAY OK')`,
		"except Exception as e:",
		"    print('GATEWAY FAIL', e)",
		"print('LEAKS', ' '.join(leaks))",
	].join("\n");
	const r = await run("docker", ["exec", container, "python", "-c", script], 120_000);
	const leaks = (/^LEAKS ?(.*)$/m.exec(r.stdout)?.[1] ?? "unknown").split(" ").filter(Boolean);
	if (withPip) {
		const pip = await run(
			"docker",
			[
				"exec",
				container,
				"python",
				"-m",
				"pip",
				"download",
				"--no-deps",
				"--timeout",
				"5",
				"--retries",
				"0",
				"-d",
				"/tmp/pipcheck",
				"six",
			],
			120_000,
		);
		if (pip.code === 0) leaks.push("pip download");
	}
	return { leaks, gateway: /GATEWAY OK/.test(r.stdout), host: /HOST REACHABLE/.test(r.stdout) };
}

/** Starts a task container with the bundle mounted, a clean git history and pi's settings. */
async function startContainer(inst: SweInstance): Promise<string> {
	const name = `fw-swe-${inst.instance_id.replace(/[^\w.-]/g, "-")}-${Date.now().toString(36)}`;
	const r = await run("docker", [
		"run",
		"-d",
		"--name",
		name,
		"--network",
		NETWORK,
		"-v",
		`${BUNDLE}:/fwb:ro`,
		"--entrypoint",
		"sleep",
		inst.image,
		"infinity",
	]);
	if (r.code !== 0) throw new Error(`docker run failed: ${r.stderr.trim()}`);
	// Only the base commit stays: the images hold the repository's later history too.
	const prep = [
		"set -e",
		"mkdir -p /root/.pi && cp -r /fwb/home/.pi/. /root/.pi/",
		"cd /testbed",
		"git config --global --add safe.directory /testbed",
		"rm -rf .git",
		"git init -q",
		"git add -A",
		"git -c user.name=bench -c user.email=bench@localhost commit -q --no-verify -m base",
	].join("\n");
	const p = await run("docker", ["exec", name, "bash", "-c", prep]);
	if (p.code !== 0) {
		await run("docker", ["rm", "-f", name]);
		throw new Error(`container setup failed: ${p.stderr.trim()}`);
	}
	return name;
}

function piArgs(model: ModelSpec, setup: string, prompt: string): string[] {
	const args = [
		"--mode",
		"json",
		"--no-session",
		"--no-extensions",
		"--no-mcp",
		"--no-skills",
		"--no-prompt-templates",
		"-e",
		"builtin:llama.cpp",
		"--model",
		model.model,
	];
	if (model.thinking) args.push("--thinking", model.thinking);
	if (setup === "featherweight") args.push("-e", "/fwb/featherweight/src/index.ts");
	args.push("--", prompt);
	return args;
}

/** `docker exec` into the container with the model environment. Keys go by name only. */
function execArgs(container: string, rest: string[]): string[] {
	const env = ["-e", "HOME=/root", "-e", `PATH=${PATH_IN}`, "-e", `LLAMA_BASE_URL=${network().llamaBaseUrl}`];
	for (const n of envNames()) if (process.env[n] !== undefined) env.push("-e", n);
	return ["exec", "-w", "/testbed", ...env, container, ...rest];
}

function runPiIn(container: string, args: string[], timeout: number) {
	return new Promise<{ events: TimedEvent[]; timedOut: boolean; code: number | null; stderr: string }>(
		(done) => {
			const child: ChildProcess = spawn(
				"docker",
				execArgs(container, ["/fwb/node/bin/node", PI_IN_BUNDLE, ...args]),
				{
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			const events: TimedEvent[] = [];
			let buf = "";
			let stderr = "";
			let timedOut = false;
			const onLine = (line: string) => {
				try {
					const event = JSON.parse(line) as Record<string, unknown>;
					if (event && typeof event === "object") events.push({ t: Date.now(), event });
				} catch {
					// not JSON
				}
			};
			child.stdout?.on("data", (d: Buffer) => {
				buf += d.toString("utf8");
				let i = buf.indexOf("\n");
				while (i >= 0) {
					onLine(buf.slice(0, i));
					buf = buf.slice(i + 1);
					i = buf.indexOf("\n");
				}
			});
			child.stderr?.on("data", (d: Buffer) => {
				stderr = (stderr + d.toString("utf8")).slice(-4000);
			});
			const timer = setTimeout(() => {
				timedOut = true;
				child.kill();
			}, timeout);
			child.on("close", (code) => {
				clearTimeout(timer);
				if (buf.trim()) onLine(buf);
				done({ events, timedOut, code, stderr });
			});
		},
	);
}

/** Stops pi if it still runs, then returns everything changed since the base commit. */
async function collectPatch(container: string): Promise<string> {
	const script = [
		"pkill -f '[b]undle/cli.js' || true",
		"cd /testbed",
		"git add -A",
		"git -c core.fileMode=false diff --cached --binary HEAD -- . ':(exclude).pi'",
	].join("\n");
	const r = await run("docker", ["exec", container, "bash", "-c", script]);
	if (r.code !== 0) throw new Error(`could not read the patch: ${r.stderr.trim()}`);
	return r.stdout;
}

// ---------- check ----------

async function check() {
	const models = loadModels();
	const inst = loadInstances()[0] as SweInstance;
	envNames();
	console.log(`Checking each model from inside ${inst.image} ...`);
	await startGateway(inst.image);
	const c = await startContainer(inst);
	let ok = true;
	try {
		const iso = await isolation(c, true);
		ok &&= iso.leaks.length === 0 && iso.gateway;
		console.log(
			`${iso.leaks.length === 0 ? "ok  " : "FAIL"} internet blocked${iso.leaks.length ? `: reached ${iso.leaks.join(", ")}` : " (pypi, github, example.com, raw IPs, pip download)"}`,
		);
		console.log(`${iso.gateway ? "ok  " : "FAIL"} gateway reachable`);
		if (iso.host)
			console.log(
				"note host.docker.internal is reachable directly (this machine's own services, not the internet)",
			);
		const py = await run("docker", execArgs(c, ["python", "--version"]));
		console.log(`python in the container: ${(py.stdout + py.stderr).trim()}`);
		const log = await run("docker", execArgs(c, ["git", "log", "--oneline"]));
		console.log(`git history in the container: ${log.stdout.trim().split("\n").length} commit(s)`);
		for (const m of models) {
			const slash = m.model.indexOf("/");
			const listing = await run(
				"docker",
				execArgs(c, [
					"/fwb/node/bin/node",
					PI_IN_BUNDLE,
					"--no-extensions",
					"-e",
					"builtin:llama.cpp",
					"--list-models",
					m.model.slice(slash + 1),
				]),
				120_000,
			);
			const w = windowFromModelList(listing.stdout, m.model.slice(0, slash), m.model.slice(slash + 1));
			const started = Date.now();
			const r = await runPiIn(c, piArgs(m, "stock", "Reply with the single word: ready"), 300_000);
			const metrics = parseStream(r.events);
			const good = metrics.settled && /ready/i.test(metrics.answer);
			ok &&= good;
			console.log(
				`${good ? "ok  " : "FAIL"} ${m.name}: ${good ? `answered in ${((Date.now() - started) / 1000).toFixed(1)}s` : `no answer (${r.stderr.trim().split("\n").slice(-2).join(" | ") || `code ${r.code}`})`}, window ${w ?? "unknown"}${w !== undefined && Math.abs(w - window) / window > 0.01 ? ` (expected ${window})` : ""}`,
			);
		}
	} finally {
		await run("docker", ["rm", "-f", c]);
	}
	process.exit(ok ? 0 : 1);
}

// ---------- run ----------

function readResults(): SweResult[] {
	if (!existsSync(resultsFile)) return [];
	const out: SweResult[] = [];
	for (const line of readFileSync(resultsFile, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as SweResult);
		} catch {
			// a torn last line from a killed run
		}
	}
	return out;
}

async function runAll() {
	const models = loadModels();
	envNames();
	const setups = list(opt("setups", "stock,featherweight")) as string[];
	const all = loadInstances();
	const pick = list(opt("tasks"));
	const instances = pick ? all.filter((i) => pick.includes(i.instance_id)) : all.slice(0, limit);
	const byId = new Map(all.map((i) => [i.instance_id, i]));
	const previous = readResults();
	const done = new Set(previous.map(runKey));
	const planned = plan(
		models.map((m) => m.name),
		setups,
		instances.map((i) => i.instance_id),
		runs,
	);
	const todo = planned.filter((r) => !done.has(runKey(r)));
	if (todo.length > 0 && !flag("plan")) {
		// No run starts unless a task container really cannot reach the internet.
		const first = byId.get(todo[0]?.task as string) as SweInstance;
		await startGateway(first.image);
		const probe = await startContainer(first);
		const iso = await isolation(probe).finally(() => run("docker", ["rm", "-f", probe]));
		if (iso.leaks.length > 0 || !iso.gateway) {
			console.error(
				`Stopping: ${iso.leaks.length ? `a task container reached ${iso.leaks.join(", ")}` : "the gateway to the model servers did not answer"}. Run check for details.`,
			);
			process.exit(1);
		}
		console.log("Task containers can reach only the model servers.");
	}
	console.log(
		`${models.length} models x ${setups.length} setups x ${instances.length} tasks x ${runs} runs = ${planned.length} runs, ${todo.length} to do. Results: ${resultsFile}`,
	);
	if (flag("plan")) {
		for (const r of todo) console.log(`${r.model}\t${r.setup}\t${r.task}\t#${r.run}`);
		return;
	}
	mkdirSync(predsDir, { recursive: true });
	const byName = new Map(models.map((m) => [m.name, m]));
	const windows = new Map<string, number | undefined>();
	const intervals = new Map<string, [number, number][]>();
	const activeSince = new Map<string, number>();
	const otherLanes = (lane: string): [number, number][] => {
		const out: [number, number][] = [];
		for (const [l, xs] of intervals) if (l !== lane) out.push(...xs);
		for (const [l, since] of activeSince) if (l !== lane) out.push([since, Date.now()]);
		return out;
	};
	let n = 0;

	const runOne = async (r: PlannedRun, lane: string) => {
		const model = byName.get(r.model) as ModelSpec;
		const inst = byId.get(r.task) as SweInstance;
		let container: string;
		try {
			container = await startContainer(inst);
		} catch (err) {
			console.log(
				`[${++n}/${todo.length}] ${r.model} ${r.setup} ${r.task} #${r.run}: SKIPPED (${(err as Error).message}); it will be tried again next time.`,
			);
			return;
		}
		try {
			if (!windows.has(r.model)) {
				const slash = model.model.indexOf("/");
				const listing = await run(
					"docker",
					execArgs(container, [
						"/fwb/node/bin/node",
						PI_IN_BUNDLE,
						"--no-extensions",
						"-e",
						"builtin:llama.cpp",
						"--list-models",
						model.model.slice(slash + 1),
					]),
					120_000,
				);
				const w = windowFromModelList(
					listing.stdout,
					model.model.slice(0, slash),
					model.model.slice(slash + 1),
				);
				windows.set(r.model, w);
				if (w !== undefined && Math.abs(w - window) / window > 0.01)
					console.warn(`! ${model.model} has a ${w}-token window in pi, not ${window}.`);
			}
			const started = Date.now();
			activeSince.set(lane, started);
			const ran = await runPiIn(
				container,
				piArgs(model, r.setup, swePrompt(inst.problem_statement)),
				timeoutMs,
			);
			const ended = Date.now();
			const patch = await collectPatch(container);
			intervals.get(lane)?.push([started, Date.now()]);
			activeSince.delete(lane);
			const metrics = parseStream(ran.events);
			const stats = patchStats(patch);
			const name = predictionName(r.model, r.setup, r.run);
			// Keep the run's events, pi's stderr and featherweight's telemetry, to debug it later.
			const streamDir = join(outDir, "streams", name, r.task);
			mkdirSync(streamDir, { recursive: true });
			writeFileSync(
				join(streamDir, "events.jsonl"),
				`${eventsToKeep(ran.events)
					.map((e) => JSON.stringify(e))
					.join("\n")}\n`,
			);
			writeFileSync(join(streamDir, "stderr.txt"), ran.stderr);
			writeFileSync(join(streamDir, "patch.diff"), patch);
			if (r.setup === "featherweight")
				await run("docker", [
					"cp",
					`${container}:/root/.pi/featherweight/.`,
					join(streamDir, "featherweight"),
				]);
			appendFileSync(
				join(predsDir, `${name}.jsonl`),
				`${JSON.stringify({ instance_id: r.task, model_name_or_path: name, model_patch: patch })}\n`,
			);
			const overlapSec = Math.round(overlapSeconds(started, ended, otherLanes(lane)) * 10) / 10;
			const result: SweResult = {
				...r,
				pass: false,
				reason: ran.timedOut ? "timeout" : metrics.settled ? undefined : `pi exited (code ${ran.code})`,
				changed: [],
				outOfScope: [],
				wallSec: Math.round((ended - started) / 100) / 10,
				...totals(metrics.calls),
				toolCalls: metrics.toolCalls,
				toolErrors: metrics.toolErrors,
				compactions: metrics.compactions,
				window: windows.get(r.model),
				remote: model.remote || undefined,
				remoteLanes: model.remote && !serial && remoteLanes > 1 ? remoteLanes : undefined,
				overlapSec: overlapSec > 0 ? overlapSec : undefined,
				answer: metrics.answer.slice(0, 300),
				at: new Date().toISOString(),
				patchFiles: stats.files,
				patchAdded: stats.added,
				patchRemoved: stats.removed,
				testFiles: touchesTests(patch),
				...lastStop(ran.events),
			};
			appendFileSync(resultsFile, `${JSON.stringify(result)}\n`);
			console.log(
				`[${++n}/${todo.length}] ${r.model} ${r.setup} ${r.task} #${r.run}: ${result.reason ?? "done"}, ${result.wallSec}s, ${result.calls} calls, ${result.promptTotal} prompt tokens, peak ${result.promptPeak}, ${result.ppTps ?? "-"} pp / ${result.tgTps ?? "-"} gen tok/s, patch ${stats.files} files +${stats.added}/-${stats.removed}`,
			);
			if (stats.files === 0)
				console.log(
					`  no changes; last reply ended with "${result.stopReason ?? "?"}"${result.error ? `: ${result.error}` : ""}. Events: ${streamDir}`,
				);
			if (result.reason?.startsWith("pi exited") && ran.stderr.trim())
				console.log(`  pi stderr: ${ran.stderr.trim().split("\n").slice(-3).join(" | ")}`);
		} finally {
			activeSince.delete(lane);
			if (keep) console.log(`  container kept: ${container}`);
			else await run("docker", ["rm", "-f", container]);
		}
	};

	const laneOf = (r: PlannedRun) => (!serial && byName.get(r.model)?.remote ? "remote" : "local");
	const queues = new Map<string, PlannedRun[]>();
	for (const r of todo) queues.set(laneOf(r), [...(queues.get(laneOf(r)) ?? []), r]);
	if (queues.size > 1)
		console.log(
			`Remote models run in parallel with local ones${remoteLanes > 1 ? `, ${remoteLanes} at a time` : ""} (--serial to turn this off).`,
		);
	// Each lane takes the next run from its queue; remote models get --remote-lanes lanes.
	const workers: Promise<void>[] = [];
	for (const [kind, queue] of queues) {
		const count = kind === "remote" ? remoteLanes : 1;
		for (let i = 1; i <= count; i++) {
			const lane = count > 1 ? `${kind}${i}` : kind;
			intervals.set(lane, []);
			workers.push(
				(async () => {
					for (let r = queue.shift(); r; r = queue.shift()) await runOne(r, lane);
				})(),
			);
		}
	}
	await Promise.all(workers);
	console.log("\nRuns done. Next: node bench/swe.ts grade");
}

// ---------- grade ----------

const RUN_ID = "fw-bench";

const graderLogs = () => join(outDir, "grader");
const reportPath = (name: string, task: string) =>
	join(graderLogs(), "logs", "run_evaluation", RUN_ID, name, task, "report.json");

/**
 * Fills in each run's verdict from the grader's per-task reports. Verdicts are read, never
 * written back to results.jsonl, so grading can go on while a run appends to that file.
 */
function withGrades(results: SweResult[]): SweResult[] {
	for (const res of results) {
		if (res.patchFiles === 0) {
			res.resolved = false;
			res.pass = false;
			res.gradeNote = "empty patch";
			continue;
		}
		const report = reportPath(predictionName(res.model, res.setup, res.run), res.task);
		if (!existsSync(report)) {
			res.resolved = undefined;
			res.gradeNote = existsSync(dirname(report)) ? "grader error" : undefined;
			continue;
		}
		const verdict = readInstanceReport(readFileSync(report, "utf8"), res.task);
		res.resolved = verdict ?? false;
		res.gradeNote = verdict === undefined ? "grader error" : undefined;
		res.pass = res.resolved;
	}
	return results;
}

/** Whether a `swe.ts run` is going on this machine (Linux: reads /proc). */
function runIsGoing(): boolean {
	if (!existsSync("/proc")) return false;
	for (const pid of readdirSync("/proc")) {
		if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
		try {
			const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
			const script = args.findIndex((a) => a.endsWith("swe.ts"));
			if (script >= 0 && args[script + 1] === "run") return true;
		} catch {
			// the process ended
		}
	}
	return false;
}

/**
 * Grades every patch in preds/ that has no report yet, one predictions file at a time.
 * `skip` holds tasks to leave out (with --watch, ones the grader already failed on once).
 */
function gradePending(python: string, workers: string, skip = new Set<string>()): string[] {
	const logs = graderLogs();
	mkdirSync(logs, { recursive: true });
	const tried: string[] = [];
	const files = existsSync(predsDir) ? readdirSync(predsDir).filter((f) => f.endsWith(".jsonl")) : [];
	for (const f of files) {
		const name = f.replace(/\.jsonl$/, "");
		// The grader keys predictions by task; the last line for a task wins.
		const preds = new Map<string, { instance_id: string; model_name_or_path: string; model_patch: string }>();
		for (const line of readFileSync(join(predsDir, f), "utf8").split("\n")) {
			if (!line.trim()) continue;
			try {
				const p = JSON.parse(line) as {
					instance_id: string;
					model_name_or_path: string;
					model_patch: string;
				};
				preds.set(p.instance_id, p);
			} catch {
				// a line still being written by the run
			}
		}
		const todo = [...preds.values()].filter(
			(p) =>
				p.model_patch.trim() &&
				!skip.has(`${name}/${p.instance_id}`) &&
				!existsSync(reportPath(name, p.instance_id)),
		);
		if (todo.length === 0) continue;
		const merged = join(logs, `${name}.preds.jsonl`);
		writeFileSync(merged, `${[...preds.values()].map((p) => JSON.stringify(p)).join("\n")}\n`);
		console.log(`Grading ${todo.length} tasks of ${name} ...`);
		const r = spawnSync(
			python,
			[
				"-m",
				"swebench.harness.run_evaluation",
				"--dataset_name",
				INSTANCES,
				"--predictions_path",
				merged,
				"--instance_ids",
				...todo.map((p) => p.instance_id),
				"--max_workers",
				workers,
				"--run_id",
				RUN_ID,
				"--report_dir",
				logs,
			],
			{ cwd: logs, stdio: "inherit" },
		);
		if (r.status !== 0) console.warn(`! The grader exited with code ${r.status} for ${name}.`);
		tried.push(...todo.map((p) => `${name}/${p.instance_id}`));
	}
	return tried;
}

async function grade() {
	const python = resolve(opt("python", join(DATA, "venv", "bin", "python")) as string);
	if (!existsSync(python)) {
		console.error(`No grader Python at ${python}. Run setup, or pass --python.`);
		process.exit(1);
	}
	if (!flag("watch")) {
		gradePending(python, opt("workers", "2") as string);
		writeSummary();
		return;
	}
	// --watch: grade runs as they finish, one at a time, until no run is going; then a last pass.
	const interval = Math.max(5, Number(opt("interval", "60")) || 60) * 1000;
	const workers = opt("workers", "1") as string;
	const failed = new Set<string>();
	console.log(
		`Grading runs as they finish (checking every ${interval / 1000} s; ends when no run is going).`,
	);
	for (;;) {
		const going = runIsGoing();
		const tried = gradePending(python, workers, failed);
		// A task the grader couldn't finish is tried once more in the last pass, not every minute.
		for (const t of tried) {
			const [name, task] = t.split("/");
			if (!existsSync(reportPath(name, task))) failed.add(t);
		}
		if (tried.length > 0) writeSummary();
		if (!going) break;
		await new Promise((r) => setTimeout(r, interval));
	}
	if (failed.size > 0) gradePending(python, workers);
	writeSummary();
}

function writeSummary(results = readResults()) {
	const text = sweSummary(withGrades(results));
	const path = join(outDir, "summary.md");
	writeFileSync(path, `${text}\n`);
	console.log(`\n${text}\n\nSummary written to ${path}`);
}

// ---------- main ----------

switch (command) {
	case "fetch":
		fetchTasks();
		break;
	case "setup":
		setup();
		break;
	case "check":
		await check();
		break;
	case "run":
		await runAll();
		break;
	case "grade":
		await grade();
		break;
	case "summary":
		writeSummary();
		break;
	default:
		console.log(
			"Usage: node bench/swe.ts fetch|setup|check|run|grade|summary [options]. See bench/README.md.",
		);
		process.exit(command === undefined || command === "--help" ? 0 : 1);
}

/**
 * Runs pi once for a benchmark and collects its events. Both benchmark scripts use it, so the
 * pi argument list, the JSON-line collection and the timeout exist once. Where pi runs is the
 * seam: a local process, `docker exec` into a task container, or a scripted fake for tests.
 */

import { spawn } from "node:child_process";
import type { ModelSpec, TimedEvent } from "./lib.ts";

/** What a running pi reports back to the runner. */
export interface PiOutput {
	stdout(chunk: string): void;
	stderr(chunk: string): void;
	/** pi ended. `code` is null when it was killed. */
	exit(code: number | null): void;
	/** pi could not be started, or its process failed. The message says why. */
	fail(error: Error): void;
}

/** Somewhere pi can run. */
export interface PiHost {
	/** The featherweight entry file, as pi sees it from where it runs. */
	featherweight: string;
	/** Starts pi with these arguments. */
	start(args: string[], output: PiOutput): { kill(): void };
}

export interface PiRun {
	events: TimedEvent[];
	timedOut: boolean;
	code: number | null;
	/** The last 4000 characters of pi's stderr. */
	stderr: string;
}

/**
 * pi's arguments for one benchmark run. This is the benchmark's fairness rule: both arms get
 * the same flags, and the featherweight arm adds only its `-e` entry.
 */
export function piArgs(model: ModelSpec, setup: string, prompt: string, featherweight: string): string[] {
	const args = [
		"--mode",
		"json",
		"--no-session",
		// The same plain pi on both sides: no installed packages, MCP servers, skills or prompt
		// templates. The llama.cpp provider is a built-in extension, so it is loaded back.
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
	if (setup === "featherweight") args.push("-e", featherweight);
	args.push("--", prompt);
	return args;
}

/** Runs pi on `host` with one model, one Benchmark arm (`setup`) and the Task text. */
export function runPi(
	host: PiHost,
	run: { model: ModelSpec; setup: string; prompt: string; timeoutMs: number },
): Promise<PiRun> {
	return new Promise<PiRun>((done) => {
		const events: TimedEvent[] = [];
		let buf = "";
		let stderr = "";
		let timedOut = false;
		let settled = false;
		const settle = (code: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (buf.trim()) onLine(buf);
			done({ events, timedOut, code, stderr });
		};
		const timer = setTimeout(() => {
			timedOut = true;
			pi.kill();
		}, run.timeoutMs);
		const onLine = (line: string) => {
			try {
				const event = JSON.parse(line) as Record<string, unknown>;
				if (event && typeof event === "object") events.push({ t: Date.now(), event });
			} catch {
				// not JSON: ignore
			}
		};
		const pi = host.start(piArgs(run.model, run.setup, run.prompt, host.featherweight), {
			stdout(chunk) {
				buf += chunk;
				let i = buf.indexOf("\n");
				while (i >= 0) {
					onLine(buf.slice(0, i));
					buf = buf.slice(i + 1);
					i = buf.indexOf("\n");
				}
			},
			stderr(chunk) {
				stderr = (stderr + chunk).slice(-4000);
			},
			exit: settle,
			fail(error) {
				stderr = ((stderr ? `${stderr}\n` : "") + error.message).slice(-4000);
				settle(null);
			},
		});
	});
}

// ---------- where pi runs ----------

/** Starts a command, never through a shell, and reports its output. */
function spawned(
	cmd: string,
	args: string[],
	output: PiOutput,
	at: { cwd?: string; failure?: (reason: string) => string } = {},
) {
	const failure = at.failure ?? ((reason) => `Could not start ${cmd}: ${reason}.`);
	const child = spawn(cmd, args, { cwd: at.cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
	child.stdout.setEncoding("utf8").on("data", (d: string) => output.stdout(d));
	child.stderr.setEncoding("utf8").on("data", (d: string) => output.stderr(d));
	// Only a child that never started has no pid. Any later error (a kill that failed, say)
	// leaves it running, and its close still ends the run.
	child.on("error", (err) => {
		if (child.pid === undefined) output.fail(new Error(failure(err.message)));
	});
	child.on("close", (code) => output.exit(code));
	return child;
}

/**
 * pi as a local process in `cwd`. `command` turns pi's arguments into the command to spawn, and
 * `failure` words the message when it cannot be started.
 */
export function localPi(options: {
	command: (args: string[]) => [string, string[]];
	cwd: string;
	featherweight: string;
	failure?: (reason: string) => string;
}): PiHost {
	return {
		featherweight: options.featherweight,
		start(args, output) {
			const [cmd, cmdArgs] = options.command(args);
			return spawned(cmd, cmdArgs, output, options);
		},
	};
}

/**
 * pi inside a container. `exec` turns a command to run in the container into `docker`'s
 * arguments, and `pi` is the command that starts pi there.
 */
export function dockerPi(options: {
	exec: (command: string[]) => string[];
	pi: string[];
	featherweight: string;
}): PiHost {
	return {
		featherweight: options.featherweight,
		start(args, output) {
			return spawned("docker", options.exec([...options.pi, ...args]), output);
		},
	};
}

/**
 * A fake pi for tests: `script` plays pi's part each time it is started. Killing it ends it
 * with no exit code, as killing a process does.
 */
export function scriptedPi(
	script: (pi: PiOutput, args: string[]) => void,
	featherweight = "/fake/featherweight.ts",
): PiHost & { kills: number } {
	const host = {
		featherweight,
		kills: 0,
		start(args: string[], output: PiOutput) {
			script(output, args);
			return {
				kill() {
					host.kills++;
					output.exit(null);
				},
			};
		},
	};
	return host;
}

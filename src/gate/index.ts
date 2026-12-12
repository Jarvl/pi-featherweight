/**
 * Completion gate: when the model says it is done and files changed, run the repo's checks
 * (cheapest first, stopping at the first failure) and send a failure back as the next message.
 * Runs in pi's `turn_end` hook on a turn that ends with a final answer: the run is still active
 * there, so Escape aborts a running check, and the hook can add a message and continue.
 *
 * Baseline: just before the model's first edit or write in a prompt, the checks run once on the
 * unchanged files (skipped when the files are as the last check run left them). A failure that
 * was already there then is not sent back; only failures the change added are.
 */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { latestPlan, type PlanStep } from "../anchor/anchor.ts";
import type { EventBus } from "../events.ts";
import { charsFor, type Settings, windowFor } from "../settings.ts";
import { type Check, type Detected, detectChecks } from "./detect.ts";
import { failureCount, failureNames, newFailures, type Outcome } from "./failures.ts";

export interface RunResult {
	/** Exit code; null when the check could not run or was killed. */
	code: number | null;
	output: string;
	timedOut: boolean;
}

export type RunCheck = (
	command: string,
	cwd: string,
	opts: { timeoutSeconds: number; signal?: AbortSignal },
) => Promise<RunResult>;

export interface GateOptions {
	/** Runs one check; tests replace it. */
	run?: RunCheck;
	/** A fingerprint of the working tree, so the gate runs only after changes; tests replace it. */
	fingerprint?: (cwd: string) => Promise<string | undefined>;
	detect?: (cwd: string) => Detected;
}

export const GATE_MESSAGE_TYPE = "featherweight-gate";
const STATUS_KEY = "fw-gate";
const CHANGE_TOOLS = new Set(["edit", "write"]);

/** Runs a command through the same shell as pi's bash tool. */
function shellRunner(pi: ExtensionAPI): RunCheck {
	return async (command, cwd, { timeoutSeconds, signal }) => {
		const shellPath = (pi.getSettings() as { shellPath?: string }).shellPath;
		const ops = createLocalBashOperations(shellPath ? { shellPath } : undefined);
		const chunks: Buffer[] = [];
		let size = 0;
		const onData = (d: Buffer) => {
			chunks.push(d);
			size += d.length;
			// Keep the last 2 MB; failures are read from the end.
			while (size > 2_000_000 && chunks.length > 1) size -= (chunks.shift() as Buffer).length;
		};
		const env = { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" };
		try {
			const r = await ops.exec(command, cwd, { onData, signal, timeout: timeoutSeconds, env });
			return { code: r.exitCode, output: Buffer.concat(chunks).toString("utf8"), timedOut: false };
		} catch (err) {
			const msg = (err as Error).message ?? String(err);
			const timedOut = msg.startsWith("timeout:");
			return { code: null, output: `${Buffer.concat(chunks).toString("utf8")}\n${msg}`, timedOut };
		}
	};
}

/** Hash of `git status` and the diff against HEAD, or undefined outside a git repo. */
function gitFingerprint(pi: ExtensionAPI): (cwd: string) => Promise<string | undefined> {
	return async (cwd) => {
		try {
			const status = await pi.exec("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
				cwd,
				timeout: 15000,
			});
			if (status.code !== 0) return undefined;
			const diff = await pi.exec("git", ["diff", "HEAD", "--no-ext-diff", "--no-color"], {
				cwd,
				timeout: 15000,
			});
			return createHash("sha1").update(status.stdout).update(diff.stdout).digest("hex");
		} catch {
			return undefined;
		}
	};
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI escapes from check output
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** The end of a check's output, cut at a line, within `maxChars`. */
export function tailOf(output: string, maxChars: number): { text: string; cut: boolean } {
	const clean = output.replace(ANSI, "").replace(/\r\n?/g, "\n").trimEnd();
	if (clean.length <= maxChars) return { text: clean, cut: false };
	let text = clean.slice(clean.length - maxChars);
	const nl = text.indexOf("\n");
	if (nl >= 0 && nl < maxChars / 2) text = text.slice(nl + 1);
	return { text, cut: true };
}

/** An assistant message with text and no tool calls, which ends the run unless something continues it. */
function isFinalAnswer(message: unknown): boolean {
	const m = message as { role?: string; stopReason?: string; content?: unknown };
	if (m?.role !== "assistant" || m.stopReason !== "stop") return false;
	return !(Array.isArray(m.content) && m.content.some((p: { type?: string }) => p?.type === "toolCall"));
}

const START_ERRORS = [
	/is not recognized as an internal or external command/i,
	/: command not found/,
	/^(?:\S*sh: )?\S+: not found$/m,
	/\bspawn \S+ ENOENT\b/,
];

/**
 * Why a check could not start (shell or program missing), or undefined if it ran. Exit code 127
 * is "command not found" in POSIX shells, 9009 in cmd.exe.
 */
export function couldNotStart(r: RunResult): string | undefined {
	if (r.timedOut) return undefined;
	const head = r.output.replace(ANSI, "").split(/\r?\n/).slice(0, 15);
	const line = head.find((l) => START_ERRORS.some((re) => re.test(l)))?.trim();
	if (r.code === null) return line ?? (head.filter(Boolean).at(-1)?.trim() || "the shell did not start");
	if (r.code === 127 || r.code === 9009) return line ?? `exit code ${r.code}`;
	return line;
}

const stepList = (steps: PlanStep[]) => steps.map((s) => `- ${s.text}`).join("\n");

export function registerGate(
	pi: ExtensionAPI,
	settings: Settings,
	bus?: EventBus,
	opts: GateOptions = {},
): void {
	const cfg = settings.gate;
	if (!cfg.enabled) return;
	const run = opts.run ?? shellRunner(pi);
	const fingerprint = opts.fingerprint ?? gitFingerprint(pi);
	const detect = opts.detect ?? ((cwd: string) => detectChecks(cwd, { tests: cfg.tests }));

	let detected: Detected = { checks: [], source: "none" };
	let detectedFor = "";
	// Per prompt.
	let rounds = 0;
	let nudged = false;
	let planned = false;
	let edited = false;
	let lastPrint: string | undefined;
	let lastFailed = false;
	// Set when a check could not start; the gate stays off for the session.
	let broken = false;
	// Each check's outcome on the files as they were before this prompt's first edit.
	const baseline = new Map<string, Outcome>();
	// Each check's outcome from the last gate run, with the files' fingerprint after it: reused as
	// the next prompt's baseline while the files stay the same.
	const lastRun = new Map<string, { print: string | undefined; outcome: Outcome }>();
	let baselineTaken = false;
	const outcomeOf = (r: RunResult): Outcome => ({
		code: r.code,
		timedOut: r.timedOut,
		failures: r.code === 0 ? [] : failureNames(r.output),
		failCount: r.code === 0 ? 0 : failureCount(r.output),
	});

	const checksFor = (cwd: string) => {
		if (detectedFor !== cwd) {
			detected = detect(cwd);
			detectedFor = cwd;
		}
		return detected;
	};
	const statusText = (d: Detected) =>
		d.source === "off"
			? "checks: off (AGENTS.md)"
			: d.checks.length
				? `checks: ${d.checks.map((c) => (c.kind === "custom" ? c.command : c.kind)).join(", ")}`
				: "checks: none found";
	const timeoutFor = (check: Check) =>
		check.kind === "test" || check.kind === "custom" ? cfg.testTimeout : cfg.checkTimeout;
	const setStatus = (ctx: ExtensionContext, text: string | undefined) => {
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, text);
	};

	pi.on("session_start", (_event, ctx) => {
		detectedFor = "";
		broken = false;
		lastRun.clear();
		setStatus(ctx, statusText(checksFor(ctx.cwd)));
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		rounds = 0;
		nudged = false;
		planned = false;
		edited = false;
		lastFailed = false;
		baselineTaken = false;
		baseline.clear();
		lastPrint = await fingerprint(ctx.cwd);
	});

	// Before the first edit or write of a prompt, record how the checks do on the unchanged files.
	pi.on("tool_call", async (event, ctx) => {
		if (!cfg.baseline || baselineTaken || broken || !CHANGE_TOOLS.has(event.toolName)) return undefined;
		baselineTaken = true;
		const d = checksFor(ctx.cwd);
		if (d.checks.length === 0) return undefined;
		const print = await fingerprint(ctx.cwd);
		const started = Date.now();
		let ran = 0;
		for (const check of d.checks) {
			const known = lastRun.get(check.command);
			if (known && print !== undefined && known.print === print) {
				baseline.set(check.command, known.outcome);
				continue;
			}
			setStatus(ctx, `checks: baseline ${check.command}`);
			const signal = ctx.signal;
			const result = await run(check.command, ctx.cwd, { timeoutSeconds: timeoutFor(check), signal });
			if (signal?.aborted || ctx.signal?.aborted) break;
			ran++;
			if (couldNotStart(result) === undefined) baseline.set(check.command, outcomeOf(result));
		}
		setStatus(ctx, statusText(d));
		if (ran > 0) bus?.emit("gate", { result: "baseline", round: rounds, ms: Date.now() - started });
		return undefined;
	});

	pi.on("tool_execution_end", (event) => {
		if (event.isError) return;
		if (CHANGE_TOOLS.has(event.toolName)) edited = true;
		if (event.toolName === "plan") planned = true;
	});

	pi.on("turn_end", async (event, ctx) => {
		if (event.outcome !== "completed" || !isFinalAnswer(event.message) || ctx.signal?.aborted)
			return undefined;
		// Steering messages queued by the user come first.
		if (ctx.hasPendingMessages()) return undefined;
		const send = (text: string, details: Record<string, unknown>) => ({
			entries: [
				{
					type: "custom_message" as const,
					customType: GATE_MESSAGE_TYPE,
					content: text,
					display: true,
					details,
				},
			],
			continue: true,
		});

		// A plan made during this prompt with steps left: remind once, before running checks.
		if (cfg.planNudge && planned && !nudged) {
			const plan = latestPlan(event.context.contextMessages as never) ?? [];
			const open = plan.filter((s) => s.status !== "done");
			if (open.length > 0) {
				nudged = true;
				bus?.emit("gate", { result: "plan", round: rounds, ms: 0 });
				return send(
					`[Completion check] Your plan still has steps that are not done:\n${stepList(open)}\nFinish them, or call plan to mark them done or drop them if they are no longer needed. Then give your final answer.`,
					{ kind: "plan", open: open.map((s) => s.text) },
				);
			}
		}

		const d = checksFor(ctx.cwd);
		if (d.checks.length === 0 || broken) return undefined;
		// Run only after changes since the prompt started or since the last check.
		const print = await fingerprint(ctx.cwd);
		const changed = edited || (print !== undefined && print !== lastPrint);
		if (!changed) {
			if (lastFailed && ctx.hasUI)
				ctx.ui.notify(
					"[featherweight] The last completion check still fails and nothing changed since.",
					"warning",
				);
			return undefined;
		}
		edited = false;
		lastPrint = print;

		const started = Date.now();
		let failed: { check: Check; result: RunResult; fresh?: string[]; old: number } | undefined;
		const preexisting: string[] = [];
		const results: [Check, RunResult][] = [];
		for (const check of d.checks) {
			setStatus(ctx, `checks: running ${check.command}`);
			const signal = ctx.signal;
			const result = await run(check.command, ctx.cwd, { timeoutSeconds: timeoutFor(check), signal });
			if (signal?.aborted || ctx.signal?.aborted) {
				setStatus(ctx, statusText(d));
				return undefined;
			}
			results.push([check, result]);
			if (result.code !== 0) {
				const before = baseline.get(check.command);
				const fresh =
					couldNotStart(result) === undefined ? newFailures(before, outcomeOf(result)) : undefined;
				// Everything that fails now already failed before the change: not the model's to fix.
				if (fresh !== undefined && fresh.length === 0) {
					preexisting.push(check.command);
					continue;
				}
				failed = { check, result, fresh, old: before?.failures.length ?? 0 };
				break;
			}
		}
		setStatus(ctx, statusText(d));
		const ms = Date.now() - started;
		// Checks may write files (snapshots, caches); count them as the new baseline.
		lastPrint = await fingerprint(ctx.cwd);
		// These results describe the files as they are now: the next prompt's baseline if nothing changes.
		for (const [check, result] of results)
			if (couldNotStart(result) === undefined)
				lastRun.set(check.command, { print: lastPrint, outcome: outcomeOf(result) });

		if (!failed) {
			lastFailed = false;
			bus?.emit("gate", { result: preexisting.length ? "preexisting" : "pass", round: rounds, ms });
			if (preexisting.length && ctx.hasUI)
				ctx.ui.notify(
					`[featherweight] ${preexisting.map((c) => `\`${c}\``).join(", ")} still fails, but only with failures that were there before this change.`,
					"info",
				);
			return undefined;
		}
		const { check, result, fresh, old } = failed;
		// A check that cannot start is a setup problem for the user, not something for the model to fix.
		const startError = couldNotStart(result);
		if (startError !== undefined) {
			broken = true;
			bus?.emit("gate", { result: "cannot_start", check: check.command, round: rounds, ms });
			setStatus(ctx, `checks: off, \`${check.command}\` could not start`);
			if (ctx.hasUI)
				ctx.ui.notify(
					`[featherweight] Completion check \`${check.command}\` could not start, so the gate is off until pi restarts: ${startError}`,
					"warning",
				);
			return undefined;
		}
		lastFailed = true;
		if (rounds >= cfg.maxRounds) {
			bus?.emit("gate", { result: "gave_up", check: check.command, round: rounds, ms });
			if (ctx.hasUI)
				ctx.ui.notify(
					`[featherweight] \`${check.command}\` still fails after ${rounds} rounds of fixes. Stopping here.`,
					"warning",
				);
			return undefined;
		}
		rounds++;
		bus?.emit("gate", { result: "fail", check: check.command, round: rounds, ms });

		const maxChars = charsFor(windowFor(settings, ctx.model) * cfg.outputFraction);
		const tail = tailOf(result.output, maxChars);
		let saved = "";
		if (tail.cut) {
			try {
				const dir = join(settings.masking.outputsDir, ctx.sessionManager.getSessionId());
				mkdirSync(dir, { recursive: true });
				const file = join(dir, `gate-${Date.now()}.txt`);
				writeFileSync(file, result.output, "utf8");
				saved = ` The full output is saved to ${file}.`;
			} catch {
				saved = "";
			}
		}
		const how = result.timedOut
			? `timed out after ${timeoutFor(check)} s`
			: result.code === null
				? "could not run"
				: `failed with exit code ${result.code}`;
		const shown = tail.cut ? `The end of its output:${saved}` : "Its output:";
		const newOnes =
			fresh && fresh.length > 0
				? `\n${old} failure${old === 1 ? " was" : "s were"} already there before your change; ignore ${old === 1 ? "it" : "them"}. New since your change:\n${fresh
						.slice(0, 20)
						.map((f) => `- ${f}`)
						.join("\n")}${fresh.length > 20 ? `\n- ... and ${fresh.length - 20} more` : ""}`
				: "";
		return send(
			`[Completion check ${rounds} of ${cfg.maxRounds}] You said you were done, but \`${check.command}\` ${how}.${newOnes}\n${shown}\n\`\`\`\n${tail.text}\n\`\`\`\nFix the cause within the limits of the user's request: change only what the request allows. If a fix would go against the request (for example, files the user said not to touch), the failure is unrelated to your task, or a failing test checks the old behaviour that the request asks you to change, do not change anything; say so briefly in your final answer.`,
			{ kind: "check", command: check.command, code: result.code, round: rounds, newFailures: fresh },
		);
	});
}

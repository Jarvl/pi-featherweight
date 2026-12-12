/**
 * Scenario helper: runs the whole extension inside a real in-memory pi session.
 *
 * pi's own agent loop fires every event, `pi-ai`'s faux provider plays the model from a script,
 * and pi's real file tools work in a temp directory. Completion checks, token counting and the
 * Handoff note writer are fakes passed through `createFeatherweight`, so nothing starts a shell,
 * makes an HTTP call or calls a model.
 *
 * A scenario reads only what crosses the extension's interface: the Request the model receives on
 * each Turn, the Telemetry records, and the Saved outputs on disk. It may also look at what its own
 * fakes and files saw: which Completion checks ran, and the files in the working directory. See
 * docs/adr/0001-scenario-tests-run-a-real-pi-session.md.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
	type AssistantMessage,
	type FauxContentBlock,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type ToolCall,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { RunResult } from "../../src/gate/index.ts";
import { createFeatherweight, type FeatherweightOptions } from "../../src/index.ts";
import { type DeepPartial, defaultSettings, mergeSettings, type Settings } from "../../src/settings.ts";
import type { TelemetryRecord } from "../../src/telemetry/log.ts";

/** One message of a Request, as the provider receives it. */
export type RequestMessage = Parameters<FauxResponseFactory>[0]["messages"][number];

/** The full list of messages the model was sent for one Turn. */
export interface Request {
	messages: RequestMessage[];
}

/** One scripted reply: a message, or a function of the Request that produces one. */
export type Reply = AssistantMessage | ((request: Request) => AssistantMessage);

export interface ScenarioOptions {
	/** The model's replies, one per Request, in order. */
	script: Reply[];
	/** Files in the working directory at the start, by relative path. */
	files?: Record<string, string>;
	/** Extra tools registered with pi. They are outside the allowlist, so they start unloaded. */
	tools?: ToolDefinition[];
	/** The model's Window in tokens. */
	window?: number;
	/** Overrides of featherweight's default settings. Folders always stay inside the scenario. */
	settings?: DeepPartial<Settings>;
	/** pi's own settings (for example `compaction.reserveTokens`). */
	piSettings?: Parameters<typeof SettingsManager.inMemory>[0];
	/** Plays a Completion check. Default: every check passes. */
	runCheck?: (command: string) => RunResult;
	/** Writes the model's part of a Handoff note. Default: a fixed four-section body. */
	writeNote?: FeatherweightOptions["writeNote"];
	/** Parses a file after an edit or write. Default: no opinion on any file. */
	syntax?: FeatherweightOptions["syntax"];
}

export interface Scenario {
	/** The working directory pi's file tools act on. */
	readonly cwd: string;
	/** Every Request so far, in order. */
	readonly requests: Request[];
	/** Every Completion check command run so far, in order. */
	readonly checkRuns: string[];
	/** Sends one Prompt and waits until the agent stops. */
	prompt(text: string): Promise<void>;
	/** Reads a file in the working directory. */
	file(path: string): string;
	/** Saved outputs on disk, as paths relative to the outputs folder mapped to their text. */
	savedOutputs(): Record<string, string>;
	/** The text of the Saved output file called `name`, in whichever session folder holds it. */
	savedOutput(name: string): string | undefined;
	/**
	 * Ends the session as pi does on quit and returns the Telemetry records it wrote. Fails if any
	 * extension handler threw or a scripted reply was left unused.
	 */
	end(): Promise<TelemetryRecord[]>;
}

/** A reply that calls one tool. */
export function callTool(name: string, args: ToolCall["arguments"], id?: string): AssistantMessage {
	return reply([fauxToolCall(name, args, id ? { id } : {})], "toolUse");
}

/** A reply with the given content and stop reason (default: a final answer). */
export function reply(
	content: string | FauxContentBlock[],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return fauxAssistantMessage(content, { stopReason });
}

/** The text of one Request message. */
export function textOf(message: RequestMessage | undefined): string {
	if (!message || message.role === "system") return "";
	const content = message.content as string | { type: string; text?: string }[];
	if (typeof content === "string") return content;
	return content
		.filter((p) => p.type === "text")
		.map((p) => p.text ?? "")
		.join("\n");
}

/** The text of the result of tool call `id` in a Request, or undefined when it is not there. */
export function resultText(request: Request | undefined, id: string): string | undefined {
	const m = request?.messages.find((m) => m.role === "toolResult" && m.toolCallId === id);
	return m ? textOf(m) : undefined;
}

/** Names of the tools a Request declares to the model. */
export function declaredTools(request: Request | undefined): string[] {
	const names = new Set<string>();
	for (const m of request?.messages ?? []) {
		if (m.role !== "system") continue;
		for (const t of m.toolsRemoved ?? []) names.delete(t.name);
		for (const t of m.toolsAdded ?? []) names.add(t.name);
	}
	return [...names];
}

/** Messages of a Request that are not system messages. */
export function messagesOf(request: Request): RequestMessage[] {
	return request.messages.filter((m) => m.role !== "system");
}

/** Every file under `dir`, as its path relative to `root` (with forward slashes) mapped to its text. */
function readTree(dir: string, root = dir, out: Record<string, string> = {}): Record<string, string> {
	let names: string[];
	try {
		names = readdirSync(dir).sort();
	} catch {
		return out;
	}
	for (const name of names) {
		const path = join(dir, name);
		try {
			out[relative(root, path).replaceAll("\\", "/")] = readFileSync(path, "utf8");
		} catch {
			readTree(path, root, out);
		}
	}
	return out;
}

const cleanUps: (() => Promise<void>)[] = [];

/**
 * Closes every scenario started so far (one a failed test left open included) and deletes its
 * temp folder. Call from `afterEach`.
 */
export async function cleanUpScenarios(): Promise<void> {
	for (const cleanUp of cleanUps.splice(0)) await cleanUp();
}

export async function startScenario(options: ScenarioOptions): Promise<Scenario> {
	const root = mkdtempSync(join(tmpdir(), "fw-scenario-"));
	const cwd = join(root, "work");
	// pi's agent directory is empty, so the machine's own extensions and settings do not load.
	const agentDir = join(root, "agent");
	const dataDir = join(root, "data");
	for (const dir of [cwd, agentDir]) mkdirSync(dir);
	for (const [path, text] of Object.entries(options.files ?? {})) {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), text, "utf8");
	}

	const base = defaultSettings(dataDir);
	const merged = mergeSettings(base, options.settings);
	const settings: Settings = {
		...merged,
		telemetry: { ...merged.telemetry, dir: base.telemetry.dir },
		masking: { ...merged.masking, outputsDir: base.masking.outputsDir },
	};

	const faux = fauxProvider({
		models: [{ id: "faux-1", contextWindow: options.window ?? 32768 }],
	});
	const requests: Request[] = [];
	faux.setResponses(
		options.script.map((step) => (context) => {
			const request = { messages: structuredClone(context.messages) };
			requests.push(request);
			return typeof step === "function" ? step(request) : step;
		}),
	);

	const checkRuns: string[] = [];
	const runCheck = options.runCheck ?? (() => ({ code: 0, output: "", timedOut: false }));
	const errors: string[] = [];

	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory(options.piSettings ?? {});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [
			(pi) =>
				createFeatherweight(pi, {
					settings,
					runCheck: async (command) => {
						checkRuns.push(command);
						return runCheck(command);
					},
					// The working tree's fingerprint is its files' text; no git, no shell.
					fingerprint: async (dir) =>
						createHash("sha1")
							.update(JSON.stringify(readTree(dir)))
							.digest("hex"),
					counter: () => async (text) => Math.ceil(text.length / 4),
					writeNote:
						options.writeNote ??
						(async () => ({
							text: "Status and next step:\nCarry on with the task.\n\nFacts established:\nnone\n\nChanges made:\nnone\n\nDead ends:\nnone",
						})),
					syntax: options.syntax ?? (async () => undefined),
				}),
		],
	});
	await resourceLoader.reload();
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		model: faux.getModel(),
		modelRuntime,
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd),
		customTools: options.tools,
	});
	for (const e of extensionsResult.errors) errors.push(`load: ${e.error}`);
	// Binding fires session_start, as every pi mode does at startup.
	await session.bindExtensions({ onError: (e) => errors.push(`${e.event}: ${e.error}`) });

	let open = true;
	const close = async () => {
		if (!open) return;
		open = false;
		// Telemetry flushes its log on session_shutdown, as on quitting pi.
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	};
	cleanUps.push(async () => {
		await close();
		rmSync(root, { recursive: true, force: true });
	});

	return {
		cwd,
		requests,
		checkRuns,
		async prompt(text) {
			await session.prompt(text);
			await session.waitForIdle();
		},
		file: (path) => readFileSync(join(cwd, path), "utf8"),
		savedOutputs: () => readTree(settings.masking.outputsDir),
		savedOutput: (name) =>
			Object.entries(readTree(settings.masking.outputsDir)).find(([path]) => path.endsWith(`/${name}`))?.[1],
		async end() {
			await close();
			if (errors.length) throw new Error(`Extension errors:\n${errors.join("\n")}`);
			const unused = faux.getPendingResponseCount();
			if (unused) throw new Error(`${unused} scripted repl${unused === 1 ? "y was" : "ies were"} not used`);
			return Object.values(readTree(settings.telemetry.dir))
				.join("\n")
				.split("\n")
				.filter((line) => line.trim())
				.map((line) => JSON.parse(line) as TelemetryRecord);
		},
	};
}

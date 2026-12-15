import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PLAN_TOOL_NAME } from "./transcript.ts";

/** Root folder for everything pi-featherweight writes on the user's machine. */
export const DATA_DIR = join(homedir(), ".pi", "featherweight");
export const SETTINGS_FILE = join(DATA_DIR, "settings.json");

export interface TelemetrySettings {
	enabled: boolean;
	/** Folder for daily JSONL files. */
	dir: string;
	/** Files older than this many days are deleted at session start. 0 keeps everything. */
	retentionDays: number;
}

export interface ToolSettings {
	/**
	 * Enables the allowlist. When off, pi's own tool selection is left alone and the catalog
	 * search tool is not registered.
	 */
	enabled: boolean;
	/**
	 * Tools declared to the model in every session. Exact names, or patterns where `*` matches any
	 * characters (for example "mcp__github__search_*"). Every other tool stays off until the catalog
	 * search loads it.
	 */
	allow: string[];
	/** Most tools one catalog search loads. */
	maxLoad: number;
	/** Most matches one catalog search lists (loaded or not). */
	maxResults: number;
	/**
	 * A match is loaded only if its score is at least this fraction of the best match's score.
	 * Weaker matches are listed but not loaded. Relative, because raw BM25 scores depend on the query.
	 */
	minRelativeScore: number;
	/**
	 * A tool loaded by the catalog is unloaded after this many turns without a call. Unloading runs on
	 * the same turn as a masking batch. 0 never unloads.
	 */
	idleTurns: number;
	/**
	 * Keep the prompt snippets and guidelines of tools outside the allowlist out of the system
	 * prompt, and show a tool's guidelines in the tool_search result that loads it instead.
	 */
	moveHints: boolean;
}

export interface HandoffSettings {
	enabled: boolean;
	/** Compact once the context passes this fraction of the window. Earlier threshold compactions are cancelled. */
	threshold: number;
	/** The handoff note may use at most this fraction of the window. */
	noteFraction: number;
	/** Tool results kept after a handoff (the model has not read them yet) share this fraction of the window; larger ones are cut. */
	keptFraction: number;
	/** Stop the turn after this many handoffs without new user input. */
	maxPerPrompt: number;
}

export interface GateSettings {
	/** Runs the checks in the repo's AGENTS.md when the model says it is done, and sends failures back. */
	enabled: boolean;
	/** Most failure rounds sent back to the model per prompt. */
	maxRounds: number;
	/** Timeout in seconds for each check. */
	timeout: number;
	/** Most of the window a failure message may use. The full output is saved to a file. */
	outputFraction: number;
	/** When the model stops with plan steps not done, remind it once per prompt. */
	planNudge: boolean;
	/**
	 * Run the checks once before the model's first edit in a prompt, and send back only failures
	 * that its change added. Off sends back any failure.
	 */
	baseline: boolean;
}

export interface RepairSettings {
	enabled: boolean;
	/** Warn when an edit's new text repeats the lines right next to it. */
	duplicateCheck: boolean;
	/** Parse JSON, JavaScript, TypeScript and Python files after edit and write. */
	syntaxCheck: boolean;
	/** Undo an edit or write that leaves a file with a syntax error it did not have before. */
	revertBrokenEdits: boolean;
	/** Add hints to tool errors: wrong tool names, bad arguments, edit text not found. */
	hints: boolean;
	/** Fix an edit whose old text differs from the file only in indentation or trailing spaces. */
	fixIndentation: boolean;
	/** Times per prompt to continue after a reply cut off at the output limit with no tool call (0: off). */
	lengthRecovery: number;
}

export interface LoopGuardSettings {
	enabled: boolean;
	/** The run stops at the Nth identical call (same tool and arguments) in a row. */
	stopAt: number;
}

export interface MaskingSettings {
	enabled: boolean;
	/**
	 * What starts a batch. "fill": the context passing `startFraction` of the window; the batch
	 * masks enough old turns to bring it down to `targetFraction`. "turns": every `batchTurns`
	 * turns once more than `keepTurns` turns exist. Each batch makes the server reprocess most of
	 * the prompt, so "fill" batches rarely and only when the space is needed.
	 */
	trigger: "fill" | "turns";
	/** Fill trigger: start a batch once the context passes this fraction of the window. */
	startFraction: number;
	/** Fill trigger: a batch masks old turns until the context is estimated below this fraction. */
	targetFraction: number;
	/** Drop the thinking of masked turns too. Thinking is usually most of the history. */
	stripThinking: boolean;
	/** Tool output from this many most recent turns stays whole. A model can override it. */
	keepTurns: number;
	/** Turns trigger: older turns are masked this many at a time. */
	batchTurns: number;
	/** Outputs shorter than this many characters are never masked. */
	minChars: number;
}

/** Where Saved outputs go. Caps, Masking, the Handoff and the Completion gate all save here. */
export interface OutputSettings {
	/** Folder for Saved outputs, one subfolder per session. */
	dir: string;
	/** Session folders older than this many days are deleted at session start. 0 keeps everything. */
	retentionDays: number;
}

export interface AnchorSettings {
	/**
	 * Adds the tail anchor (task, plan, unread ranges) after the newest tool result. It stays in
	 * place on later requests, so it is cached like the rest of the prompt.
	 */
	enabled: boolean;
	/** Add an anchor only once the context passes this fraction of the window. 0: from the start. */
	minFill: number;
	/** Add a new anchor when its text changes, or when this many turns passed since the last one. */
	refreshTurns: number;
	/** Most characters of the task the anchor repeats. 0: as many as the anchor budget allows. */
	taskChars: number;
	/** Most of the context window the anchor may use. */
	maxFraction: number;
	/** Registers the `plan` tool the model uses to keep the anchor's plan. */
	planTool: boolean;
}

export interface CapSettings {
	enabled: boolean;
	/** Most of the context window one tool result may use. The rest is saved to a file. */
	toolOutputFraction: number;
	/** Most of the context window project instruction files (AGENTS.md and the like) may use together. */
	contextFilesFraction: number;
}

export interface ThinkingSettings {
	/**
	 * Most thinking tokens per reply, sent as `field` in each request. 0 sends nothing. The server
	 * must support the field (llama.cpp: `thinking_budget_tokens`); unknown fields are ignored.
	 * A model's `thinkingBudget` overrides it.
	 */
	budget: number;
	/** Request field that carries the budget. */
	field: string;
}

/** Settings that depend on the active model, keyed by model id under `models`. */
export interface ModelSettings {
	/** Overrides thinking.budget for this model. */
	thinkingBudget?: number;
	/** Overrides the context window reported by pi's models.json. */
	contextWindow?: number;
	/** Overrides masking.keepTurns for this model. */
	keepTurns?: number;
}

export interface Settings {
	telemetry: TelemetrySettings;
	tools: ToolSettings;
	masking: MaskingSettings;
	outputs: OutputSettings;
	anchor: AnchorSettings;
	caps: CapSettings;
	handoff: HandoffSettings;
	gate: GateSettings;
	repair: RepairSettings;
	loopGuard: LoopGuardSettings;
	thinking: ThinkingSettings;
	/** Defaults applied to every model. */
	modelDefaults: ModelSettings;
	/** Per-model overrides, keyed by model id (for example "qwen3.5-9b"). */
	models: Record<string, ModelSettings>;
}

/** The default settings, with everything featherweight writes kept under `dataDir`. */
export const defaultSettings = (dataDir: string = DATA_DIR): Settings => ({
	telemetry: {
		enabled: true,
		dir: join(dataDir, "telemetry"),
		retentionDays: 30,
	},
	tools: {
		enabled: true,
		allow: ["read", "bash", "edit", "write", "grep", "find", "ls", "tool_search", PLAN_TOOL_NAME],
		maxLoad: 3,
		maxResults: 6,
		minRelativeScore: 0.25,
		idleTurns: 10,
		moveHints: true,
	},
	handoff: {
		enabled: true,
		threshold: 0.75,
		noteFraction: 0.1,
		keptFraction: 0.1,
		maxPerPrompt: 3,
	},
	gate: {
		enabled: true,
		maxRounds: 3,
		timeout: 300,
		outputFraction: 0.05,
		planNudge: true,
		baseline: true,
	},
	repair: {
		enabled: true,
		duplicateCheck: true,
		syntaxCheck: true,
		revertBrokenEdits: true,
		hints: true,
		fixIndentation: true,
		lengthRecovery: 2,
	},
	loopGuard: {
		enabled: true,
		stopAt: 8,
	},
	masking: {
		enabled: true,
		trigger: "fill",
		startFraction: 0.5,
		targetFraction: 0.3,
		stripThinking: true,
		keepTurns: 10,
		batchTurns: 5,
		minChars: 300,
	},
	outputs: {
		dir: join(dataDir, "outputs"),
		retentionDays: 30,
	},
	anchor: {
		enabled: true,
		minFill: 0.4,
		refreshTurns: 8,
		taskChars: 1500,
		maxFraction: 0.05,
		planTool: true,
	},
	caps: {
		enabled: true,
		toolOutputFraction: 0.15,
		contextFilesFraction: 0.03,
	},
	thinking: {
		budget: 0,
		field: "thinking_budget_tokens",
	},
	modelDefaults: {},
	models: {},
});

export const DEFAULT_SETTINGS: Settings = defaultSettings();

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Recursively merges `override` onto `base`. Arrays and primitives in `override` replace. */
export function mergeSettings<T>(base: T, override: DeepPartial<T> | undefined): T {
	if (!isPlainObject(override)) return base;
	const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
	for (const [key, value] of Object.entries(override)) {
		if (value === undefined) continue;
		const current = out[key];
		out[key] = isPlainObject(current) && isPlainObject(value) ? mergeSettings(current, value) : value;
	}
	return out as T;
}

/** Expands a leading `~` to the user's home directory. */
export function expandHome(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
	return path;
}

/** `caps.fileMap` is gone; a settings file that still sets it is read as if it did not. */
function withoutFileMap(parsed: DeepPartial<Settings>): DeepPartial<Settings> {
	if (!isPlainObject(parsed) || !isPlainObject(parsed.caps) || !("fileMap" in parsed.caps)) return parsed;
	const { fileMap: _gone, ...caps } = parsed.caps as Record<string, unknown>;
	return { ...parsed, caps } as DeepPartial<Settings>;
}

/**
 * The `outputs` block used to be two keys of `masking`. A settings file that still sets
 * `masking.outputsDir` or `masking.retentionDays` keeps working; the `outputs` keys win.
 */
function withLegacyOutputs(parsed: DeepPartial<Settings>): DeepPartial<Settings> {
	parsed = withoutFileMap(parsed);
	if (!isPlainObject(parsed) || !isPlainObject(parsed.masking)) return parsed;
	const { outputsDir, retentionDays, ...masking } = parsed.masking as Record<string, unknown>;
	const legacy: Record<string, unknown> = {};
	if (typeof outputsDir === "string") legacy.dir = outputsDir;
	if (typeof retentionDays === "number") legacy.retentionDays = retentionDays;
	const outputs = isPlainObject(parsed.outputs) ? parsed.outputs : {};
	return { ...parsed, masking, outputs: { ...legacy, ...outputs } } as DeepPartial<Settings>;
}

/** Reads the user's settings file and merges it over the defaults. A missing or invalid file uses defaults. */
export function loadSettings(file: string = SETTINGS_FILE): { settings: Settings; error?: string } {
	if (!existsSync(file)) return { settings: DEFAULT_SETTINGS };
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as DeepPartial<Settings>;
		const settings = mergeSettings(DEFAULT_SETTINGS, withLegacyOutputs(parsed));
		return {
			settings: {
				...settings,
				telemetry: { ...settings.telemetry, dir: expandHome(settings.telemetry.dir) },
				outputs: { ...settings.outputs, dir: expandHome(settings.outputs.dir) },
			},
		};
	} catch (err) {
		return { settings: DEFAULT_SETTINGS, error: `Could not read ${file}: ${(err as Error).message}` };
	}
}

/** Resolves the settings for one model: defaults, then that model's overrides. */
export function settingsForModel(settings: Settings, modelId: string | undefined): ModelSettings {
	const specific = modelId ? settings.models[modelId] : undefined;
	return mergeSettings(settings.modelDefaults, specific);
}

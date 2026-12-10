import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

/** Settings that depend on the active model, keyed by model id under `models`. */
export interface ModelSettings {
	/** Overrides the context window reported by pi's models.json. */
	contextWindow?: number;
}

export interface Settings {
	telemetry: TelemetrySettings;
	/** Defaults applied to every model. */
	modelDefaults: ModelSettings;
	/** Per-model overrides, keyed by model id (for example "qwen3.5-9b"). */
	models: Record<string, ModelSettings>;
}

export const DEFAULT_SETTINGS: Settings = {
	telemetry: {
		enabled: true,
		dir: join(DATA_DIR, "telemetry"),
		retentionDays: 30,
	},
	modelDefaults: {},
	models: {},
};

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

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

/** Reads the user's settings file and merges it over the defaults. A missing or invalid file uses defaults. */
export function loadSettings(file: string = SETTINGS_FILE): { settings: Settings; error?: string } {
	if (!existsSync(file)) return { settings: DEFAULT_SETTINGS };
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as DeepPartial<Settings>;
		const settings = mergeSettings(DEFAULT_SETTINGS, parsed);
		return {
			settings: {
				...settings,
				telemetry: { ...settings.telemetry, dir: expandHome(settings.telemetry.dir) },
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

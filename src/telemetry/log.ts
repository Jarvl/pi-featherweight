import { appendFile, mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { FeatureRecord } from "../events.ts";
import type { MalformedKind } from "./malformed.ts";
import type { SlotSizes } from "./slots.ts";

/** One model request and its response. */
export interface CallRecord {
	t: string;
	ev: "call";
	session: string;
	model: string;
	/** The Window the features used for this call. */
	window?: number;
	/** True when neither the settings nor pi declared a Window, so `window` is the default. */
	window_default?: boolean;
	slots: SlotSizes;
	/** The prompt estimated at 4 characters per token, to compare with `prompt`. */
	est?: number;
	prompt: number;
	cached: number;
	out: number;
	reasoning?: number;
	/** Prompt processing time in ms (llama.cpp timings when available). */
	pp_ms?: number;
	/** Generation tokens per second. */
	tps?: number;
	/** Wall-clock ms from request start to message end. */
	wall_ms?: number;
	stop?: string;
}

/** One finalized tool call. */
export interface ToolRecord {
	t: string;
	ev: "tool";
	session: string;
	tool: string;
	source: string;
	ok: boolean;
	ms?: number;
	/** Size of the result text in characters. */
	out_chars: number;
	/** Tools a catalog search loaded. */
	loaded?: string[];
	/** Set when the call was malformed: a tool that does not exist, or arguments the tool rejects. */
	malformed?: MalformedKind;
}

/** The tools declared to the model, logged at session start and whenever the set changes. */
export interface ToolsetRecord {
	t: string;
	ev: "toolset";
	session: string;
	/** Each declared tool with its estimated schema tokens and source package. */
	tools: { name: string; tokens: number; source: string }[];
}

/** Session-level events: start, compaction, and so on. */
export interface SessionRecord {
	t: string;
	ev: "session";
	session: string;
	kind: string;
	detail?: Record<string, unknown>;
}

/** The features' records are their facts plus a stamp; the shared events module defines them. */
export type MaskRecord = FeatureRecord<"mask">;
export type UnloadRecord = FeatureRecord<"unload">;
export type CapRecord = FeatureRecord<"cap">;
export type HandoffRecord = FeatureRecord<"handoff">;
export type GateRecord = FeatureRecord<"gate">;
export type RepairRecord = FeatureRecord<"repair">;

export type TelemetryRecord = CallRecord | ToolRecord | SessionRecord | ToolsetRecord | FeatureRecord;

const FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function fileForDate(dir: string, date: Date): string {
	return join(dir, `${date.toISOString().slice(0, 10)}.jsonl`);
}

/** Appends records to one JSONL file per UTC day. Writes are serialized so lines never interleave. */
export class TelemetryLog {
	private queue: Promise<void> = Promise.resolve();
	private dirReady = false;

	readonly dir: string;
	private readonly onError: (err: Error) => void;

	// Fields are assigned by hand so Node can run this file with its types stripped (the digest script).
	constructor(dir: string, onError: (err: Error) => void = () => {}) {
		this.dir = dir;
		this.onError = onError;
	}

	append(record: TelemetryRecord): Promise<void> {
		this.queue = this.queue
			.then(async () => {
				if (!this.dirReady) {
					await mkdir(this.dir, { recursive: true });
					this.dirReady = true;
				}
				await appendFile(fileForDate(this.dir, new Date(record.t)), `${JSON.stringify(record)}\n`, "utf8");
			})
			.catch((err: Error) => this.onError(err));
		return this.queue;
	}

	/** Waits for pending writes. */
	flush(): Promise<void> {
		return this.queue;
	}

	/** Deletes daily files older than `days`. Returns how many were removed. */
	async prune(days: number, now: Date = new Date()): Promise<number> {
		if (days <= 0) return 0;
		const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
		let removed = 0;
		for (const name of await this.listFiles()) {
			const day = FILE_PATTERN.exec(name)?.[1];
			if (day && day < cutoff) {
				await unlink(join(this.dir, name));
				removed++;
			}
		}
		return removed;
	}

	/** Reads records from the newest `days` daily files, oldest first. Bad lines are skipped. */
	async readRecent(days: number): Promise<TelemetryRecord[]> {
		const files = (await this.listFiles()).filter((n) => FILE_PATTERN.test(n)).sort();
		const records: TelemetryRecord[] = [];
		for (const name of files.slice(-days)) {
			const text = await readFile(join(this.dir, name), "utf8");
			for (const line of text.split("\n")) {
				if (!line.trim()) continue;
				try {
					records.push(JSON.parse(line) as TelemetryRecord);
				} catch {
					// A partial line from a crash; ignore it.
				}
			}
		}
		return records;
	}

	/** Reads every record in the directory, oldest first. */
	readAll(): Promise<TelemetryRecord[]> {
		return this.readRecent(Number.POSITIVE_INFINITY);
	}

	private async listFiles(): Promise<string[]> {
		try {
			return await readdir(this.dir);
		} catch {
			return [];
		}
	}
}

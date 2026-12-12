import { appendFile, mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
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

/** A masking batch took effect. */
export interface MaskRecord {
	t: string;
	ev: "mask";
	session: string;
	/** Tool output from assistant turns before this index is hidden. */
	boundary: number;
	/** Outputs hidden in total (this batch and earlier ones still in context). */
	hidden: number;
	/** Estimated tokens removed from each request by masking. */
	saved: number;
	/** Estimated tokens of thinking dropped from masked turns (included in `saved`). */
	thinking?: number;
	/** What started the batch. */
	reason?: "fill" | "turns";
}

/** Tools unloaded after sitting idle. */
export interface UnloadRecord {
	t: string;
	ev: "unload";
	session: string;
	tools: string[];
}

export interface CapRecord {
	t: string;
	ev: "cap";
	session: string;
	tool: string;
	/** Estimated tokens before and after the cap. */
	from: number;
	to: number;
	/** True when from/to are llama.cpp's real counts rather than an estimate from characters. */
	counted?: boolean;
}

/** A handoff note replaced old turns. */
export interface HandoffRecord {
	t: string;
	ev: "handoff";
	session: string;
	reason: string;
	/** Tokens of the note, and of the context it replaced. */
	note: number;
	before: number;
	/** False when the model failed and only the harness parts were written. */
	model: boolean;
}

/** The completion gate ran. */
export interface GateRecord {
	t: string;
	ev: "gate";
	session: string;
	result: "pass" | "fail" | "gave_up" | "plan" | "cannot_start" | "baseline" | "preexisting";
	check?: string;
	round: number;
	ms: number;
}

/** A repair or loop-guard action. */
export interface RepairRecord {
	t: string;
	ev: "repair";
	session: string;
	kind: string;
	tool: string;
}

export type TelemetryRecord =
	| CallRecord
	| ToolRecord
	| SessionRecord
	| ToolsetRecord
	| MaskRecord
	| UnloadRecord
	| CapRecord
	| HandoffRecord
	| GateRecord
	| RepairRecord;

const FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function fileForDate(dir: string, date: Date): string {
	return join(dir, `${date.toISOString().slice(0, 10)}.jsonl`);
}

/** Appends records to one JSONL file per UTC day. Writes are serialized so lines never interleave. */
export class TelemetryLog {
	private queue: Promise<void> = Promise.resolve();
	private dirReady = false;

	constructor(
		readonly dir: string,
		private readonly onError: (err: Error) => void = () => {},
	) {}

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

	private async listFiles(): Promise<string[]> {
		try {
			return await readdir(this.dir);
		} catch {
			return [];
		}
	}
}

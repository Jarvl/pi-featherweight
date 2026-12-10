/**
 * Reads llama.cpp's `timings` block from a raw provider stream event.
 *
 * llama-server adds a `timings` object to the final chunk of an
 * OpenAI-compatible streaming response. Other providers do not, in which case
 * this returns undefined and the caller falls back to wall-clock timing.
 */

export interface LlamaTimings {
	/** Prompt tokens processed for this request (excludes cached tokens). */
	promptTokens?: number;
	/** Milliseconds spent processing the prompt. */
	promptMs?: number;
	/** Prompt tokens served from the KV cache. */
	cachedTokens?: number;
	/** Generated tokens. */
	predictedTokens?: number;
	/** Generation speed in tokens per second. */
	tokensPerSecond?: number;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function extractTimings(data: unknown): LlamaTimings | undefined {
	if (!data || typeof data !== "object") return undefined;
	const timings = (data as Record<string, unknown>).timings;
	if (!timings || typeof timings !== "object") return undefined;
	const t = timings as Record<string, unknown>;
	const result: LlamaTimings = {
		promptTokens: num(t.prompt_n),
		promptMs: num(t.prompt_ms),
		cachedTokens: num(t.cache_n),
		predictedTokens: num(t.predicted_n),
		tokensPerSecond: num(t.predicted_per_second),
	};
	return Object.values(result).some((v) => v !== undefined) ? result : undefined;
}

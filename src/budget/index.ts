/**
 * The token Budget for the active model. One place resolves the Window, turns a fraction of it
 * into a Budget, estimates tokens from characters, and counts text with llama.cpp's `/tokenize`.
 *
 * The estimate has one rounding rule: characters to tokens rounds up, tokens to characters
 * rounds down, so an estimated part never exceeds its Budget.
 */

import { type Settings, settingsForModel } from "../settings.ts";
import { type CountTokens, type RequestAuth, type TokenModel, tokenCounter } from "./tokenize.ts";

export type { CountTokens, RequestAuth, TokenModel } from "./tokenize.ts";

/** The Window when neither the settings nor pi declare one for the model. */
export const DEFAULT_WINDOW = 32768;

/** The estimate used where text is not counted. */
export const CHARS_PER_TOKEN = 4;

/** Estimated tokens in `chars` characters, rounded up. */
export const tokensForChars = (chars: number) => Math.ceil(Math.max(0, chars) / CHARS_PER_TOKEN);

/** Estimated characters that fit in `tokens` tokens, rounded down. */
export const charsForTokens = (tokens: number) => Math.max(0, Math.floor(tokens * CHARS_PER_TOKEN));

/** Builds the token counter for a model; tests replace it. */
export type MakeCounter = (
	model: TokenModel | undefined,
	auth: () => Promise<RequestAuth | undefined>,
) => CountTokens;

/** The part of pi's extension context the Budget reads. */
export interface BudgetContext {
	model?: (TokenModel & { contextWindow?: number }) | undefined;
	modelRegistry?: {
		getApiKeyAndHeaders(
			model: never,
		): Promise<
			| { ok: true; apiKey?: string; headers?: Record<string, string | null | undefined>; baseUrl?: string }
			| { ok: false }
		>;
	};
}

export interface TokenBudget {
	/** The active model's Window in tokens. */
	window: number;
	/** Where the Window came from: the settings, pi's model entry, or the default. */
	windowSource: "settings" | "model" | "default";
	/** The Budget for a fraction of the Window, in whole tokens. */
	tokens(fraction: number): number;
	/** That Budget in estimated characters. */
	chars(fraction: number): number;
	/** Real tokens in `text`, or undefined when counting fails. */
	count: CountTokens;
	/** Real tokens in `text`, or the estimate when counting fails. */
	countOrEstimate(text: string): Promise<number>;
}

/** The Budget for the model in `ctx`. */
export function tokenBudget(
	settings: Settings,
	ctx: BudgetContext,
	opts: { counter?: MakeCounter } = {},
): TokenBudget {
	const model = ctx.model;
	const fromSettings = settingsForModel(settings, model?.id).contextWindow;
	const window = fromSettings ?? model?.contextWindow ?? DEFAULT_WINDOW;
	const windowSource =
		fromSettings !== undefined ? "settings" : model?.contextWindow !== undefined ? "model" : "default";
	const tokens = (fraction: number) => Math.max(0, Math.floor(window * fraction));

	// Use the same API key and headers pi sends with chat requests to this model.
	const auth = async (): Promise<RequestAuth | undefined> => {
		if (!model || !ctx.modelRegistry) return undefined;
		const r = await ctx.modelRegistry.getApiKeyAndHeaders(model as never);
		return r.ok ? { apiKey: r.apiKey, headers: r.headers, baseUrl: r.baseUrl } : undefined;
	};
	// Built on first use, so a caller that only needs the Window makes no counter.
	let counter: CountTokens | undefined;
	const count: CountTokens = async (text) => {
		counter ??= (opts.counter ?? ((m, a) => tokenCounter(m, { auth: a })))(model, auth);
		try {
			return await counter(text);
		} catch {
			return undefined;
		}
	};

	return {
		window,
		windowSource,
		tokens,
		chars: (fraction) => charsForTokens(tokens(fraction)),
		count,
		countOrEstimate: async (text) => (await count(text)) ?? tokensForChars(text.length),
	};
}

/**
 * Exact token counts from llama.cpp's `/tokenize` endpoint, for the model in use. In router mode
 * llama-server forwards the request to the model named in the body. Any failure returns
 * undefined, and callers fall back to 4 characters per token.
 */

export interface TokenModel {
	id?: string;
	baseUrl?: string;
}

/** The provider's request auth, as pi resolves it for chat requests. Never logged. */
export interface RequestAuth {
	apiKey?: string;
	headers?: Record<string, string | null | undefined>;
	baseUrl?: string;
}

export type CountTokens = (text: string) => Promise<number | undefined>;

/** The server root for a model's OpenAI-style base URL (`http://host:port/v1` → `http://host:port`). */
export function serverRoot(baseUrl: string): string {
	return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** After a failure, skip the server for this long so a missing endpoint costs one timeout. */
const RETRY_AFTER_MS = 5 * 60 * 1000;

export function tokenCounter(
	model: TokenModel | undefined,
	opts: {
		timeoutMs?: number;
		fetchImpl?: typeof fetch;
		failures?: Map<string, number>;
		/** Resolves the provider's API key and headers, so a server that requires a key accepts the call. */
		auth?: () => Promise<RequestAuth | undefined>;
	} = {},
): CountTokens {
	const fetchImpl = opts.fetchImpl ?? fetch;
	const failures = opts.failures ?? sharedFailures;
	const timeoutMs = opts.timeoutMs ?? 3000;
	return async (text) => {
		let auth: RequestAuth | undefined;
		try {
			auth = await opts.auth?.();
		} catch {
			auth = undefined;
		}
		const baseUrl = auth?.baseUrl ?? model?.baseUrl;
		if (!baseUrl) return undefined;
		const root = serverRoot(baseUrl);
		const failedAt = failures.get(root);
		if (failedAt !== undefined && Date.now() - failedAt < RETRY_AFTER_MS) return undefined;
		const headers: Record<string, string> = { "content-type": "application/json" };
		for (const [k, v] of Object.entries(auth?.headers ?? {})) if (typeof v === "string") headers[k] = v;
		if (auth?.apiKey) headers.authorization = `Bearer ${auth.apiKey}`;
		try {
			const res = await fetchImpl(`${root}/tokenize`, {
				method: "POST",
				headers,
				body: JSON.stringify({ model: model?.id, content: text, add_special: false }),
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const tokens = ((await res.json()) as { tokens?: unknown }).tokens;
			if (!Array.isArray(tokens)) throw new Error("no tokens in response");
			failures.delete(root);
			return tokens.length;
		} catch {
			failures.set(root, Date.now());
			return undefined;
		}
	};
}

const sharedFailures = new Map<string, number>();

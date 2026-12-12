import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Handler = (event: unknown, ctx: unknown) => unknown;

export interface FakeTool {
	name: string;
	description?: string;
	parameters?: unknown;
	exposure?: "direct" | "model-only" | "codemode" | "deferred" | "hidden";
	sourceInfo?: { source: string };
	namespace?: { name: string; description?: string };
	defaultActive?: boolean;
	promptGuidelines?: string[];
	execute?: (id: string, params: unknown) => Promise<unknown>;
}

/**
 * A minimal stand-in for pi's ExtensionAPI. It records handlers so tests can fire events, and
 * keeps a tool registry with an active set that follows pi's rules: registering a `direct` or
 * `model-only` tool activates it, other exposures stay off, hidden tools never activate.
 */
export function fakePi(initial: FakeTool[] = [{ name: "read", sourceInfo: { source: "builtin" } }]) {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const tools = new Map<string, FakeTool>();
	let active: string[] = [];
	let setCalls = 0;

	const register = (tool: FakeTool) => {
		const t = { exposure: "direct" as const, sourceInfo: { source: "builtin" }, ...tool };
		tools.set(t.name, t);
		const autoOn = (t.exposure === "direct" || t.exposure === "model-only") && t.defaultActive !== false;
		if (autoOn && !active.includes(t.name)) active = [...active, t.name];
	};
	for (const t of initial) register(t);

	const api = {
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, options);
		},
		registerTool: register,
		getAllTools() {
			return [...tools.values()].map((t) => ({ parameters: {}, description: "", ...t }));
		},
		getActiveTools() {
			return [...active];
		},
		setActiveTools(names: string[]) {
			setCalls++;
			active = names.filter((n) => tools.has(n) && tools.get(n)?.exposure !== "hidden");
		},
	};
	const emit = async (name: string, event: unknown, ctx: unknown = {}) => {
		for (const h of handlers.get(name) ?? []) await h(event, ctx);
	};
	/**
	 * Builds a Request from `messages` as pi does: through the one `context` handler. Returns what
	 * the model would be sent, which is `messages` itself when the handler changes nothing.
	 */
	const request = async <M>(messages: M[], ctx: unknown = {}): Promise<M[]> => {
		const all = handlers.get("context") ?? [];
		if (all.length !== 1) throw new Error(`expected one context handler, found ${all.length}`);
		const r = (await all[0]?.({ type: "context", messages }, ctx)) as { messages?: M[] } | undefined;
		return r?.messages ?? messages;
	};
	return {
		api: api as unknown as ExtensionAPI,
		emit,
		request,
		commands,
		handlers,
		tools,
		register,
		active: () => [...active],
		setCalls: () => setCalls,
	};
}

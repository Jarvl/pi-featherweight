/**
 * Tool allowlist and catalog.
 *
 * - The allowlist is the only set of tools declared to the model. Everything else that is
 *   registered (community package tools, MCP tools) stays off.
 * - `tool_search` replaces pi's built-in search tool. It searches every tool that is off,
 *   including community tools the allowlist turned off, and loads the best few matches for the
 *   rest of the session. Keeping pi's name means pi's MCP support still turns it on for servers
 *   with `deferred` exposure.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { EventBus } from "../events.ts";
import { contextTokens } from "../fill.ts";
import { maskBoundary } from "../masking/mask.ts";
import { keepTurnsFor, MaskState } from "../masking/state.ts";
import type { Settings } from "../settings.ts";
import { turnCount } from "../transcript.ts";
import {
	CATALOG_TOOL_NAME,
	desiredActive,
	firstLine,
	isAllowed,
	searchable,
	searchDocument,
	signature,
} from "./catalog.ts";
import { rankTools } from "./rank.ts";

export const CATALOG_DESCRIPTION =
	"Find and load tools that are not loaded yet, such as MCP server tools and tools from installed packages. " +
	"Search by what you want to do, or by exact tool name. Loaded tools can be called from your next message.";

const sameSet = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && a.every((x) => b.includes(x));

export function registerTools(
	pi: ExtensionAPI,
	settings: Settings,
	bus?: EventBus,
	mask: MaskState = new MaskState(),
): void {
	const cfg = settings.tools;
	if (!cfg.enabled) return;

	/** Tools the catalog loaded in this session. They stay on until they go idle or the session ends. */
	const loaded = new Set<string>();
	/** Assistant turns in the context of the latest request. */
	let turns = 0;
	/** The turn (as counted in `turns`) each loaded tool was loaded or last called. */
	const lastUsed = new Map<string, number>();
	/** Prompt snippets kept out of the system prompt, shown in the tool_search result instead. */
	const snippets = new Map<string, string>();

	const apply = () => {
		const want = desiredActive(pi.getAllTools(), cfg.allow, loaded);
		if (!sameSet(pi.getActiveTools(), want)) pi.setActiveTools(want);
	};

	pi.registerTool({
		name: CATALOG_TOOL_NAME,
		label: CATALOG_TOOL_NAME,
		description: CATALOG_DESCRIPTION,
		promptSnippet: "Find and load tools that are not loaded yet",
		parameters: Type.Object({
			query: Type.String({ description: "What you want to do, or a tool name" }),
		}),
		exposure: "model-only",
		// A query can match any tool that is not loaded yet; pi waits for MCP servers to connect.
		reachesTools: () => "all",
		async execute(_id, { query }) {
			if (query.trim() === "") throw new Error("query must not be empty");
			const active = pi.getActiveTools();
			const candidates = searchable(pi.getAllTools(), active);
			const ranked = rankTools(query, candidates.map(searchDocument), cfg.maxResults);
			const byName = new Map(candidates.map((t) => [t.name, t]));
			const cutoff = (ranked[0]?.score ?? 0) * cfg.minRelativeScore;
			const toLoad = ranked
				.filter((m) => m.score >= cutoff)
				.slice(0, Math.max(0, cfg.maxLoad))
				.map((m) => m.name);
			const rest = ranked.map((m) => m.name).filter((name) => !toLoad.includes(name));

			for (const name of toLoad) {
				loaded.add(name);
				lastUsed.set(name, turns);
			}
			if (toLoad.length > 0) pi.setActiveTools([...active, ...toLoad]);

			const line = (name: string) => {
				const tool = byName.get(name);
				return tool ? `- ${signature(tool)}: ${firstLine(tool.description)}` : `- ${name}`;
			};
			let text: string;
			if (ranked.length === 0) {
				text = "No matching tools found.";
			} else {
				text = `Loaded ${toLoad.length} tool${toLoad.length === 1 ? "" : "s"}, usable from your next message:\n${toLoad.map(line).join("\n")}`;
				// Their prompt guidelines are kept out of the system prompt, so they come here, once.
				if (cfg.moveHints) {
					const all = new Map(pi.getAllTools().map((t) => [t.name, t]));
					const hints = toolHints(
						toLoad.map((n) => all.get(n)).filter((t) => t !== undefined),
						snippets,
					);
					if (hints) text += `\n${hints}`;
				}
				if (rest.length > 0) {
					text += `\nOther matches, not loaded (search the exact name to load one):\n${rest.map(line).join("\n")}`;
				}
			}
			return { content: [{ type: "text", text }], details: { loaded: toLoad, matches: rest } };
		},
	});

	pi.on("session_start", (event) => {
		loaded.clear();
		lastUsed.clear();
		turns = 0;
		if (event.reason !== "startup" && event.reason !== "new") {
			// Resume, fork and reload keep tools loaded earlier on this branch. Only codemode and
			// deferred tools can be active without being loaded, so only those are carried over.
			const active = new Set(pi.getActiveTools());
			for (const tool of pi.getAllTools()) {
				if ((tool.exposure === "codemode" || tool.exposure === "deferred") && active.has(tool.name)) {
					loaded.add(tool.name);
				}
			}
		}
		apply();
	});

	// Packages and MCP servers can register or re-enable tools after startup, so check again
	// before each run and each turn. This changes the declared set only when something drifted.
	pi.on("before_agent_start", (event) => {
		apply();
		// Tools outside the allowlist add nothing to the system prompt, even once loaded, so the
		// prompt (and llama's cache of it) stays the same all session. An empty snippet and no
		// guidelines here override pi's own for the whole run, turns included.
		if (cfg.moveHints && event.systemPromptOptions)
			stripHints(event.systemPromptOptions, pi.getAllTools(), cfg.allow, snippets);
		return undefined;
	});
	pi.on("turn_start", () => {
		apply();
	});

	// Idle unloading. Turns are counted from the request context, the same way masking counts them.
	pi.on("context", (event) => {
		const count = turnCount(event.messages);
		// A shorter context means a compaction: restart idle counts from here.
		if (count < turns) for (const name of lastUsed.keys()) lastUsed.set(name, count);
		turns = count;
		// Tools carried over from a resumed session have no record yet.
		for (const name of loaded) if (!lastUsed.has(name)) lastUsed.set(name, count);
		return undefined;
	});

	// A tool can turn on other tools itself (pi-web-access's web_enable does). Keep those on as if
	// tool_search had loaded them, so the next apply() doesn't turn them off again a request later,
	// which would change the declared tools twice. They still unload when idle.
	const activeAtStart = new Map<string, Set<string>>();
	pi.on("tool_execution_start", (event) => {
		activeAtStart.set(event.toolCallId, new Set(pi.getActiveTools()));
	});
	pi.on("tool_execution_end", (event) => {
		if (loaded.has(event.toolName)) lastUsed.set(event.toolName, turns);
		const before = activeAtStart.get(event.toolCallId);
		activeAtStart.delete(event.toolCallId);
		if (!before || event.isError) return;
		const want = new Set(desiredActive(pi.getAllTools(), cfg.allow, loaded));
		const adopted = pi.getActiveTools().filter((name) => !before.has(name) && !want.has(name));
		for (const name of adopted) {
			loaded.add(name);
			lastUsed.set(name, turns);
		}
	});

	// A change to the tool set made in turn_end applies to the next request. Unload there, and only
	// when that request also starts a masking batch, so both changes share one prompt rebuild.
	pi.on("turn_end", (event, ctx) => {
		if (cfg.idleTurns <= 0 || loaded.size === 0) return undefined;
		const next = turns + 1;
		if (settings.masking.enabled && settings.masking.trigger === "fill") {
			// The next request holds this reply and its tool results; ask masking whether it is due.
			const tokens = contextTokens(
				[event?.message, ...(event?.toolResults ?? [])].filter(Boolean) as never[],
			);
			if (!mask.due(settings, ctx.model, next, tokens)) return undefined;
		} else if (settings.masking.enabled) {
			const keep = keepTurnsFor(settings, ctx.model?.id);
			const batch = settings.masking.batchTurns;
			if (maskBoundary(next, keep, batch) <= maskBoundary(turns, keep, batch)) return undefined;
		}
		const idle = [...loaded].filter((name) => next - (lastUsed.get(name) ?? next) >= cfg.idleTurns);
		if (idle.length === 0) return undefined;
		for (const name of idle) {
			loaded.delete(name);
			lastUsed.delete(name);
		}
		apply();
		bus?.emit("unload", { tools: idle, idleTurns: cfg.idleTurns });
		return undefined;
	});
}

/**
 * Clears the prompt snippet and guidelines of every tool outside the allowlist.
 * The cleared snippets are saved in `snippets`, so tool_search can show them on load.
 */
export function stripHints(
	options: { toolSnippets: Record<string, string>; toolGuidelines: Record<string, string[]> },
	tools: readonly { name: string }[],
	allow: readonly string[],
	snippets?: Map<string, string>,
): void {
	for (const { name } of tools) {
		if (isAllowed(name, allow)) continue;
		const snippet = options.toolSnippets[name];
		if (snippet && snippets) snippets.set(name, snippet);
		options.toolSnippets[name] = "";
		options.toolGuidelines[name] = [];
	}
}

/**
 * The prompt snippet and guidelines of loaded tools, for the tool_search result. A snippet
 * that only repeats the tool's description is left out.
 */
export function toolHints(
	tools: readonly { name: string; description?: string; promptGuidelines?: readonly string[] }[],
	snippets: ReadonlyMap<string, string> = new Map(),
): string {
	const parts: string[] = [];
	for (const t of tools) {
		const lines: string[] = [];
		const snippet = snippets.get(t.name)?.trim();
		if (snippet && snippet !== t.description?.trim()) lines.push(snippet);
		for (const g of t.promptGuidelines ?? []) if (g.trim()) lines.push(g.trim());
		if (lines.length) parts.push(`Notes for ${t.name}:\n${lines.map((l) => `- ${l}`).join("\n")}`);
	}
	return parts.join("\n");
}

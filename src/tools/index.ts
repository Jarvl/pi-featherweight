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
import type { Settings } from "../settings.ts";
import {
	CATALOG_TOOL_NAME,
	desiredActive,
	firstLine,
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

export function registerTools(pi: ExtensionAPI, settings: Settings): void {
	const cfg = settings.tools;
	if (!cfg.enabled) return;

	/** Tools the catalog loaded in this session. They stay on until the session ends. */
	const loaded = new Set<string>();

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
			const toLoad = ranked.slice(0, Math.max(0, cfg.maxLoad)).map((m) => m.name);
			const rest = ranked.slice(toLoad.length).map((m) => m.name);

			for (const name of toLoad) loaded.add(name);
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
				if (rest.length > 0) {
					text += `\nOther matches, not loaded (search the exact name to load one):\n${rest.map(line).join("\n")}`;
				}
			}
			return { content: [{ type: "text", text }], details: { loaded: toLoad, matches: rest } };
		},
	});

	pi.on("session_start", (event) => {
		loaded.clear();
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
	pi.on("before_agent_start", () => {
		apply();
		return undefined;
	});
	pi.on("turn_start", () => {
		apply();
	});
}

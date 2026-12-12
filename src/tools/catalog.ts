/**
 * Pure helpers for the allowlist and the catalog: pattern matching, which tools a search can
 * reach, search documents, one-line signatures and schema size estimates.
 */

import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { tokensForChars } from "../budget/index.ts";
import type { SearchDocument } from "./rank.ts";

export const CATALOG_TOOL_NAME = "tool_search";

/** Exact name, or a pattern where `*` matches any characters. */
export function matchesPattern(name: string, pattern: string): boolean {
	if (!pattern.includes("*")) return name === pattern;
	const escaped = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
	return new RegExp(`^${escaped.join(".*")}$`).test(name);
}

export function isAllowed(name: string, allow: readonly string[]): boolean {
	return allow.some((pattern) => matchesPattern(name, pattern));
}

type ToolLike = Pick<ToolInfo, "name" | "description" | "parameters" | "exposure" | "namespace">;

/**
 * The tools that should be declared to the model: allowlisted tools plus tools the catalog
 * loaded this session. `hidden` tools are never declared.
 */
export function desiredActive(
	tools: readonly Pick<ToolLike, "name" | "exposure">[],
	allow: readonly string[],
	loaded: ReadonlySet<string>,
): string[] {
	return tools
		.filter((t) => t.exposure !== "hidden" && (isAllowed(t.name, allow) || loaded.has(t.name)))
		.map((t) => t.name);
}

/**
 * Tools a catalog search can load: anything registered and not yet declared, except hidden
 * tools, orchestration tools (`model-only`, such as codemode) and the search tool itself.
 */
export function searchable(tools: readonly ToolLike[], active: readonly string[]): ToolLike[] {
	const on = new Set(active);
	return tools.filter(
		(t) =>
			!on.has(t.name) &&
			t.name !== CATALOG_TOOL_NAME &&
			(t.exposure === "direct" || t.exposure === "codemode" || t.exposure === "deferred"),
	);
}

type Schema = Record<string, unknown>;

const isObject = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

function schemaText(schema: unknown, parts: string[], depth = 0): void {
	if (!isObject(schema) || depth > 4) return;
	if (typeof schema.description === "string") parts.push(schema.description);
	if (isObject(schema.properties)) {
		for (const [name, prop] of Object.entries(schema.properties)) {
			parts.push(name);
			schemaText(prop, parts, depth + 1);
		}
	}
	schemaText(schema.items, parts, depth + 1);
	for (const key of ["anyOf", "oneOf", "allOf"]) {
		const variants = schema[key];
		if (Array.isArray(variants)) for (const v of variants) schemaText(v, parts, depth + 1);
	}
}

export function searchDocument(tool: ToolLike): SearchDocument {
	const parts = [tool.description ?? ""];
	schemaText(tool.parameters, parts);
	const ns = tool.namespace;
	return {
		name: tool.name,
		text: parts.filter((p) => p.trim()).join(" "),
		namespaceText: ns ? [ns.name, ns.description ?? ""].join(" ") : undefined,
	};
}

/** `name(required, optional?)`, from the top-level schema properties. */
export function signature(tool: Pick<ToolInfo, "name" | "parameters">): string {
	const schema = tool.parameters as unknown;
	if (!isObject(schema) || !isObject(schema.properties)) return `${tool.name}()`;
	const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
	const args = Object.keys(schema.properties).map((k) => (required.has(k) ? k : `${k}?`));
	return `${tool.name}(${args.join(", ")})`;
}

export function firstLine(text: string | undefined, max = 120): string {
	const line = (text ?? "").trim().split(/\r?\n/)[0] ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Rough token cost of declaring a tool: its name, description and schema at about 4 characters a token. */
export function schemaTokens(tool: Pick<ToolInfo, "name" | "description" | "parameters">): number {
	const json = JSON.stringify({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
	});
	return tokensForChars(json.length);
}

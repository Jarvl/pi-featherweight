/** Notes on pi's own errors where no tool ran: the tools that are on for an unknown name (or that a named tool is off), and the right shape for bad arguments. */

import { signature, type ToolInfo } from "../handoff/note.ts";
import { searchable } from "../tools/catalog.ts";

/**
 * The note for a name that matches no tool. It never points at a tool the model did not name, and
 * sends the model to tool_search only for a tool that search can load.
 */
export function unknownToolHint(
	name: string,
	tools: readonly (ToolInfo & { exposure?: string })[],
	active: readonly string[],
): string {
	const off = searchable(tools as Parameters<typeof searchable>[0], active).find((t) => t.name === name);
	if (off)
		return `There is no tool called ${name}. It exists but is off: find it with tool_search and load it, then call ${signature(off)}.`;
	return `There is no tool called ${name}. Use one of: ${active.join(", ")}.`;
}

type Schema = {
	type?: string | string[];
	properties?: Record<string, Schema>;
	required?: string[];
	items?: Schema;
	enum?: unknown[];
	const?: unknown;
	anyOf?: Schema[];
	oneOf?: Schema[];
};

/** A placeholder value for a JSON schema, using only required properties. */
export function exampleFor(schema: Schema | undefined, depth = 0): unknown {
	if (!schema || depth > 4) return "...";
	if (schema.const !== undefined) return schema.const;
	if (schema.enum?.length) return schema.enum[0];
	const alt = schema.anyOf?.[0] ?? schema.oneOf?.[0];
	if (alt) return exampleFor(alt, depth + 1);
	const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
	if (type === "object" || schema.properties) {
		const out: Record<string, unknown> = {};
		const required = new Set(schema.required ?? []);
		for (const [k, v] of Object.entries(schema.properties ?? {}))
			if (required.has(k)) out[k] = exampleFor(v, depth + 1);
		return out;
	}
	if (type === "array") return [exampleFor(schema.items, depth + 1)];
	if (type === "number" || type === "integer") return 1;
	if (type === "boolean") return true;
	return "...";
}

export function schemaHint(tool: ToolInfo): string {
	const example = JSON.stringify(exampleFor(tool.parameters as Schema));
	return `Correct shape: ${signature(tool)}. Example arguments: ${example}`;
}

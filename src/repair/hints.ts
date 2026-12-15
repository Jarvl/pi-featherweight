/** Notes on pi's own errors where no tool ran: the right tool for a wrong name, and the right shape for bad arguments. */

import { signature, type ToolInfo } from "../handoff/note.ts";
import { PLAN_TOOL_NAME } from "../transcript.ts";

/** Names small models use for pi's built-in tools. */
const ALIASES: Record<string, string> = {
	read_file: "read",
	view: "read",
	view_file: "read",
	open_file: "read",
	cat: "read",
	write_file: "write",
	create_file: "write",
	edit_file: "edit",
	str_replace: "edit",
	str_replace_editor: "edit",
	replace: "edit",
	replace_in_file: "edit",
	apply_patch: "edit",
	run: "bash",
	shell: "bash",
	execute: "bash",
	exec: "bash",
	run_command: "bash",
	run_shell: "bash",
	run_terminal_cmd: "bash",
	terminal: "bash",
	execute_command: "bash",
	search: "grep",
	grep_search: "grep",
	search_files: "grep",
	ripgrep: "grep",
	glob: "find",
	find_files: "find",
	file_search: "find",
	list_files: "ls",
	list_dir: "ls",
	list_directory: "ls",
	update_plan: PLAN_TOOL_NAME,
	todo_write: PLAN_TOOL_NAME,
	todowrite: PLAN_TOOL_NAME,
};

function distance(a: string, b: string): number {
	const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		let prev = dp[0] as number;
		dp[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const tmp = dp[j] as number;
			dp[j] = Math.min(
				(dp[j] as number) + 1,
				(dp[j - 1] as number) + 1,
				prev + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
			prev = tmp;
		}
	}
	return dp[b.length] as number;
}

/** The tool the model probably meant, from a known alias or a close spelling. */
export function closestTool(name: string, tools: readonly ToolInfo[]): ToolInfo | undefined {
	const key = name.toLowerCase();
	const byName = new Map(tools.map((t) => [t.name.toLowerCase(), t]));
	const alias = ALIASES[key];
	if (alias && byName.has(alias)) return byName.get(alias);
	let best: ToolInfo | undefined;
	let bestD = Number.POSITIVE_INFINITY;
	for (const t of tools) {
		const d = distance(key, t.name.toLowerCase());
		if (d < bestD) {
			best = t;
			bestD = d;
		}
	}
	return best && bestD <= Math.max(2, Math.floor(key.length / 4)) ? best : undefined;
}

export function unknownToolHint(name: string, tools: readonly ToolInfo[], active: readonly string[]): string {
	const t = closestTool(name, tools);
	if (!t) return `There is no tool called ${name}. Use one of: ${active.join(", ")}.`;
	if (!active.includes(t.name))
		return `There is no tool called ${name}. Did you mean ${t.name}? It is off: load it with tool_search first, then call ${signature(t)}.`;
	return `There is no tool called ${name}. Did you mean ${t.name}? Call it as ${signature(t)}.`;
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

/**
 * Finds a repo's completion checks: the commands its AGENTS.md lists in a `completion-checks:`
 * block. Nothing is guessed from the repo's other files.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export type CheckKind = "typecheck" | "lint" | "test" | "custom";

export interface Check {
	kind: CheckKind;
	command: string;
}

export interface Detected {
	checks: Check[];
	/** Where the checks came from, for the status line. */
	source: "agents" | "detected" | "off" | "none";
}

function read(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

/**
 * The `completion-checks:` block of an AGENTS.md: `none` on the same line turns the gate off, and
 * `- command` lines that follow list the checks, in order.
 */
export function parseAgentsBlock(text: string): Check[] | "none" | undefined {
	const lines = text.split(/\r?\n/);
	const at = lines.findIndex((l) => /^\s*completion-checks:/i.test(l));
	if (at < 0) return undefined;
	const rest = (lines[at] ?? "").replace(/^\s*completion-checks:/i, "").trim();
	if (/^none\b/i.test(rest)) return "none";
	const checks: Check[] = [];
	for (const line of lines.slice(at + 1)) {
		const m = /^\s*[-*]\s+`?(.+?)`?\s*$/.exec(line);
		if (!m?.[1]) {
			if (line.trim() === "" && checks.length === 0) continue;
			break;
		}
		checks.push({ kind: "custom", command: m[1] });
	}
	return checks;
}

/**
 * The checks for the repo at `dir`: only what its AGENTS.md lists in a `completion-checks:` block.
 * With no block (or `none`), the gate doesn't run. Checks run in the order listed.
 */
export function detectChecks(dir: string): Detected {
	const agents = read(join(dir, "AGENTS.md"));
	const block = agents === undefined ? undefined : parseAgentsBlock(agents);
	if (block === "none") return { checks: [], source: "off" };
	if (block && block.length > 0) return { checks: block, source: "agents" };
	return { checks: [], source: "none" };
}

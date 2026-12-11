/**
 * Finds a repo's completion checks (typecheck, lint, tests) from its own files, or from a
 * `completion-checks:` block in its AGENTS.md.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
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

const ORDER: Record<CheckKind, number> = { typecheck: 0, lint: 1, custom: 1, test: 2 };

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

type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

function packageManager(dir: string): PackageManager {
	if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
	if (existsSync(join(dir, "yarn.lock"))) return "yarn";
	if (existsSync(join(dir, "bun.lockb")) || existsSync(join(dir, "bun.lock"))) return "bun";
	return "npm";
}

function runScript(pm: PackageManager, script: string): string {
	if (pm === "npm") return script === "test" ? "npm test" : `npm run ${script}`;
	if (pm === "yarn") return `yarn ${script}`;
	return `${pm} run ${script}`;
}

const RUNTIMES = new Set(["node", "npm", "npx", "pnpm", "yarn", "bun", "bunx", "deno", "tsx"]);

/**
 * Whether a package.json script's program is there to run: a runtime, or a tool installed in
 * node_modules. A repo whose JavaScript tools were never installed (say, a Python project that
 * keeps a package.json for its browser tests) gets its checks from its other files instead.
 */
function installed(dir: string, script: string): boolean {
	const first = script.trim().split(/\s+/)[0] ?? "";
	const bin = /^(?:\.\/)?node_modules\/\.bin\/(.+)$/.exec(first);
	if (bin) return hasLocalBin(dir, bin[1] as string);
	if (RUNTIMES.has(first) || /[/\\]/.test(first) || first.includes("=")) return true;
	return hasLocalBin(dir, first) || existsSync(join(dir, "node_modules"));
}

function nodeChecks(dir: string): Check[] {
	const text = read(join(dir, "package.json"));
	if (text === undefined) return [];
	let scripts: Record<string, unknown> = {};
	try {
		scripts = (JSON.parse(text) as { scripts?: Record<string, unknown> }).scripts ?? {};
	} catch {
		return [];
	}
	const pm = packageManager(dir);
	const has = (name: string) => typeof scripts[name] === "string" && installed(dir, scripts[name] as string);
	// npm's placeholder test script always fails.
	const placeholder = /no test specified/.test(String(scripts.test ?? ""));
	const checks: Check[] = [];
	if (has("typecheck")) checks.push({ kind: "typecheck", command: runScript(pm, "typecheck") });
	else if (existsSync(join(dir, "tsconfig.json")) && hasLocalBin(dir, "tsc"))
		checks.push({
			kind: "typecheck",
			command: pm === "npm" ? "npx tsc --noEmit" : `${pm} exec tsc --noEmit`,
		});
	if (has("lint")) checks.push({ kind: "lint", command: runScript(pm, "lint") });
	if (has("test") && !placeholder) checks.push({ kind: "test", command: runScript(pm, "test") });
	return checks;
}

function hasLocalBin(dir: string, name: string): boolean {
	const bin = join(dir, "node_modules", ".bin");
	return existsSync(join(bin, name)) || existsSync(join(bin, `${name}.cmd`));
}

function pythonChecks(dir: string): Check[] {
	const text = read(join(dir, "pyproject.toml"));
	if (text === undefined) return [];
	const checks: Check[] = [];
	if (/\[tool\.ruff/.test(text) || /["']ruff\b/.test(text))
		checks.push({ kind: "lint", command: "python -m ruff check" });
	if (/\[tool\.mypy/.test(text)) checks.push({ kind: "typecheck", command: "python -m mypy ." });
	else if (/\[tool\.pyright/.test(text)) checks.push({ kind: "typecheck", command: "pyright" });
	if (/\bpytest\b/.test(text)) checks.push({ kind: "test", command: "python -m pytest -q" });
	return checks;
}

function makeChecks(dir: string): Check[] {
	const text = read(join(dir, "Makefile"));
	if (text === undefined) return [];
	const target = (t: string) => new RegExp(`^${t}\\s*:`, "m").test(text);
	const checks: Check[] = [];
	if (target("check")) checks.push({ kind: "typecheck", command: "make check" });
	if (target("lint")) checks.push({ kind: "lint", command: "make lint" });
	if (target("test")) checks.push({ kind: "test", command: "make test" });
	return checks;
}

function dotnetChecks(dir: string): Check[] {
	let names: string[] = [];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	if (!names.some((n) => n.endsWith(".sln") || n.endsWith(".slnx") || n.endsWith(".csproj"))) return [];
	return [
		{ kind: "typecheck", command: "dotnet build --no-restore" },
		{ kind: "test", command: "dotnet test --no-build" },
	];
}

/** Finds the checks for the repo at `dir`. */
export function detectChecks(dir: string, opts: { tests: boolean }): Detected {
	const agents = read(join(dir, "AGENTS.md"));
	const block = agents === undefined ? undefined : parseAgentsBlock(agents);
	if (block === "none") return { checks: [], source: "off" };
	if (block && block.length > 0) return { checks: block, source: "agents" };

	let checks = nodeChecks(dir);
	if (checks.length === 0) checks = pythonChecks(dir);
	if (checks.length === 0 && existsSync(join(dir, "Cargo.toml")))
		checks = [
			{ kind: "typecheck", command: "cargo check" },
			{ kind: "test", command: "cargo test" },
		];
	if (checks.length === 0 && existsSync(join(dir, "go.mod")))
		checks = [
			{ kind: "lint", command: "go vet ./..." },
			{ kind: "test", command: "go test ./..." },
		];
	if (checks.length === 0) checks = dotnetChecks(dir);
	if (checks.length === 0) checks = makeChecks(dir);
	if (!opts.tests) checks = checks.filter((c) => c.kind !== "test");
	checks.sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
	return { checks, source: checks.length ? "detected" : "none" };
}

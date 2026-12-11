/**
 * Syntax checks for a file's text, with the language's own parser: JSON, JavaScript (node --check),
 * TypeScript (the repo's own `typescript` package) and Python (`ast`). Other languages are skipped.
 */

import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";

export type SyntaxResult = { ok: true } | { ok: false; message: string; line?: number };

/** Checks one file's text. Undefined when the language is not covered or the checker is missing. */
export type SyntaxChecker = (path: string, text: string, cwd: string) => Promise<SyntaxResult | undefined>;

const MAX_CHARS = 1_000_000;

function run(
	cmd: string,
	args: string[],
	input?: string,
): Promise<{ code: number | null; stderr: string; error?: Error }> {
	return new Promise((resolve) => {
		const child = execFile(
			cmd,
			args,
			{ timeout: 10000, windowsHide: true, maxBuffer: 1_000_000 },
			(error, _stdout, stderr) => {
				const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
				resolve({ code, stderr: String(stderr ?? ""), error: error && code === null ? error : undefined });
			},
		);
		if (input !== undefined) {
			child.stdin?.on("error", () => {});
			child.stdin?.end(input);
		}
	});
}

function checkJson(text: string): SyntaxResult {
	try {
		JSON.parse(text);
		return { ok: true };
	} catch (err) {
		const message = (err as Error).message;
		const pos = /position (\d+)/.exec(message)?.[1];
		const line = pos === undefined ? undefined : text.slice(0, Number(pos)).split("\n").length;
		return { ok: false, message, line };
	}
}

async function checkJs(path: string, text: string): Promise<SyntaxResult | undefined> {
	// Checked from a temporary copy, so the repo is never touched and both versions of a file are
	// checked the same way.
	const dir = mkdtempSync(join(tmpdir(), "fw-syntax-"));
	try {
		const file = join(dir, basename(path));
		writeFileSync(file, text, "utf8");
		const r = await run(process.execPath, ["--check", file]);
		if (r.code === 0) return { ok: true };
		if (!/SyntaxError/.test(r.stderr)) return undefined;
		const line = Number(
			new RegExp(`${basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+)`).exec(r.stderr)?.[1],
		);
		const message = /SyntaxError: .*/.exec(r.stderr)?.[0] ?? "SyntaxError";
		return { ok: false, message, line: Number.isFinite(line) && line > 0 ? line : undefined };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

type Ts = {
	transpileModule(
		text: string,
		opts: { fileName: string; reportDiagnostics: boolean; compilerOptions: Record<string, unknown> },
	): { diagnostics?: { start?: number; messageText: unknown }[] };
	flattenDiagnosticMessageText(m: unknown, nl: string): string;
};
const tsByDir = new Map<string, Ts | null>();

function loadTs(cwd: string): Ts | undefined {
	if (!tsByDir.has(cwd)) {
		// The project's own copy first, so its version parses its syntax; then the one installed
		// with this extension, so projects without typescript are still checked.
		let ts: Ts | null = null;
		for (const from of [join(cwd, "noop.js"), import.meta.url]) {
			try {
				ts = createRequire(from)("typescript") as Ts;
				break;
			} catch {
				// Try the next place.
			}
		}
		tsByDir.set(cwd, ts);
	}
	return tsByDir.get(cwd) ?? undefined;
}

function checkTs(path: string, text: string, cwd: string): SyntaxResult | undefined {
	const ts = loadTs(cwd);
	if (!ts) return undefined;
	// transpileModule reports only syntax errors, not type errors.
	const out = ts.transpileModule(text, {
		fileName: basename(path),
		reportDiagnostics: true,
		compilerOptions: { jsx: 1, allowJs: true },
	});
	const d = out.diagnostics?.[0];
	if (!d) return { ok: true };
	const line = d.start === undefined ? undefined : text.slice(0, d.start).split("\n").length;
	return { ok: false, message: ts.flattenDiagnosticMessageText(d.messageText, " "), line };
}

let python: string | null | undefined;

async function checkPython(text: string): Promise<SyntaxResult | undefined> {
	const script = "import ast,sys\nast.parse(sys.stdin.read())";
	const candidates = python === undefined ? ["python3", "python"] : python ? [python] : [];
	for (const cmd of candidates) {
		const r = await run(cmd, ["-c", script], text);
		if (r.error) continue;
		if (r.code !== 0 && !/SyntaxError|IndentationError|TabError/.test(r.stderr)) continue;
		python = cmd;
		if (r.code === 0) return { ok: true };
		const line = Number(
			/line (\d+)/.exec(
				r.stderr
					.split("\n")
					.filter((l) => /File "<unknown>"/.test(l))
					.at(-1) ?? "",
			)?.[1],
		);
		const message = /(SyntaxError|IndentationError|TabError): .*/.exec(r.stderr)?.[0] ?? "SyntaxError";
		return { ok: false, message, line: Number.isFinite(line) && line > 0 ? line : undefined };
	}
	if (python === undefined) python = null;
	return undefined;
}

export const checkSyntax: SyntaxChecker = async (path, text, cwd) => {
	if (text.length > MAX_CHARS) return undefined;
	const ext = extname(path).toLowerCase();
	if (ext === ".json") return checkJson(text);
	if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return checkJs(path, text);
	if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts" || ext === ".jsx")
		return checkTs(path, text, cwd);
	if (ext === ".py") return checkPython(text);
	return undefined;
};

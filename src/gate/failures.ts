/**
 * Names of the individual failures in a check's output (failed tests, type errors, lint
 * findings), so a failure after the model's change can be compared with the same check before
 * it. Line and column numbers and timings are dropped, since an edit shifts them.
 */

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI escapes from check output
export const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** Lines naming one failed test. When a check prints any, only these count. */
const TEST_PATTERNS: RegExp[] = [
	// pytest short summary: "FAILED tests/test_x.py::test_y - AssertionError: ..."
	/^(?:FAILED|ERROR) (\S+::\S+|\S+\.py)/,
	// unittest and django: "FAIL: test_y (app.tests.T)", "ERROR: test_y (app.tests.T)"
	/^(?:FAIL|ERROR): (\S+ \([^)]+\))/,
	// TAP and node --test: "not ok 3 - name"
	/^\s*not ok \d+ - (.+)$/,
	// vitest and jest: " FAIL  test/a.test.ts > suite > name", " × name", "✕ name"; node --test's
	// spec reporter: "✖ name (0.49ms)" (but not its "✖ failing tests:" heading)
	/^\s*(?:FAIL|×|✗|✕|✖)\s+(?!failing tests:$)(.+)$/,
	// go: "--- FAIL: TestX (0.00s)"
	/^\s*--- FAIL: (\S+)/,
	// cargo: "test tests::x ... FAILED"
	/^test (\S+) \.\.\. FAILED/,
];

/** Lines naming one type error or lint finding, for checks that print no test names. */
const FINDING_PATTERNS: RegExp[] = [
	// tsc: "src/a.ts(3,1): error TS2304: Cannot find name 'x'."
	/^(.+?)\(\d+,\d+\): (error TS\d+: .+)$/,
	// file:line[:col]: message (mypy, ruff, eslint compact, gcc, flake8)
	/^(\S+?):\d+(?::\d+)?:? ((?:error|warning)?:? ?.+)$/,
];

const clean = (s: string) =>
	s
		.replace(/\s*\(\d+(?:\.\d+)?\s*m?s\)\s*$/, "")
		.replace(/\s+\d+(?:\.\d+)?\s*m?s$/, "")
		.replace(/\b0x[0-9a-f]+\b/gi, "0x?")
		.trim();

function namesBy(lines: string[], patterns: RegExp[]): string[] {
	const out = new Set<string>();
	for (const line of lines) {
		for (const re of patterns) {
			const m = re.exec(line);
			if (!m) continue;
			const name = clean(m.slice(1).filter(Boolean).join(": "));
			if (name) out.add(name);
			break;
		}
	}
	return [...out];
}

/**
 * The failure names found in a check's output, without duplicates, in order: the failed tests
 * when the output names any, else type errors and lint findings.
 */
export function failureNames(output: string): string[] {
	const lines = output
		.replace(ANSI, "")
		.replace(/\r\n?/g, "\n")
		.split("\n")
		// Long lines (a failed assert printing a whole page) only need their start.
		.map((l) => l.slice(0, 400).trimEnd())
		.filter(Boolean);
	const tests = namesBy(lines, TEST_PATTERNS);
	return tests.length > 0 ? tests : namesBy(lines, FINDING_PATTERNS);
}

export interface Outcome {
	code: number | null;
	timedOut: boolean;
	failures: string[];
	/** The number of failures the output's summary line reports, when it has one. */
	failCount?: number;
}

const COUNT_PATTERNS: RegExp[] = [
	// node --test: "ℹ fail 2", TAP: "# fail 2"
	/^\s*(?:ℹ|#)\s*fail (\d+)\s*$/,
	// pytest "== 2 failed, 3 passed ==", vitest "Tests  2 failed | 3 passed", jest "Tests: 2 failed"
	/\b(\d+) failed\b/,
	// unittest: "FAILED (failures=2, errors=1)"
	/^FAILED \((?:failures=(\d+))?(?:, )?(?:errors=(\d+))?/,
	// cargo: "test result: FAILED. 3 passed; 2 failed"
	// go: "FAIL" lines are counted by name instead.
];

/** The failure count from a check's summary line, or undefined if it prints none. */
export function failureCount(output: string): number | undefined {
	const lines = output.replace(ANSI, "").replace(/\r\n?/g, "\n").split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = (lines[i] as string).slice(0, 400);
		for (const re of COUNT_PATTERNS) {
			const m = re.exec(line);
			if (!m) continue;
			const n = m
				.slice(1)
				.filter(Boolean)
				.reduce((sum, x) => sum + Number(x), 0);
			if (Number.isFinite(n) && m.slice(1).some(Boolean)) return n;
		}
	}
	return undefined;
}

/**
 * Compares a failing check with the same check before the model's change. Returns the failures
 * that are new, an empty list when everything that fails now already failed before, or
 * undefined when it cannot tell (the check passed before, or there is no baseline).
 */
export function newFailures(before: Outcome | undefined, after: Outcome): string[] | undefined {
	if (!before || (before.code === 0 && !before.timedOut)) return undefined;
	if (after.timedOut) return before.timedOut ? [] : undefined;
	if (before.timedOut) return undefined;
	if (after.failures.length === 0 || before.failures.length === 0) {
		// No names to compare. Only a summary count that did not grow shows the failures are the
		// old ones; otherwise the failure goes back as before.
		if (after.failures.length > 0) return undefined;
		const same =
			after.code === before.code &&
			after.failCount !== undefined &&
			before.failCount !== undefined &&
			after.failCount <= before.failCount;
		return same ? [] : undefined;
	}
	const old = new Set(before.failures);
	return after.failures.filter((f) => !old.has(f));
}

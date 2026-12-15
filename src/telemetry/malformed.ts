/**
 * Malformed tool calls, told apart by pi's own error text. pi skips `tool_call` for these and
 * reports them only when the call ends, so Telemetry and the benchmark runners both read them
 * from the `tool_execution_end` result. No imports, so the benchmark scripts can load it too.
 */

export type MalformedKind = "unknown_tool" | "bad_arguments";

/** The text of a tool result's content parts. */
function resultText(result: unknown): string {
	const content = (result as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => ((part as { text?: unknown })?.text as string | undefined) ?? "").join("");
}

/** What kind of malformed call a failed tool result reports, or undefined for any other failure. */
export function malformedKind(result: unknown): MalformedKind | undefined {
	const text = resultText(result).trim();
	if (/^Tool \S+ not found$/.test(text)) return "unknown_tool";
	// The schema rejected the arguments, or they were not valid JSON at all.
	if (/^(Validation failed|Invalid arguments) for tool "/.test(text)) return "bad_arguments";
	return undefined;
}

import { clamp, toCsv } from "./utils.ts";

export function exportScores(scores: Record<string, number>): string {
	const rows = Object.entries(scores).map(([name, s]) => [name, String(clamp(s, 0, 100))]);
	return toCsv([["name", "score"], ...rows]);
}

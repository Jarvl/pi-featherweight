import { parseCsv } from "./csv.ts";
import { sum } from "./utils.ts";

/** Total of the amount column (the second) in CSV text with a header row. */
export function importTotal(csv: string): number {
	const [, ...rows] = parseCsv(csv);
	return sum(rows.map((r) => Number(r[1])));
}

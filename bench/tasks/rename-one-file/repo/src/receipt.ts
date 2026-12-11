import { fmt } from "./invoice.ts";

export function receiptLine(label: string, cents: number): string {
	return `${label}: ${fmt(cents)}`;
}

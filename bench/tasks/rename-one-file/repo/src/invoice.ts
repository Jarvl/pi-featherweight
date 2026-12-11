/** Formats an amount in cents as dollars. */
export function fmt(cents: number): string {
	return `$${(cents / 100).toFixed(2)}`;
}

export function invoiceTotal(lines: number[]): string {
	return fmt(lines.reduce((a, b) => a + b, 0));
}

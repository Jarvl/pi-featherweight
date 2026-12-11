export interface Row {
	name: string;
	qty: number;
	price: number;
}

function formatRow(row: Row): string {
	return `${row.name.padEnd(12)} ${String(row.qty).padStart(4)} ${row.price.toFixed(2).padStart(8)}`;
}

export function reportLines(rows: Row[]): string[] {
	return rows.map(formatRow);
}

export function report(rows: Row[]): string {
	const header = formatRow({ name: "item", qty: 0, price: 0 }).replace(/\d/g, " ");
	const total = rows.reduce((n, r) => n + r.qty * r.price, 0);
	return [header, ...rows.map((r) => formatRow(r)), `total ${total.toFixed(2)}`].join("\n");
}

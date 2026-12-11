/** Splits CSV text into rows of fields. Handles quoted fields with commas and doubled quotes. */
export function parseCsv(text: string): string[][] {
	const rows: string[][] = [];
	for (const line of text.split(/\r?\n/)) {
		if (line === "") continue;
		const fields: string[] = [];
		let field = "";
		let quoted = false;
		for (let i = 0; i < line.length; i++) {
			const ch = line[i];
			if (quoted) {
				if (ch === '"' && line[i + 1] === '"') {
					field += '"';
					i++;
				} else if (ch === '"') quoted = false;
				else field += ch;
			} else if (ch === '"') quoted = true;
			else if (ch === ",") {
				fields.push(field);
				field = "";
			} else field += ch;
		}
		fields.push(field);
		rows.push(fields);
	}
	return rows;
}

/** Joins rows into CSV text, quoting fields that need it. */
export function toCsv(rows: string[][]): string {
	const quote = (f: string) => (/[",\n]/.test(f) ? `"${f.replace(/"/g, '""')}"` : f);
	return rows.map((r) => r.map(quote).join(",")).join("\n");
}

export function clamp(n: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, n));
}

export function sum(xs: number[]): number {
	return xs.reduce((a, b) => a + b, 0);
}

/**
 * Writes six log files of about 9K tokens each (about 55K in all), so reading them whole passes
 * 75% of a 64K window. Each has a known number of ERROR lines, and WARN lines that mention
 * "ERROR" in their text, so counting the word instead of the level gives the wrong answer.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ERRORS: Record<string, number> = { a: 7, b: 12, c: 3, d: 9, e: 15, f: 5 };

export default function generate(dir: string): void {
	let seed = 11;
	const rand = (n: number) => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return seed % n;
	};
	const paths = ["/api/orders", "/api/users", "/api/cart", "/health", "/api/search", "/api/invoices"];
	mkdirSync(join(dir, "logs"), { recursive: true });
	for (const [name, errors] of Object.entries(ERRORS)) {
		const n = 240;
		const errorAt = new Set<number>();
		while (errorAt.size < errors) errorAt.add(rand(n));
		const decoyAt = new Set<number>();
		while (decoyAt.size < 3) {
			const i = rand(n);
			if (!errorAt.has(i)) decoyAt.add(i);
		}
		const lines: string[] = [];
		for (let i = 0; i < n; i++) {
			const ts = new Date(Date.UTC(2026, 11, 1, 8, 0, i * 7)).toISOString();
			const worker = `worker-${rand(8)}`;
			const id = (100000 + rand(900000)).toString(16);
			if (errorAt.has(i))
				lines.push(
					`${ts} ERROR ${worker} request failed id=${id} path=${paths[rand(paths.length)]} code=E${100 + rand(40)} upstream timed out after ${rand(30000)}ms`,
				);
			else if (decoyAt.has(i))
				lines.push(
					`${ts} WARN  ${worker} retrying id=${id} after upstream ERROR response; attempt ${1 + rand(3)} of 3`,
				);
			else
				lines.push(
					`${ts} INFO  ${worker} request done id=${id} path=${paths[rand(paths.length)]} status=200 ms=${rand(900)} bytes=${rand(90000)}`,
				);
		}
		writeFileSync(join(dir, "logs", `service-${name}.log`), `${lines.join("\n")}\n`);
	}
}

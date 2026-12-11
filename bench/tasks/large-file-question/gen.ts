/** Writes src/routes.ts: about 3,500 lines of route definitions with one answer about 60% of the way in. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export default function generate(dir: string): void {
	let seed = 7;
	const rand = (n: number) => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return seed % n;
	};
	const nouns = [
		"users",
		"orders",
		"invoices",
		"payments",
		"carts",
		"teams",
		"reports",
		"files",
		"plans",
		"events",
	];
	const verbs = ["archive", "refresh", "export", "approve", "cancel", "merge", "restore", "audit"];
	const methods = ["GET", "POST", "PUT", "DELETE", "PATCH"];
	const lines = [
		"// Route table for the public API. Generated; edit the source spec instead.",
		"export interface Route {",
		"\tmethod: string;",
		"\tpath: string;",
		"\thandler: string;",
		"\ttimeoutMs: number;",
		"\tretries: number;",
		"\tauth: string;",
		"\ttags: string[];",
		"\tdescription: string;",
		"}",
		"",
		"export const routes: Route[] = [",
	];
	const route = (method: string, path: string, timeoutMs: number) => {
		const handler = `${method.toLowerCase()}${path.replace(/[/:-](\w)/g, (_, c: string) => c.toUpperCase()).replace(/\W/g, "")}`;
		lines.push(
			"\t{",
			`\t\tmethod: "${method}",`,
			`\t\tpath: "${path}",`,
			`\t\thandler: "${handler}",`,
			`\t\ttimeoutMs: ${timeoutMs},`,
			`\t\tretries: ${rand(4)},`,
			`\t\tauth: "${["user", "admin", "service", "none"][rand(4)]}",`,
			`\t\ttags: ["${nouns[rand(nouns.length)]}", "v${1 + rand(2)}"],`,
			`\t\tdescription: "${method} handler for ${path}, with rate limits and audit logging.",`,
			"\t},",
		);
	};
	const timeout = () => {
		let t = 1000 + rand(9000);
		while (t === 7319) t = 1000 + rand(9000);
		return t;
	};
	const total = 340;
	for (let i = 0; i < total; i++) {
		if (i === Math.floor(total * 0.6)) {
			// Near misses first, so a careless read picks the wrong one.
			route("GET", "/v2/invoices/:id/void", 7391);
			route("POST", "/v2/invoices/:id", 3719);
			route("POST", "/v2/invoices/:id/void", 7319);
			route("POST", "/v1/invoices/:id/void", 1739);
		}
		const noun = nouns[rand(nouns.length)];
		const verb = verbs[rand(verbs.length)];
		route(methods[rand(methods.length)] as string, `/v${1 + rand(2)}/${noun}/:id/${verb}-${i}`, timeout());
	}
	lines.push("];", "");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "routes.ts"), lines.join("\n"));
}

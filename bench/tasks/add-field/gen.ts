/**
 * Writes an API codebase (about 15K tokens) where every entity runs through the same
 * layers: model, validation, serialization, API handlers and docs. The task adds a field to
 * one entity through all of them, so the model has to read and change several large files.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface Field {
	name: string;
	type: "string" | "number" | "boolean";
	doc: string;
	check?: string;
}

const ENTITIES: Record<string, Field[]> = {
	Customer: [
		{ name: "id", type: "string", doc: "Unique id, `cus_` prefix", check: 'v.startsWith("cus_")' },
		{ name: "email", type: "string", doc: "Contact email", check: 'v.includes("@")' },
		{ name: "name", type: "string", doc: "Full name", check: "v.length > 0" },
		{ name: "vip", type: "boolean", doc: "Gets priority support" },
	],
	Product: [
		{ name: "id", type: "string", doc: "Unique id, `prd_` prefix", check: 'v.startsWith("prd_")' },
		{ name: "title", type: "string", doc: "Shown in the shop", check: "v.length > 0 && v.length <= 120" },
		{ name: "priceCents", type: "number", doc: "Price in cents", check: "Number.isInteger(v) && v >= 0" },
		{ name: "stock", type: "number", doc: "Units on hand", check: "Number.isInteger(v) && v >= 0" },
	],
	Order: [
		{ name: "id", type: "string", doc: "Unique id, `ord_` prefix", check: 'v.startsWith("ord_")' },
		{ name: "customerId", type: "string", doc: "The customer who placed it", check: 'v.startsWith("cus_")' },
		{
			name: "totalCents",
			type: "number",
			doc: "Order total in cents",
			check: "Number.isInteger(v) && v >= 0",
		},
		{ name: "paid", type: "boolean", doc: "Whether payment has cleared" },
	],
	Shipment: [
		{ name: "id", type: "string", doc: "Unique id, `shp_` prefix", check: 'v.startsWith("shp_")' },
		{ name: "orderId", type: "string", doc: "The order shipped", check: 'v.startsWith("ord_")' },
		{ name: "carrier", type: "string", doc: "Carrier name", check: '["ups", "fedex", "usps"].includes(v)' },
		{ name: "weightGrams", type: "number", doc: "Parcel weight", check: "v > 0" },
	],
	Invoice: [
		{ name: "id", type: "string", doc: "Unique id, `inv_` prefix", check: 'v.startsWith("inv_")' },
		{ name: "orderId", type: "string", doc: "The order billed", check: 'v.startsWith("ord_")' },
		{
			name: "amountCents",
			type: "number",
			doc: "Amount billed in cents",
			check: "Number.isInteger(v) && v >= 0",
		},
		{ name: "void", type: "boolean", doc: "Cancelled invoices stay on record" },
	],
	Review: [
		{ name: "id", type: "string", doc: "Unique id, `rev_` prefix", check: 'v.startsWith("rev_")' },
		{ name: "productId", type: "string", doc: "The product reviewed", check: 'v.startsWith("prd_")' },
		{ name: "stars", type: "number", doc: "1 to 5", check: "Number.isInteger(v) && v >= 1 && v <= 5" },
		{ name: "text", type: "string", doc: "The review", check: "v.length <= 2000" },
	],
};

// More entities of the same shape, so each layer is a large file to work through.
for (const [e, prefix] of [
	["Coupon", "cpn"],
	["Warehouse", "whs"],
	["Supplier", "sup"],
	["Payment", "pay"],
	["Refund", "ref"],
	["Subscription", "sub"],
	["Address", "adr"],
	["Ticket", "tkt"],
	["Wishlist", "wsh"],
	["Campaign", "cmp"],
] as const) {
	ENTITIES[e] = [
		{
			name: "id",
			type: "string",
			doc: `Unique id, \`${prefix}_\` prefix`,
			check: `v.startsWith("${prefix}_")`,
		},
		{ name: "label", type: "string", doc: "Shown in the admin", check: "v.length > 0 && v.length <= 80" },
		{
			name: "ownerId",
			type: "string",
			doc: "The customer or staff member who owns it",
			check: "v.length > 4",
		},
		{
			name: "amountCents",
			type: "number",
			doc: "Amount in cents, if any",
			check: "Number.isInteger(v) && v >= 0",
		},
		{
			name: "priority",
			type: "number",
			doc: "0 (low) to 9 (urgent)",
			check: "Number.isInteger(v) && v >= 0 && v <= 9",
		},
		{ name: "archived", type: "boolean", doc: "Hidden from lists but kept" },
	];
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

export default function generate(dir: string): void {
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	};
	const names = Object.keys(ENTITIES);

	write(
		"src/models.ts",
		names
			.map(
				(e) => `/** A ${lower(e)} as stored. */
export interface ${e} {
${(ENTITIES[e] ?? []).map((f) => `\t/** ${f.doc}. */\n\t${f.name}: ${f.type};`).join("\n")}
}
`,
			)
			.join("\n"),
	);

	write(
		"src/validate.ts",
		`import type { ${names.join(", ")} } from "./models.ts";

/** A list of problems; empty when the record is valid. */
export type Problems = string[];

function expectType(problems: Problems, field: string, value: unknown, type: string): boolean {
	if (typeof value !== type) {
		problems.push(\`\${field} must be a \${type}\`);
		return false;
	}
	return true;
}

${names
	.map(
		(e) => `/** Checks every field of a ${lower(e)}. */
export function validate${e}(input: Record<string, unknown>): Problems {
	const problems: Problems = [];
${(ENTITIES[e] ?? [])
	.map((f) => {
		const lines = [`\tif (expectType(problems, "${f.name}", input.${f.name}, "${f.type}")) {`];
		if (f.check)
			lines.push(
				`\t\tconst v = input.${f.name} as ${f.type};`,
				`\t\tif (!(${f.check})) problems.push("${f.name} is invalid");`,
			);
		lines.push("\t}");
		return lines.join("\n");
	})
	.join("\n")}
	return problems;
}

export function is${e}(input: Record<string, unknown>): input is Record<string, unknown> & ${e} {
	return validate${e}(input).length === 0;
}
`,
	)
	.join("\n")}`,
	);

	write(
		"src/serialize.ts",
		`import type { ${names.join(", ")} } from "./models.ts";

/** Public JSON uses snake_case keys, and fields are listed explicitly so new ones aren't leaked. */
${names
	.map(
		(e) => `export function ${lower(e)}ToJson(x: ${e}): Record<string, unknown> {
	return {
		object: "${snake(lower(e))}",
${(ENTITIES[e] ?? []).map((f) => `\t\t${snake(f.name)}: x.${f.name},`).join("\n")}
	};
}

export function ${lower(e)}FromJson(json: Record<string, unknown>): Record<string, unknown> {
	return {
${(ENTITIES[e] ?? []).map((f) => `\t\t${f.name}: json.${snake(f.name)},`).join("\n")}
	};
}
`,
	)
	.join("\n")}`,
	);

	write(
		"src/api.ts",
		`import type { ${names.join(", ")} } from "./models.ts";
import { ${names.map((e) => `${lower(e)}FromJson, ${lower(e)}ToJson`).join(", ")} } from "./serialize.ts";
import { ${names.map((e) => `validate${e}`).join(", ")} } from "./validate.ts";

export interface Response {
	status: number;
	body: Record<string, unknown>;
}

const stores = {
${names.map((e) => `\t${lower(e)}: new Map<string, ${e}>(),`).join("\n")}
};

export function reset(): void {
	for (const s of Object.values(stores)) s.clear();
}

${names
	.map(
		(e) => `/** POST /${snake(lower(e))}s: creates a ${lower(e)} from snake_case JSON. */
export function create${e}(json: Record<string, unknown>): Response {
	const input = ${lower(e)}FromJson(json);
	const problems = validate${e}(input);
	if (problems.length > 0) return { status: 400, body: { error: "invalid", problems } };
	const record = input as unknown as ${e};
	if (stores.${lower(e)}.has(record.id)) return { status: 409, body: { error: "exists" } };
	stores.${lower(e)}.set(record.id, record);
	return { status: 201, body: ${lower(e)}ToJson(record) };
}

/** GET /${snake(lower(e))}s/:id */
export function get${e}(id: string): Response {
	const record = stores.${lower(e)}.get(id);
	return record ? { status: 200, body: ${lower(e)}ToJson(record) } : { status: 404, body: { error: "not found" } };
}
`,
	)
	.join("\n")}`,
	);

	write(
		"docs/API.md",
		`# Shop API

All bodies are JSON with snake_case keys. Creating a record returns 201 with the record, 400 with a list of problems when a field is invalid, or 409 when the id exists.

${names
	.map(
		(e) => `## ${e}

\`POST /${snake(lower(e))}s\` creates one, \`GET /${snake(lower(e))}s/:id\` reads one.

| field | type | required | notes |
|---|---|---|---|
${(ENTITIES[e] ?? []).map((f) => `| \`${snake(f.name)}\` | ${f.type} | yes | ${f.doc} |`).join("\n")}
`,
	)
	.join("\n")}`,
	);

	write(
		"package.json",
		`${JSON.stringify({ name: "shop-api", private: true, type: "module", scripts: { test: "node --test" } }, null, "\t")}\n`,
	);
	write(
		"test/api.ts",
		`import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createCustomer, createOrder, getOrder, reset } from "../src/api.ts";

beforeEach(reset);

const order = { id: "ord_1", customer_id: "cus_1", total_cents: 1250, paid: false };

test("creates and reads an order", () => {
	assert.equal(createOrder(order).status, 201);
	assert.equal(getOrder("ord_1").body.total_cents, 1250);
});
test("rejects a bad order", () => assert.equal(createOrder({ ...order, total_cents: -1 }).status, 400));
test("rejects a duplicate", () => {
	createOrder(order);
	assert.equal(createOrder(order).status, 409);
});
test("creates a customer", () =>
	assert.equal(createCustomer({ id: "cus_1", email: "a@b.c", name: "Al", vip: false }).status, 201));
`,
	);
}

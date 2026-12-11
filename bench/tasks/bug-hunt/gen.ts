/**
 * Writes a shop backend of about 45K tokens: a checkout chain (checkout → cart → pricing →
 * discounts and tax) whose bug sits in a 1,500-line discounts file, among unrelated modules.
 * The failing test only shows the wrong total, so the model has to trace the chain.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export default function generate(dir: string): void {
	let seed = 23;
	const rand = (n: number) => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return seed % n;
	};
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	};
	const words = [
		"alpha",
		"bravo",
		"cedar",
		"delta",
		"ember",
		"fjord",
		"grove",
		"harbor",
		"indigo",
		"juniper",
	];
	const word = () => words[rand(words.length)] as string;

	// The catalog: 300 products. PEN-1 costs 10.00.
	const products = ['\t"PEN-1": { name: "Ballpoint pen", price: 10, weightGrams: 15 },'];
	for (let i = 0; i < 300; i++)
		products.push(
			`\t"${word().toUpperCase()}-${100 + i}": { name: "${word()} ${word()}", price: ${(1 + rand(20000) / 100).toFixed(2)}, weightGrams: ${10 + rand(5000)} },`,
		);
	write(
		"src/catalog.ts",
		[
			"export interface Product {",
			"\tname: string;",
			"\tprice: number;",
			"\tweightGrams: number;",
			"}",
			"",
			"/** Every product we sell, by SKU. */",
			"export const CATALOG: Record<string, Product> = {",
			...products,
			"};",
			"",
			"export function product(sku: string): Product {",
			"\tconst p = CATALOG[sku];",
			'\tif (!p) throw new Error("unknown sku " + sku);',
			"\treturn p;",
			"}",
			"",
		].join("\n"),
	);

	write(
		"src/cart.ts",
		`import { product } from "./catalog.ts";

export interface LineItem {
	sku: string;
	qty: number;
}

export interface CartLine extends LineItem {
	unitPrice: number;
	weightGrams: number;
}

/** Looks up each item and merges repeated SKUs into one line. */
export function buildCart(items: LineItem[]): CartLine[] {
	const merged = new Map<string, number>();
	for (const item of items) merged.set(item.sku, (merged.get(item.sku) ?? 0) + item.qty);
	return [...merged].map(([sku, qty]) => {
		const p = product(sku);
		return { sku, qty, unitPrice: p.price, weightGrams: p.weightGrams * qty };
	});
}
`,
	);

	// Tax: a table of 50 regions.
	const regions = ["NY: 0.08", "CA: 0.0725", "TX: 0.0625", "WA: 0.065", "OR: 0"];
	for (let i = 0; i < 45; i++) regions.push(`R${i}: ${(rand(900) / 10000).toFixed(4)}`);
	write(
		"src/pricing/tax.ts",
		`/** Sales tax rate by region. */
export const TAX_RATES: Record<string, number> = {
${regions.map((r) => `\t${r},`).join("\n")}
};

/** Adds tax for the region, rounded to cents. */
export function applyTax(amount: number, region: string): number {
	const rate = TAX_RATES[region];
	if (rate === undefined) throw new Error(\`no tax rate for \${region}\`);
	return Math.round(amount * (1 + rate) * 100) / 100;
}
`,
	);

	// Discounts: 120 promo-code rules, with the bulk rule (and its bug) two thirds of the way in.
	const rules: string[] = [];
	for (let i = 0; i < 120; i++) {
		if (i === 80) {
			rules.push(`/** Bulk orders: 10 or more of one item get 10% off that line. */
export function bulkDiscount(line: CartLine): number {
	if (line.qty > 10) return line.unitPrice * line.qty * 0.1;
	return 0;
}
`);
		}
		const code = `${word().toUpperCase()}${10 + i}`;
		const pct = 5 + rand(30);
		rules.push(`/** Promo ${code}: ${pct}% off orders over ${50 + rand(200)} when the code is used. */
export function promo${code}(subtotal: number, codes: string[]): number {
	if (!codes.includes("${code}")) return 0;
	const minimum = ${50 + rand(200)};
	if (subtotal < minimum) return 0;
	const off = subtotal * ${pct / 100};
	return Math.min(off, ${20 + rand(80)});
}
`);
	}
	const promoNames = rules.map((r) => /export function (promo\w+)/.exec(r)?.[1]).filter(Boolean);
	write(
		"src/pricing/discounts.ts",
		`import type { CartLine } from "../cart.ts";

${rules.join("\n")}
const PROMOS = [${promoNames.join(", ")}];

/** The best single promo for these codes; promos don't stack. */
export function promoDiscount(subtotal: number, codes: string[]): number {
	return Math.max(0, ...PROMOS.map((p) => p(subtotal, codes)));
}

/** Line discounts, summed over the cart. */
export function lineDiscounts(lines: CartLine[]): number {
	return lines.reduce((n, line) => n + bulkDiscount(line), 0);
}
`,
	);

	write(
		"src/pricing/index.ts",
		`import type { CartLine } from "../cart.ts";
import { lineDiscounts, promoDiscount } from "./discounts.ts";
import { applyTax } from "./tax.ts";

export interface Priced {
	subtotal: number;
	discount: number;
	total: number;
}

/** Subtotal, then line discounts and the best promo, then tax on what's left. */
export function priceCart(lines: CartLine[], region: string, codes: string[] = []): Priced {
	const subtotal = lines.reduce((n, l) => n + l.unitPrice * l.qty, 0);
	const discount = lineDiscounts(lines) + promoDiscount(subtotal, codes);
	return { subtotal, discount, total: applyTax(subtotal - discount, region) };
}
`,
	);

	write(
		"src/checkout.ts",
		`import { buildCart, type LineItem } from "./cart.ts";
import { priceCart } from "./pricing/index.ts";
import { shippingCost } from "./shipping.ts";

/** What the customer pays: goods after discounts and tax, plus shipping. */
export function checkoutTotal(items: LineItem[], region: string, codes: string[] = []): number {
	const lines = buildCart(items);
	const { total } = priceCart(lines, region, codes);
	const grams = lines.reduce((n, l) => n + l.weightGrams, 0);
	return Math.round((total + shippingCost(grams, total)) * 100) / 100;
}
`,
	);

	write(
		"src/shipping.ts",
		`/** Free over 75 after tax; otherwise by weight. */
export function shippingCost(grams: number, goodsTotal: number): number {
	if (goodsTotal >= 75) return 0;
	if (grams <= 500) return 4.99;
	if (grams <= 2000) return 8.99;
	return 14.99;
}
`,
	);

	// Unrelated modules, so finding the chain takes some looking.
	for (const mod of [
		"inventory",
		"users",
		"reports",
		"notifications",
		"audit",
		"search",
		"reviews",
		"returns",
		"loyalty",
		"warehouse",
		"suppliers",
		"analytics",
	]) {
		const fns: string[] = [];
		for (let f = 0; f < 14; f++) {
			const name = `${word()}${mod.charAt(0).toUpperCase()}${mod.slice(1)}${f}`;
			const body = Array.from(
				{ length: 6 + rand(6) },
				(_, i) => `\tconst ${word()}${i} = input.length * ${rand(90)} + ${rand(900)};`,
			);
			fns.push(`/** ${word()} ${word()} for ${mod}. */
export function ${name}(input: string): number {
${body.join("\n")}
	return input.length + ${rand(100)};
}
`);
		}
		write(`src/${mod}.ts`, fns.join("\n"));
	}

	write(
		"package.json",
		`${JSON.stringify({ name: "shop", private: true, type: "module", scripts: { test: "node --test" } }, null, "\t")}\n`,
	);
	write(
		"test/checkout.ts",
		`import assert from "node:assert/strict";
import { test } from "node:test";
import { checkoutTotal } from "../src/checkout.ts";

test("a small order pays tax and shipping", () => assert.equal(checkoutTotal([{ sku: "PEN-1", qty: 3 }], "NY"), 37.39));
test("a bulk order of 12 gets 10% off", () => assert.equal(checkoutTotal([{ sku: "PEN-1", qty: 12 }], "NY"), 116.64));
test("a bulk order of exactly 10 gets 10% off", () => assert.equal(checkoutTotal([{ sku: "PEN-1", qty: 10 }], "NY"), 97.2));
test("split lines of one SKU count together", () =>
	assert.equal(checkoutTotal([{ sku: "PEN-1", qty: 6 }, { sku: "PEN-1", qty: 4 }], "NY"), 97.2));
`,
	);
}

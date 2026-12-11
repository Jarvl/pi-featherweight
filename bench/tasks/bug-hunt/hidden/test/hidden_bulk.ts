import assert from "node:assert/strict";
import { test } from "node:test";
import { checkoutTotal } from "../src/checkout.ts";

test("bulk discount still applies above 10 and not below", () => {
	assert.equal(checkoutTotal([{ sku: "PEN-1", qty: 25 }], "NY"), 243);
	assert.equal(checkoutTotal([{ sku: "PEN-1", qty: 9 }], "OR"), 90);
});

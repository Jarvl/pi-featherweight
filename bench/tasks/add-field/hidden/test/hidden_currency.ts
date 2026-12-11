import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createCustomer, createOrder, getOrder, reset } from "../src/api.ts";

beforeEach(reset);
const order = { id: "ord_1", customer_id: "cus_1", total_cents: 1250, paid: false };

test("currency defaults to USD and is returned", () => {
	assert.equal(createOrder(order).body.currency, "USD");
	assert.equal(getOrder("ord_1").body.currency, "USD");
});
test("a given currency is kept", () => {
	const res = createOrder({ ...order, currency: "EUR" });
	assert.equal(res.status, 201);
	assert.equal(res.body.currency, "EUR");
});
test("bad currencies are rejected", () => {
	for (const currency of ["eur", "EURO", "US", 12]) assert.equal(createOrder({ ...order, currency }).status, 400);
});
test("other entities are unchanged", () => {
	const res = createCustomer({ id: "cus_1", email: "a@b.c", name: "Al", vip: false });
	assert.equal("currency" in res.body, false);
});

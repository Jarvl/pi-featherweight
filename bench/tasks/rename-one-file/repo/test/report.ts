import assert from "node:assert/strict";
import { test } from "node:test";
import { invoiceTotal } from "../src/invoice.ts";
import { receiptLine } from "../src/receipt.ts";
import { reportLines } from "../src/report.ts";

test("report line", () => assert.equal(reportLines([{ name: "pen", qty: 3, price: 1.5 }])[0], "pen             3     1.50"));
test("invoice", () => assert.equal(invoiceTotal([150, 250]), "$4.00"));
test("receipt", () => assert.equal(receiptLine("tip", 125), "tip: $1.25"));

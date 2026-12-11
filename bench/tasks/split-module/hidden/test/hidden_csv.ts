import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCsv, toCsv } from "../src/csv.ts";
import * as utils from "../src/utils.ts";

test("csv.ts has both functions", () => {
	assert.deepEqual(parseCsv('a,"b,c"\n'), [["a", "b,c"]]);
	assert.equal(toCsv([["x", 'say "hi"']]), 'x,"say ""hi"""');
});
test("utils.ts no longer has them, but keeps the rest", () => {
	assert.equal("parseCsv" in utils, false);
	assert.equal("toCsv" in utils, false);
	assert.equal(utils.sum([1, 2]), 3);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, daysInclusive, isWeekend } from "../src/dates.ts";

test("a single day counts as one", () => assert.equal(daysInclusive("2026-03-02", "2026-03-02"), 1));
test("a month counts every day", () => assert.equal(daysInclusive("2026-01-01", "2026-01-31"), 31));
test("weekends", () => {
	assert.equal(isWeekend("2026-03-07"), true);
	assert.equal(isWeekend("2026-03-09"), false);
});
test("addDays crosses months", () => assert.equal(addDays("2026-01-30", 3), "2026-02-02"));

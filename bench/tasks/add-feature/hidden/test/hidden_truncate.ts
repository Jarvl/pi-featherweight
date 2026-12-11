import assert from "node:assert/strict";
import { test } from "node:test";
import { truncate } from "../src/strings.ts";

test("long text is cut to max characters, ending in ...", () => {
	assert.equal(truncate("hello world", 8), "hello...");
	assert.equal(truncate("abcdefghij", 9), "abcdef...");
});
test("text that fits is unchanged", () => {
	assert.equal(truncate("hi", 5), "hi");
	assert.equal(truncate("hello", 5), "hello");
});

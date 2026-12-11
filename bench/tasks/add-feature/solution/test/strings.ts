import assert from "node:assert/strict";
import { test } from "node:test";
import { capitalize, slugify, truncate } from "../src/strings.ts";

test("capitalize", () => assert.equal(capitalize("hello"), "Hello"));
test("slugify", () => assert.equal(slugify("  Hello, World! "), "hello-world"));
test("truncate", () => assert.equal(truncate("hello world", 8), "hello..."));

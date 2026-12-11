import assert from "node:assert/strict";
import { test } from "node:test";
import { getDisplayName } from "../src/user.ts";

test("getDisplayName exists", () => assert.equal(getDisplayName({ first: "A", last: "B" }), "A B"));

import assert from "node:assert/strict";
import { test } from "node:test";
import { auditLine } from "../src/admin/audit.ts";
import { greet } from "../src/greet.ts";
import { getDisplayName } from "../src/user.ts";

const ada = { first: "Ada", last: "Lovelace" };
test("full name", () => assert.equal(getDisplayName(ada), "Ada Lovelace"));
test("nickname wins", () => assert.equal(getDisplayName({ ...ada, nickname: "Countess" }), "Countess"));
test("greet", () => assert.equal(greet(ada), "Hello, Ada Lovelace!"));
test("audit", () => assert.equal(auditLine(ada, "logged in"), "[audit] Ada Lovelace logged in"));

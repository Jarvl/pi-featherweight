import assert from "node:assert/strict";
import { test } from "node:test";
import { exportScores } from "../src/exporter.ts";
import { importTotal } from "../src/importer.ts";
import { clamp } from "../src/utils.ts";

test("import total", () => assert.equal(importTotal('item,amount\n"pens, blue",3\nink,4\n'), 7));
test("export scores", () => assert.equal(exportScores({ "Lee, A": 120, Bo: 50 }), 'name,score\n"Lee, A",100\nBo,50'));
test("clamp", () => assert.equal(clamp(-1, 0, 5), 0));

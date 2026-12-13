import test from "node:test";
import assert from "node:assert/strict";
import { mustForceCompaction } from "../src/context.mjs";

test("forza la compattazione solo oltre soglia*1,25 e non più di una volta ogni 2 minuti", () => {
  assert.equal(mustForceCompaction({ tokens: 90000, threshold: 80000 }), false);
  assert.equal(mustForceCompaction({ tokens: 884000, threshold: 80000, last: 0, now: 1e9 }), true);
  assert.equal(mustForceCompaction({ tokens: 884000, threshold: 80000, last: 1e9 - 1000, now: 1e9 }), false);
  assert.equal(mustForceCompaction({ tokens: undefined, threshold: 80000 }), false);
});

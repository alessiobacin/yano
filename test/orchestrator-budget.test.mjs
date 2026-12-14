import test from "node:test";
import assert from "node:assert/strict";
import { orchestratorSpent } from "../src/consumption.mjs";

test("orchestratore: i token spesi nella finestra, anche dopo un riavvio", () => {
  const h = 3600000;
  const s = [{ at: 0, tokens: 100 }, { at: 10 * 60000, tokens: 1100 }, { at: 20 * 60000, tokens: 3100 }];
  assert.equal(orchestratorSpent(s, { now: 25 * 60000, windowMs: h }), 3000);
  // riavvio: il contatore ricomincia da 500
  assert.equal(orchestratorSpent([...s, { at: 30 * 60000, tokens: 500 }], { now: 31 * 60000, windowMs: h }), 3500);
  // fuori finestra
  assert.equal(orchestratorSpent(s, { now: 3 * h, windowMs: h }), 0);
});

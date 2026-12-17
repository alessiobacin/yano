import test from "node:test";
import assert from "node:assert/strict";
import { card, costOf, table } from "../src/scorecard.mjs";

const task = {
  id: "t9", title: "Prova", status: "done", createdAt: "2026-12-17T00:00:00Z", activeMs: 2 * 3.6e6,
  development: { type: "veloce" }, touched: ["a", "b"], approved: { at: "2026-12-17T10:00:00Z", defects: 1 },
  history: [{ type: "approved", at: "2026-12-17T10:00:00Z" }],
  steps: {
    plan: { round: 0, usage: { inferences: 10, input: 1000, cacheRead: 10000, output: 100 }, authorModels: ["m"] },
    work: { round: 2, deliveries: 3, usage: { inferences: 90, input: 9000, cacheRead: 90000, output: 900, compactions: 1 }, authorModels: ["m"] },
    scan: { status: "done" },
  },
};

test("scheda: somme, tempi, giri e difetti dell'utente", () => {
  const c = card(task);
  assert.equal(c.inferences, 100);
  assert.equal(c.weightedTokens, 1000 + 100 + 1000 + 9000 + 900 + 9000);
  assert.equal(c.rounds, 2);
  assert.equal(c.deliveries, 3);
  assert.equal(c.activeH, 2);
  assert.equal(c.wallH, 10);
  assert.equal(c.defects, 1);
  assert.equal(c.cost, null, "senza prezzi niente costo inventato");
});

test("scheda: con i prezzi il costo, e la tabella si stampa", () => {
  assert.equal(Math.round(costOf({ input: 1e6, cacheRead: 1e6, output: 1e6 }, { input: 0.15, cacheRead: 0.003, output: 0.6 }) * 1000), 753);
  const c = card(task, { prices: { default: { input: 1, cacheRead: 0.1, output: 2 } } });
  assert.ok(c.cost > 0);
  assert.match(table([c]), /t9 +veloce/);
});

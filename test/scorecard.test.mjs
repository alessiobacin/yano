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

const GRANT_KEYS = ["id", "at", "level", "by", "role", "field", "from", "to", "amount", "why", "round"];
const grant = {
  id: "g2", at: "2026-12-17T04:00:00Z", level: 2, by: "manager", role: "worker", field: "taskTokens",
  from: 1000, to: 5000, amount: 4000, why: "serve più margine per chiudere il giro", round: 2,
};
const grantsTask = {
  ...task,
  grants: [
    { ...grant, id: "g9", at: "2026-12-17T02:00:00Z" },
    { ...grant },
    { ...grant, id: "g1", at: "2026-12-17T04:00:00Z" },
    { id: "min", at: "2026-12-17T05:00:00Z", field: "taskTokens", to: 10 },
  ],
};

test("scheda: grants ordinati per at/id, 11 chiavi con null, task.grants non mutato", () => {
  const original = JSON.parse(JSON.stringify(grantsTask.grants));
  const c = card(grantsTask);
  assert.deepEqual(c.grants.map((g) => g.id), ["g9", "g1", "g2", "min"]);
  for (const g of c.grants) assert.deepEqual(Object.keys(g).sort(), [...GRANT_KEYS].sort());
  assert.equal(c.grants[3].level, null);
  assert.equal(c.grants[3].by, null);
  assert.equal(c.grants[3].why, null);
  assert.equal(c.grants[3].round, null);
  assert.equal(c.grants[0].to, 5000);
  assert.deepEqual(grantsTask.grants, original, "card non deve mutare task.grants");
  assert.deepEqual(grantsTask.grants.map((g) => g.id), original.map((g) => g.id));
});

test("scheda: grants scarta le voci non valide come applyGrants", () => {
  const c = card({
    ...task,
    grants: [
      { ...grant, id: "ok" },
      { ...grant, id: "no-field", field: 42 },
      { ...grant, id: "no-to", to: "x" },
      { ...grant, id: "nan-to", to: Number.NaN },
      { ...grant, id: "inf-to", to: Infinity },
      null,
      "stringa",
    ],
  });
  assert.deepEqual(c.grants.map((g) => g.id), ["ok"]);
});

test("scheda: legacy senza grants o grants non array mantiene metriche e grants vuoto", () => {
  const base = card(task);
  for (const legacy of [task, { ...task, grants: null }, { ...task, grants: "boh" }, { ...task, grants: {} }]) {
    const c = card(legacy);
    assert.deepEqual(c.grants, []);
    assert.equal(c.inferences, base.inferences);
    assert.equal(c.weightedTokens, base.weightedTokens);
    assert.equal(c.cost, base.cost);
    assert.equal(c.defects, base.defects);
    assert.equal(c.wallH, base.wallH);
  }
});

test("scheda: table riga card invariata, righe grant complete, zero righe per card senza grant", () => {
  const plain = card(task);
  const withGrants = card(grantsTask);
  const lines = table([withGrants, plain]).split("\n");
  assert.equal(lines[1], table([plain]).split("\n")[1], "riga card invariata byte per byte");
  assert.equal(lines.length, 1 + 2 + 4, "intestazione + 2 card + 4 grant, nessuna riga per la card senza grant");
  const longWhy = { ...grant, id: "g-w", why: "motivo molto lungo che non va troncato di nessuna maniera possibile" };
  const out = table([card({ ...task, grants: [longWhy] })]);
  const row = out.split("\n").find((l) => l.includes("g-w"));
  assert.ok(row && row.includes(longWhy.why), "why intero, non troncato");
  for (const [k, v] of [["id", "g-w"], ["at", longWhy.at], ["level", "2"], ["by", "manager"], ["role", "worker"],
    ["field", "taskTokens"], ["from", "1000"], ["to", "5000"], ["amount", "4000"], ["round", "2"]]) {
    assert.ok(row.includes(String(v)), `riga grant senza ${k}=${v}`);
  }
});

test("scheda: JSON conserva grants completi a 11 chiavi", () => {
  const c = JSON.parse(JSON.stringify(card(grantsTask)));
  assert.equal(c.grants.length, 4);
  for (const g of c.grants) {
    assert.deepEqual(Object.keys(g).sort(), [...GRANT_KEYS].sort());
    assert.ok("why" in g && "amount" in g && "from" in g);
  }
  assert.equal(c.grants[0].why, grant.why);
});

test("scheda: --days invariato su createdAt, default 14, cancelled esclusi", () => {
  const day = 86400_000;
  const ms = (d) => new Date(Date.now() - d * day).toISOString();
  const tasks = [
    { ...task, id: "recente", createdAt: ms(2) },
    { ...task, id: "vecchio", createdAt: ms(20) },
    { ...task, id: "annullato", createdAt: ms(1), status: "cancelled" },
  ];
  const select = (days) => tasks
    .filter((t) => t.status !== "cancelled" && Date.now() - (Date.parse(t.createdAt ?? "") || 0) < days * day)
    .sort((x, y) => (Date.parse(x.createdAt) || 0) - (Date.parse(y.createdAt) || 0))
    .map((t) => card(t).id);
  assert.deepEqual(select(Number(undefined) || 14), ["recente"]);
  assert.deepEqual(select(30), ["vecchio", "recente"]);
  assert.ok(!select(400).includes("annullato"));
});

// Parità: normalizzazione, copertura calcolata, formula §G4 sui tre casi di §K13.
import test from "node:test";
import assert from "node:assert/strict";

const { normalizeResults, validateCoverage, coverageOf, compare } = await import("../src/parity.mjs");

test("parità: normalizzazione dei risultati stabile e senza campi volatili", () => {
  const a = normalizeResults([{ test: "b", status: "passed", output: { id: 2, v: "x" } }, { test: "a", status: "failed", output: { id: 1, v: "y" } }], { drop: ["^id$"] });
  assert.deepEqual(a.map((r) => r.test), ["a", "b"]);
  const b = normalizeResults([{ test: "a", status: "failed", output: { id: 9, v: "y" } }], { drop: ["^id$"] });
  assert.equal(a[0].outputHash, b[0].outputHash);
});

test("copertura: coverage.json validato al congelamento (mancante, extra, probe inesistente, prova morta)", () => {
  const probes = [
    { id: "http:ordini", kind: "http" },
    { id: "test:prezzi", kind: "test", ref: "prezzi" },
    { id: "db:orders", kind: "db" },
    { id: "test:inutile", kind: "test", ref: "inutile" },
  ];
  const map = { "api:POST /api/ordini": "http:ordini", "page:/app/prezzi/page.tsx": "test:prezzi", "db:table:orders": "db:orders" };
  const ok = validateCoverage({ map, probes, inventoryIds: Object.keys(map), suiteIds: ["prezzi"] });
  assert.ok(ok.errors.some((e) => /is not referenced by any entry/.test(e)), ok.errors.join("\n"));
  const missing = validateCoverage({ map: { ...map, "api:GET /x": "http:ordini" }, probes, inventoryIds: [...Object.keys(map), "job:j"], suiteIds: ["prezzi"] });
  assert.ok(missing.errors.some((e) => /missing entries: job:j/.test(e)), missing.errors.join("\n"));
  const extra = validateCoverage({ map: { ...map, "env:Z": "test:prezzi" }, probes, inventoryIds: Object.keys(map), suiteIds: ["prezzi"] });
  assert.ok(extra.errors.some((e) => /extra entries: env:Z/.test(e)), extra.errors.join("\n"));
  const ghost = validateCoverage({ map: { ...map, "env:Z": "test:fantasma" }, probes, inventoryIds: [...Object.keys(map), "env:Z"], suiteIds: ["prezzi"] });
  assert.ok(ghost.errors.some((e) => /does not exist/.test(e)), ghost.errors.join("\n"));
});

test("copertura: una voce è coperta solo se la prova gira su entrambi i lati", () => {
  const map = { "api:POST /api/ordini": "http:ordini", "page:/app/prezzi/page.tsx": "test:prezzi" };
  const cov = coverageOf({ map, runs: { old: new Set(["http:ordini", "test:prezzi"]), new: new Set(["http:ordini"]) } });
  assert.deepEqual(cov, { entries: 2, covered: 1, missing: ["page:/app/prezzi/page.tsx"] });
});

const full = { entries: 1, covered: 1, missing: [] };
const old = [{ test: "a", status: "passed" }, { test: "bug-1", status: "failed" }];

test("parità K13: copy che diverge ⇒ diff (correzione non richiesta)", () => {
  const r = compare({
    old,
    new: [{ test: "a", status: "passed" }, { test: "bug-1", status: "passed" }],
    differences: [{ id: "b1", decision: "copy", by: "utente", test: "bug-1" }],
    baselineFailures: ["bug-1"],
    coverage: full,
  });
  assert.equal(r.verdict, "diff");
  assert.ok(r.mismatches.includes("test:bug-1"));
});

test("parità K13: fix failed→passed ⇒ expected, proof.ok e equal", () => {
  const r = compare({
    old,
    new: [{ test: "a", status: "passed" }, { test: "bug-1", status: "passed" }],
    differences: [{ id: "b1", decision: "fix", by: "utente", test: "bug-1" }],
    baselineFailures: ["bug-1"],
    coverage: full,
  });
  assert.deepEqual(r.expected, [{ test: "bug-1", from: "failed", to: "passed", decision: "fix" }]);
  assert.deepEqual(r.mismatches, []);
  assert.equal(r.proof[0].ok, true);
  assert.equal(r.verdict, "equal");
});

test("parità K13: fix che non diverge ⇒ nessun mismatch ma proof.ok falso ⇒ diff", () => {
  const r = compare({
    old,
    new: [{ test: "a", status: "passed" }, { test: "bug-1", status: "failed" }],
    differences: [{ id: "b1", decision: "fix", by: "utente", test: "bug-1" }],
    baselineFailures: ["bug-1"],
    coverage: full,
  });
  assert.deepEqual(r.mismatches, []);
  assert.equal(r.proof[0].ok, false);
  assert.equal(r.verdict, "diff");
});

test("parità: copertura incompleta, hash diverso o bug indeciso ⇒ diff", () => {
  const base = { old, new: old.map((r) => ({ ...r })), coverage: full };
  assert.equal(compare({ ...base, coverage: { entries: 3, covered: 2, missing: ["x"] } }).verdict, "diff");
  assert.equal(compare({ ...base, frozenMatch: false }).verdict, "diff");
  assert.equal(compare({ ...base, pending: { kind: "bugs" } }).verdict, "diff");
  assert.equal(compare(base).verdict, "equal");
});

test("parità: una differenza su tabella DB è un mismatch (K12)", () => {
  const r = compare({ old: [], new: [], db: [{ id: "orders", old: "h1", new: "h2" }], coverage: full });
  assert.ok(r.mismatches.includes("db:orders"));
  assert.equal(r.verdict, "diff");
});

test("parità K13: il fix dell'utente vale per provenienza (user:true), qualunque sia il by", () => {
  const oldR = [{ test: "bug-1", status: "failed" }];
  const newR = [{ test: "bug-1", status: "passed" }];
  const base = { old: oldR, new: newR, baselineFailures: ["bug-1"], coverage: full };
  // Il by reale è chi ha approvato, non la parola "utente".
  const r = compare({ ...base, differences: [{ id: "b1", decision: "fix", by: "Alessio da terminale", user: true, test: "bug-1" }] });
  assert.equal(r.verdict, "equal");
  // Compatibilità con le differenze già registrate (by "utente" senza flag).
  assert.equal(compare({ ...base, differences: [{ id: "b1", decision: "fix", by: "utente", test: "bug-1" }] }).verdict, "equal");
});

test("copertura: una normalize.drop invalida è un errore al congelamento", () => {
  const r = validateCoverage({ map: {}, probes: [], inventoryIds: [], suiteIds: [], drop: ["("] });
  assert.ok(r.errors.some((e) => /invalid normalize.drop/.test(e)), r.errors.join("; "));
});

// Rapporto e attivazione: numeri veri su un registro costruito a mano (contratto t34, E–G).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-celeris-report-"));
process.env.YANO_HOME = path.join(tmp, "home");
delete process.env.CELERIS_API_KEY;

const celeris = await import("../src/celeris.mjs");

const at = (i) => new Date(Date.UTC(2026, 10, 30, 8, 0, i)).toISOString();
const price = 0.004;

function write(rows, outcomes = []) {
  fs.mkdirSync(process.env.YANO_HOME, { recursive: true });
  fs.writeFileSync(celeris.rowFile, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
  fs.writeFileSync(celeris.outcomeFile, outcomes.map((o) => JSON.stringify(o)).join("\n") + (outcomes.length ? "\n" : ""), { mode: 0o600 });
}
const row = (i, extra) => ({ id: `r${i}`, at: at(i), use: "advisor", mode: "shadow", allowed: true, fallback: null, decision: true, prob: 0.9, confidence: null, latencyMs: 40, inputTokens: 1000, outputTokens: 0, price: { usdPerMillionInputTokens: price, source: "test" }, costUsd: 1000 * price / 1e6, stateHash: "0123456789ab", stateChars: 10, scrubbed: 0, ...extra });

// 40 casi advisor: 27 veri positivi, 3 falsi positivi, 5 falsi negativi, 5 veri negativi.
const advisorRows = () => {
  const rows = [];
  for (let i = 0; i < 30; i++) rows.push(row(i, { decision: true, prob: 0.9 }));
  for (let i = 30; i < 40; i++) rows.push(row(i, { decision: false, prob: 0.1 }));
  return rows;
};
const advisorOutcomes = () => {
  const out = [];
  for (let i = 0; i < 30; i++) out.push({ at: at(i), id: `r${i}`, label: i < 27 });
  for (let i = 30; i < 35; i++) out.push({ at: at(i), id: `r${i}`, label: true });
  for (let i = 35; i < 40; i++) out.push({ at: at(i), id: `r${i}`, label: false });
  return out;
};

test("accuratezza, Brier, ECE, latenze, token e costo dal registro", () => {
  write(advisorRows(), advisorOutcomes());
  celeris.save({ ...celeris.config(), price: { usdPerMillionInputTokens: price, strongUsdPerMillionTokens: 3, source: "test" } });
  const rep = celeris.report({ now: new Date(at(39)) });
  const u = rep.uses.advisor;
  assert.equal(u.rows, 40);
  assert.equal(u.cases, 40);
  assert.equal(u.precision, 27 / 30);
  assert.equal(u.recall, 27 / 32);
  assert.equal(u.accuracy, 32 / 40);
  assert.ok(Math.abs(u.brier - 0.17) < 1e-9, `brier ${u.brier}`);
  assert.ok(Math.abs(u.ece - 0.1) < 1e-9, `ece ${u.ece}`);
  assert.ok(u.p50 > 0 && u.p50 <= 40);
  assert.ok(u.p95 >= u.p50);
  assert.equal(u.inputTokens, 40_000);
  assert.ok(Math.abs(u.costUsd - 40_000 * price / 1e6) < 1e-12);
  assert.ok(Math.abs(u.savingsUsd - (-40 * 1000 * price / 1e6)) < 1e-12, `risparmio netto ${u.savingsUsd}`);
  assert.equal(u.errorCostUsd, null, "senza token di correzione non si inventa un costo");
  assert.equal(u.gate.pass, true);
  assert.equal(rep.price.usdPerMillionInputTokens, price);
  assert.match(rep.price.note, /0,004|0\.004/);
});

test("risparmio netto e costo di un errore dai token misurati", () => {
  const rows = advisorRows();
  const out = advisorOutcomes().map((o, i) => ({ ...o, savedTokens: i < 20 ? 4000 : 0, ...(i < 10 ? { tokensFix: 5000 } : {}) }));
  write(rows, out);
  celeris.save({ ...celeris.config(), price: { usdPerMillionInputTokens: price, strongUsdPerMillionTokens: 3, source: "test" } });
  const u = celeris.report({ now: new Date(at(39)) }).uses.advisor;
  const saved = 20 * 4000 * 3 / 1e6 - 40 * 1000 * price / 1e6;
  assert.ok(Math.abs(u.savingsUsd - saved) < 1e-9, `risparmio ${u.savingsUsd}`);
  assert.ok(Math.abs(u.errorCostUsd - 5000 * 3 / 1e6) < 1e-9);
});

test("un uso si accende solo sopra soglia; off sempre; --force dichiarato", () => {
  write(advisorRows(), advisorOutcomes());
  celeris.save(structuredClone(celeris.config()));
  const now = new Date(at(39));
  const toolout = celeris.activate("toolout", { now });
  assert.equal(toolout.ok, false, "sotto soglia: pochi casi");
  assert.match(toolout.reasons.join(" "), /casi/);
  assert.equal(celeris.config().uses.toolout.enabled, false);
  const forced = celeris.activate("toolout", { force: true, now });
  assert.equal(forced.ok, true);
  assert.equal(celeris.config().uses.toolout.enabled, true);
  celeris.deactivate("toolout");
  assert.equal(celeris.config().uses.toolout.enabled, false);
  const advisor = celeris.activate("advisor", { now });
  assert.equal(advisor.ok, true, advisor.reasons.join(" "));
  assert.equal(celeris.config().uses.advisor.enabled, true);
});

test("rapporto vuoto: nessun verdetto inventato", () => {
  fs.rmSync(celeris.rowFile, { force: true });
  fs.rmSync(celeris.outcomeFile, { force: true });
  celeris.save(structuredClone(celeris.config()));
  const rep = celeris.report();
  for (const use of Object.keys(celeris.USES)) {
    assert.equal(rep.uses[use].cases, 0);
    assert.equal(rep.uses[use].gate.pass, false);
    assert.equal(rep.uses[use].accuracy, null);
  }
});

test("un uso con accuratezza sopra soglia si attiva e resta scritto in configurazione", () => {
  const rows = [];
  const out = [];
  for (let i = 0; i < 50; i++) {
    rows.push({ id: `w${i}`, at: at(i), use: "watchdog", mode: "shadow", allowed: true, fallback: null, decision: "working", prob: null, confidence: 0.95, latencyMs: 30, inputTokens: 100, outputTokens: 0, price: { usdPerMillionInputTokens: price, source: "test" }, costUsd: 100 * price / 1e6, stateHash: "0123456789ab", stateChars: 10, scrubbed: 0 });
    // 48 stati veri coincidono, 2 no: accuratezza 0,96 sopra 0,90.
    out.push({ at: at(i), id: `w${i}`, label: i < 48 ? "working" : "idle" });
  }
  write(rows, out);
  celeris.save(structuredClone(celeris.config()));
  const now = new Date(at(49));
  const r = celeris.activate("watchdog", { now });
  assert.equal(r.ok, true, r.reasons?.join("; "));
  assert.ok(Math.abs(r.metrics.accuracy - 0.96) < 1e-9);
  assert.equal(celeris.config().uses.watchdog.enabled, true);
  assert.equal(JSON.parse(fs.readFileSync(celeris.configFile, "utf8")).uses.watchdog.enabled, true, "resta in configurazione");
  // E lo stesso uso, con lo stesso registro, non si accende se la soglia non è raggiunta.
  fs.rmSync(celeris.rowFile, { force: true });
  fs.rmSync(celeris.outcomeFile, { force: true });
  celeris.save(structuredClone(celeris.config()));
  assert.equal(celeris.activate("watchdog", { now }).ok, false, "senza casi non si accende");
});

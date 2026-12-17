// Controllo deterministico dei consumi: ogni regola è un numero, e i casi sani non devono scattare.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.YANO_CACHE_WEIGHT = "1"; // le regole di questo file contano ogni token letto allo stesso modo
const c = await import("../src/consumption.mjs");

const lim = { ...c.limits(80000) };
const healthy = { inferences: 60, input: 200_000, output: 40_000, cacheRead: 3_000_000, cacheWrite: 0, maxContext: 70_000, compactions: 0 };
const rules = (list) => list.map((f) => f.rule).sort();

test("passo sano: nessun problema", () => {
  assert.deepEqual(c.checkUsage("t1 passo backend", healthy, lim), []);
  assert.deepEqual(c.checkUsage("t1.backend", healthy, lim, { live: true }), []);
});

test("contesto vivo oltre soglia × 1,5: la compattazione non scatta (il guasto vero del 10/12)", () => {
  assert.deepEqual(rules(c.checkUsage("t1.qa", { ...healthy, maxContext: 119_000 }, lim, { live: true })), []);
  const f = c.checkUsage("t1.qa", { ...healthy, maxContext: 121_000 }, lim, { live: true });
  assert.deepEqual(rules(f), ["context"]);
  assert.match(f[0].text, /121 000 token.*80 000/);
});

test("passo chiuso: oltre il doppio della soglia senza compattare è un problema, con compattazioni no", () => {
  assert.deepEqual(rules(c.checkUsage("p", { ...healthy, maxContext: 900_000 }, lim)), ["nocompact"]);
  assert.deepEqual(rules(c.checkUsage("p", { ...healthy, maxContext: 900_000, compactions: 3 }, lim)), []);
  assert.deepEqual(rules(c.checkUsage("p", { ...healthy, maxContext: 159_000 }, lim)), []);
});

test("troppe compattazioni, troppe inferenze, troppi token in un passo", () => {
  assert.deepEqual(rules(c.checkUsage("p", { ...healthy, compactions: 9 }, lim)), ["compactions"]);
  assert.deepEqual(rules(c.checkUsage("p", { ...healthy, inferences: 151, cacheRead: 3_000_000 }, lim)), ["inferences"]);
  assert.deepEqual(rules(c.checkUsage("p", { ...healthy, cacheRead: 9_000_000 }, lim)), ["tokens"]);
});

test("cache: sotto il 50% dei token letti solo se ci sono abbastanza inferenze e il modello la usa", () => {
  const cold = { ...healthy, input: 3_000_000, cacheRead: 300_000 };
  assert.deepEqual(rules(c.checkUsage("p", cold, lim)), ["cache"]);
  assert.deepEqual(rules(c.checkUsage("p", { ...cold, inferences: 10 }, lim)), [], "poche inferenze: la prima di ogni sessione è sempre fredda");
  assert.deepEqual(rules(c.checkUsage("p", cold, lim, { cacheExpected: false })), [], "modello senza cache: non si accusa");
});

test("battiti vivi: solo gli agenti al lavoro; il modello senza cache non fa scattare la regola cache", () => {
  const beats = new Map([
    ["t1.qa", { busy: true, usage: { ...healthy, maxContext: 10 }, ctx: 200_000, model: "deepseek/x" }],
    ["t1.cto", { busy: false, usage: { ...healthy }, ctx: 900_000 }],
    ["t1.advisor", { busy: true, usage: { ...healthy, input: 3_000_000, cacheRead: 0 }, ctx: 10_000, model: "thinkingmachines/inkling-2-mini" }],
  ]);
  const f = c.checkLive(beats, lim, c.isNoCache);
  assert.deepEqual(f.map((x) => x.key), ["context:t1.qa"]);
});

test("task: ogni passo e la somma del task", () => {
  const task = { id: "t9", steps: { backend: { usage: { ...healthy, maxContext: 500_000 } }, qa: { usage: healthy } }, history: [{ step: "backend", models: ["deepseek/x"] }] };
  assert.deepEqual(c.checkTasks([task], lim).map((f) => f.rule), ["nocompact"]);
  const huge = { id: "t8", steps: { a: { usage: { ...healthy, cacheRead: 7_000_000 } }, b: { usage: { ...healthy, cacheRead: 7_000_000 } }, d: { usage: { ...healthy, cacheRead: 7_000_000 } }, e: { usage: { ...healthy, cacheRead: 7_000_000 } }, f: { usage: { ...healthy, cacheRead: 7_000_000 } } } };
  assert.ok(c.checkTasks([huge], lim).some((f) => f.rule === "task"));
});

test("riconciliazione: since resta la prima volta, i risolti escono, solo i nuovi sono 'opened'", () => {
  const a = { key: "k1", severity: "alta", text: "uno" }, b = { key: "k2", severity: "media", text: "due" };
  const r1 = c.reconcile({ findings: [] }, [a, a, b], 1000);
  assert.equal(r1.findings.length, 2);
  assert.deepEqual(r1.opened.map((f) => f.key), ["k1", "k2"]);
  const r2 = c.reconcile(r1, [a], 5000);
  assert.deepEqual(r2.opened, []);
  assert.deepEqual(r2.closed, ["k2"]);
  assert.equal(r2.findings[0].since, 1000);
});

test("tabella per ruolo", () => {
  const rows = c.byRole([{ history: [{ role: "qa", usage: healthy }, { role: "qa", usage: healthy }, { role: "cto", usage: { ...healthy, cacheRead: 1 } }, { role: "qa" }] }]);
  assert.equal(rows[0].role, "qa");
  assert.equal(rows[0].deliveries, 2);
  assert.equal(rows[0].usage.inferences, 120);
  assert.ok(rows[0].cacheRatio > 0.9);
  assert.equal(rows[0].avgReadPerInference, Math.round(((200_000 + 3_000_000) * 2) / 120));
});

test("giro completo: avvisa una sola volta con un solo messaggio, rilegge lo stato, ignora i task vecchi", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "yano-cons-"));
  const raised = [];
  const notifier = { raise: (key, text) => raised.push({ key, text }) };
  const now = Date.parse("2026-12-10T12:00:00Z");
  const recent = { id: "t1", status: "running", steps: { backend: { usage: { ...healthy, maxContext: 600_000 } } }, history: [{ step: "backend", since: "2026-12-10T11:00:00Z" }] };
  const old = { id: "t0", status: "done", steps: { backend: { usage: { ...healthy, maxContext: 600_000 } } }, history: [{ step: "backend", since: "2026-11-01T11:00:00Z" }] };
  const beats = new Map([["t1.qa", { busy: true, usage: healthy, ctx: 300_000, model: "x/y" }]]);
  const r = c.tick({ beats, tasks: [recent, old], notifier, home, now, lim });
  assert.deepEqual(r.opened.map((f) => f.key).sort(), ["context:t1.qa", "nocompact:t1 passo backend"]);
  assert.equal(raised.length, 1, "un messaggio solo");
  assert.match(raised[0].text, /2 problemi/);
  assert.equal(c.readState(home).findings.length, 2);
  // Stesso stato al giro dopo: niente di nuovo, niente messaggio.
  const again = c.tick({ beats, tasks: [recent, old], notifier, home, now: now + 60_000, lim });
  assert.deepEqual(again.opened, []);
  assert.equal(raised.length, 1);
  // Il problema vivo sparisce quando l'agente compatta: lo stato lo toglie.
  beats.get("t1.qa").ctx = 50_000;
  const fixed = c.tick({ beats, tasks: [recent], notifier, home, now: now + 120_000, lim });
  assert.deepEqual(fixed.closed, ["context:t1.qa"]);
  assert.match(c.summaryLine(c.readState(home)), /1 problemi aperti/);
});

test("più di cinque problemi nuovi: il messaggio ne mostra cinque e dice quanti altri", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "yano-cons-"));
  const raised = [];
  const beats = new Map(Array.from({ length: 8 }, (_, i) => [`t1.a${i}`, { busy: true, usage: healthy, ctx: 300_000, model: "x/y" }]));
  c.tick({ beats, tasks: [], notifier: { raise: (k, t) => raised.push(t) }, home, lim });
  assert.equal(raised.length, 1);
  assert.equal(raised[0].split("\n").filter((l) => l.startsWith("•")).length, 5);
  assert.match(raised[0], /altri 3/);
});

test("i limiti si cambiano da variabili d'ambiente, valori senza senso tornano al default", () => {
  const old = process.env.YANO_LIMIT_STEP_INFERENCES;
  try {
    process.env.YANO_LIMIT_STEP_INFERENCES = "40";
    assert.equal(c.limits().stepInferences, 40);
    for (const bad of ["abc", "-3", "", "1e3"]) { process.env.YANO_LIMIT_STEP_INFERENCES = bad; assert.equal(c.limits().stepInferences, 150, bad); }
  } finally {
    if (old === undefined) delete process.env.YANO_LIMIT_STEP_INFERENCES; else process.env.YANO_LIMIT_STEP_INFERENCES = old;
  }
});

test("tetti: i token riletti dalla cache pesano un decimo", () => {
  process.env.YANO_CACHE_WEIGHT = "0.1";
  try {
    const u = { input: 100_000, output: 50_000, cacheRead: 30_000_000, cacheWrite: 0 };
    assert.equal(c.weightedTokens(u), 100_000 + 50_000 + 3_000_000);
    assert.equal(c.totalTokens(u), 30_150_000);
  } finally { process.env.YANO_CACHE_WEIGHT = "1"; }
});

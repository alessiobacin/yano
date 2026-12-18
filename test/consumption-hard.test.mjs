process.env.YANO_CACHE_WEIGHT = "1"; // questi test contano ogni token letto allo stesso modo
import test from "node:test";
import assert from "node:assert/strict";
import { hardStops, limits } from "../src/consumption.mjs";

const lim = limits();
const task = (extra = {}) => ({ id: "t1", status: "running", assignments: { backend: { id: "a1" } }, steps: {}, ...extra });
const beat = (usage) => new Map([["t1.backend", { busy: true, usage }]]);

test("tetto duro: sotto i limiti nessuno si ferma, oltre 1,5 volte il limite del passo sì", () => {
  assert.deepEqual(hardStops(beat({ input: 1000, output: 10, inferences: 5 }), [task()], lim), []);
  // Sotto il limite (8M) si lavora; oltre il 100% l'agente si ferma.
  assert.deepEqual(hardStops(beat({ cacheRead: 7_000_000, inferences: 50 }), [task()], lim), []);
  const r = hardStops(beat({ cacheRead: 9_000_000, inferences: 50 }), [task()], lim);
  assert.equal(r.length, 1);
  assert.equal(r[0].role, "backend");
  assert.match(r[0].why, /token in un passo/);
});

test("tetto duro: troppe inferenze, o il totale del task, fermano; agenti fermi o task chiusi no", () => {
  assert.match(hardStops(beat({ inferences: 151 }), [task()], lim)[0].why, /inferenze/);
  const prior = { steps: { plan: { usage: { cacheRead: 35_000_000 } } } };
  assert.match(hardStops(beat({ cacheRead: 100, inferences: 2 }), [task(prior)], lim)[0].why, /tutto il task/);
  const idle = new Map([["t1.backend", { busy: false, usage: { cacheRead: 99_000_000 } }]]);
  assert.deepEqual(hardStops(idle, [task()], lim), []);
  assert.deepEqual(hardStops(beat({ cacheRead: 99_000_000 }), [task({ status: "done" })], lim), []);
  assert.deepEqual(hardStops(beat({ cacheRead: 99_000_000 }), [task({ assignments: {} })], lim), []);
});

test("tetto duro: oltre 6 compattazioni il passo si ferma, la proroga ne concede una per milione", () => {
  const t = () => task({ assignments: { backend: { id: "a1", step: "backend" } } });
  assert.deepEqual(hardStops(beat({ input: 10, inferences: 5, compactions: 6 }), [t()], lim), []);
  const r = hardStops(beat({ input: 10, inferences: 5, compactions: 7 }), [t()], lim);
  assert.equal(r.length, 1);
  assert.match(r[0].why, /compattazioni/);
  const ext = t(); ext.extraTokens = 2_000_000;
  assert.deepEqual(hardStops(beat({ input: 10, inferences: 5, compactions: 8 }), [ext], lim), []);
});

test("tetto duro: il piano si ferma a 80 inferenze, gli altri passi no", () => {
  const plan = task({ assignments: { backend: { id: "a1", step: "plan" } } });
  const work = task({ assignments: { backend: { id: "a1", step: "backend" } } });
  const u = { input: 10, inferences: 81, compactions: 0 };
  assert.match(hardStops(beat(u), [plan], lim)[0].why, /nel piano/);
  assert.deepEqual(hardStops(beat(u), [work], lim), []);
});

test("tetto duro: ogni giro di concessione al passo alza i tetti di passo", () => {
  const t = () => task({ assignments: { backend: { id: "a1", step: "backend" } } });
  assert.equal(hardStops(beat({ input: 10, inferences: 5, compactions: 8 }), [t()], lim).length, 1);
  const g1 = t(); g1.stepExtra = { backend: 1 };
  assert.deepEqual(hardStops(beat({ input: 10, inferences: 5, compactions: 8 }), [g1], lim), []);
  assert.equal(hardStops(beat({ input: 10, inferences: 5, compactions: 10 }), [g1], lim).length, 1);
  const g3 = t(); g3.stepExtra = { backend: 3 };
  assert.deepEqual(hardStops(beat({ input: 10, inferences: 5, compactions: 10 }), [g3], lim), []);
});

test("l'orchestratore, agente di lunga vita, non riceve i problemi \"per passo\"", async () => {
  const c = await import("../src/consumption.mjs");
  const usage = { inferences: 400, compactions: 30, input: 1, output: 1, cacheRead: 100, cacheWrite: 0, maxContext: 10000 };
  const beats = new Map([["orchestrator", { busy: true, usage, ctx: 10000, model: "x" }], ["t1.backend", { busy: true, usage, ctx: 10000, model: "x" }]]);
  const out = c.checkLive(beats, c.limits());
  assert.equal(out.filter((f) => f.text.startsWith("orchestrator:") && /in un passo/.test(f.text)).length, 0);
  assert.ok(out.some((f) => f.text.startsWith("t1.backend:") && /compattazioni in un passo/.test(f.text)), "i passi veri restano controllati");
});

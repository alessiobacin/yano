// Cambio dinamico dei modelli: guasti dal vivo, scelta per idoneità/prezzo, upgrade solo a task fermi, Celeris.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-dynmodels-"));
process.env.YANO_HOME = path.join(tmp, "home");

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const broker = createServer(aedes.handle);
await new Promise((r) => broker.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${broker.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { HOME, readActive, activeLevelsFile } = await import("../src/config.mjs");
const celeris = await import("../src/celeris.mjs");
const profiles = await import("../src/profiles.mjs");
const { improve, effectiveLevels } = await import("../src/fallback.mjs");
const engine = await import("../src/engine.mjs");
const { loadPlaybook } = await import("../src/config.mjs");

const D = "deepseek/deepseek-v4.1-flash", I = "thinkingmachines/inkling-2-mini", H = "tencent/hy4-flash", K = "group:kimi-k3.1-pro";
const declared = { version: 1, orchestrator: D, manager: I, advisor: I, workers: [D, H], reserve: [K] };
const write = (file, v) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(v, null, 2)); };
const reset = () => {
  write(path.join(HOME, "levels.json"), declared);
  fs.rmSync(activeLevelsFile, { force: true });
  fs.rmSync(path.join(HOME, "models.json"), { force: true });
  fs.rmSync(path.join(HOME, "availability.jsonl"), { force: true });
};

const daemons = [];
const make = (down = new Set(), extra = {}) => {
  const logs = [];
  const raised = [];
  const d = startDaemon({
    tickMs: 0, graceMs: 0, log: (m) => logs.push(m), boxed: () => false, tests: { sandbox: false },
    notifier: { raise: (k, t) => raised.push({ k, t }), clear: () => {}, flush: () => {} },
    fallback: { probe: async (m) => ({ ok: !down.has(m) }), celeris: () => false, availabilityFile: path.join(HOME, "availability.jsonl"), ...extra },
  });
  daemons.push(d);
  return { d, logs, raised };
};
after(async () => { for (const d of daemons) await d.stop(); broker.close(); await aedes.close(); });
const used = (lv) => [lv.orchestrator, lv.manager, lv.advisor, ...lv.workers].filter(Boolean);

test("schede: il modello senza cache non fa il lavoratore, il caro vale solo se rende", () => {
  assert.ok(profiles.fit("worker", I) < profiles.fit("worker", H) - 5, "inkling come worker è penalizzato");
  assert.ok(profiles.fit("manager", I) > profiles.fit("manager", H), "inkling è bravo come manager");
  assert.ok(profiles.fit("worker", D) > profiles.fit("worker", K), "il lavoratore caro non conviene");
  assert.ok(profiles.fit("advisor", K) > profiles.fit("advisor", I), "per l'advisor l'intelligenza vince sul prezzo");
});

test("scheda dell'utente: models.json vince sui valori iniziali", () => {
  reset();
  write(path.join(HOME, "models.json"), { profiles: { hy4: { price: 5, intel: 1 } }, priceWeight: 3 });
  const cfg = profiles.config();
  assert.equal(profiles.profileOf(H, cfg).price, 5);
  assert.equal(profiles.profileOf(H, cfg).cache, true, "i campi non indicati restano quelli iniziali");
  assert.equal(cfg.priceWeight, 3);
  write(path.join(HOME, "models.json"), { priceWeight: -4, margin: "x" });
  assert.equal(profiles.config().priceWeight, 2, "valore senza senso: default");
  reset();
});

test("tutto risponde, nessuna opzione conveniente: nessun cambio", async () => {
  reset();
  const { d } = make(new Set([K]));
  const r = await d.modelFallback();
  assert.deepEqual(r.swaps, []);
  assert.equal(readActive(), null);
});

test("deepseek senza credito: i ruoli si riassegnano subito, valide le regole, mai inkling come lavoratore", async () => {
  reset();
  const { d, raised } = make(new Set([D]));
  const r = await d.modelFallback();
  assert.equal(r.error, null);
  const a = readActive();
  assert.ok(a, "scritto subito");
  assert.ok(!used(a.levels).includes(D), "il modello giù non è più usato");
  assert.equal(new Set(a.levels.workers).size, a.levels.workers.length);
  assert.ok(!a.levels.workers.includes(I), "senza cache non lavora");
  assert.match(raised.at(-1).t, /sostituiti perché non rispondono/);
});

test("con i valori iniziali kimi su tre ruoli non vale il prezzo: nessun upgrade", async () => {
  reset();
  const { d } = make(new Set());
  await d.modelFallback();
  assert.equal(readActive(), null);
});

test("c'è un'opzione migliore (kimi torna): upgrade, ma solo quando nessun task gira", async () => {
  reset();
  write(path.join(HOME, "models.json"), { margin: 0.5 });
  const { d, logs } = make(new Set());
  d.tasks.set("t1", { id: "t1", status: "running", assignments: {} });
  await d.modelFallback();
  assert.equal(readActive(), null, "a metà lavoro non si cambia (si perderebbe la cache)");
  assert.ok(logs.some((l) => /model fallback: change ready \([\s\S]*\), waiting for the tasks to end/.test(l)));
  d.tasks.get("t1").status = "done";
  await d.liveTick();
  const a = readActive();
  assert.ok(a, "task finito: si applica");
  assert.ok(used(a.levels).includes(K));
  assert.ok(profiles.scoreLevels(a.levels) > profiles.scoreLevels(declared) + 1.5);
});

test("un ruolo fissato a mano non viene toccato dall'upgrade", async () => {
  reset();
  write(path.join(HOME, "models.json"), { margin: 0.5, pins: { manager: I, advisor: I, orchestrator: D } });
  const { d } = make(new Set());
  await d.modelFallback();
  const a = readActive();
  if (a) for (const [k, v] of [["manager", I], ["advisor", I], ["orchestrator", D]]) assert.equal(a.levels[k], v, k);
});

test("auto spento: nessun upgrade", async () => {
  reset();
  write(path.join(HOME, "models.json"), { auto: false });
  const { d } = make(new Set());
  await d.modelFallback();
  assert.equal(readActive(), null);
});

test("un guasto durante un task cambia subito, senza aspettare la fine", async () => {
  reset();
  const { d, logs } = make(new Set());
  d.tasks.set("t1", { id: "t1", status: "running", assignments: {} });
  // Il probe dice ancora che deepseek risponde: è il gateway ad aver visto il 402.
  fs.appendFileSync(path.join(HOME, "availability.jsonl"), JSON.stringify({ at: Date.now(), model: D, status: 402, kind: "credit", team: "dev" }) + "\n");
  assert.equal(await d.liveFailures(), true, logs.join("|"));
  const a = readActive();
  assert.ok(a && !used(a.levels).includes(D), logs.join("|"));
});

test("429 e 5xx contano solo al terzo in cinque minuti; righe vecchie o rotte si ignorano", async () => {
  reset();
  const { d } = make(new Set([K]));
  const f = path.join(HOME, "availability.jsonl");
  const ev = (kind, status, at = Date.now()) => JSON.stringify({ at, model: H, status, kind, team: "dev" }) + "\n";
  fs.appendFileSync(f, ev("rate", 429) + "non json\n" + ev("server", 503));
  assert.equal(await d.liveFailures(), false);
  fs.appendFileSync(f, ev("server", 502, Date.now() - 3600_000));
  assert.equal(await d.liveFailures(), false, "un evento di un'ora fa non conta");
  fs.appendFileSync(f, ev("rate", 429));
  assert.equal(await d.liveFailures(), true);
});

test("Celeris sceglie tra opzioni già valide; fuori uso o sotto soglia vale il punteggio", async () => {
  reset();
  write(path.join(HOME, "models.json"), { margin: 0.5 });
  celeris.save({ ...celeris.config(), uses: { ...celeris.config().uses, assign: { enabled: true, threshold: 0.6 } } });
  const seen = [];
  // Kimi su e a task fermi: ci sono più assegnazioni migliori tra cui scegliere.
  const pickB = make(new Set(), { celeris: () => true, ask: async (state, o) => { seen.push({ state, o }); return { fallback: null, decision: "B" }; } });
  await pickB.d.modelFallback();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].o.options, ["A", "B", "C", "D"].slice(0, seen[0].o.options.length));
  const lineB = seen[0].state.split("\n").find((l) => l.startsWith("B)"));
  assert.ok(lineB, "almeno due opzioni");
  const a = readActive();
  assert.ok(lineB.includes(a.levels.orchestrator) && lineB.includes(a.levels.manager), "ha applicato proprio la B");
  // Celeris non risponde: vale la prima per punteggio.
  reset();
  write(path.join(HOME, "models.json"), { margin: 0.5 });
  const down = make(new Set(), { celeris: () => true, ask: async () => ({ fallback: "unavailable", decision: undefined }) });
  await down.d.modelFallback();
  assert.ok(down.logs.some((l) => /nessuna scelta/.test(l)));
  assert.ok(readActive(), "senza Celeris l'upgrade si applica comunque");
  // Celeris in ombra: registra ma non decide.
  reset();
  write(path.join(HOME, "models.json"), { margin: 0.5 });
  celeris.save({ ...celeris.config(), uses: { ...celeris.config().uses, assign: { enabled: false, threshold: 0.6 } } });
  const shadow = make(new Set(), { celeris: () => true, ask: async () => ({ fallback: null, decision: "B" }) });
  await shadow.d.modelFallback();
  assert.ok(shadow.logs.some((l) => /in ombra/.test(l)));
});

test("improve: mai fuori dalle regole d'indipendenza, mai sotto il margine", () => {
  const up = () => true;
  const rules = (lv) => (lv.advisor === lv.workers[0] ? ["advisor e controllore uguali"] : []);
  const lv = { orchestrator: D, manager: I, advisor: I, workers: [D, H], reserve: [K] };
  const r = improve(lv, up, rules, profiles.fitFor(), { margin: 0.5 });
  assert.ok(r && r.gain >= 0.5 * r.swaps.length, "ogni cambio vale il margine");
  assert.deepEqual(rules(r.levels), []);
  assert.equal(improve(lv, up, rules, profiles.fitFor(), { margin: 99 }), null);
  assert.equal(improve({ ...lv, mode: "no-advisor" }, up, rules, profiles.fitFor()), null, "in modalità degradata non si fanno upgrade");
});

test("guasto di tutti tranne uno: lavora comunque, e lo dice", () => {
  const r = effectiveLevels(declared, (m) => m === H, () => [], profiles.fitFor());
  assert.equal(r.mode, "solo");
});

const NEMO = "group:nvidia/nemotron-3.5-super-vl:free";
const taskWith = (id) => {
  const t = engine.createTask(loadPlaybook("feature"), { id, title: "x", description: "y", worktree: "/w", port: 3100 }).task;
  t.assignments = {};
  t.models = { agents: { cto: K, reviewer: NEMO, qa: NEMO, security: NEMO, backend: D, frontend: D }, advisor: null, manager: K, levels: { manager: K, workers: [NEMO, D], advisor: K } };
  for (const sid of Object.keys(t.steps)) { t.steps[sid].status = "pending"; t.steps[sid].authorModels = []; t.steps[sid].advisorModels = []; }
  t.steps.plan.status = "done"; t.steps.plan.authorModels = [D];
  t.steps.backend.status = "reviewing"; t.steps.backend.authorModels = [D];
  t.steps.frontend.status = "done"; t.steps.frontend.authorModels = [D];
  return t;
};

test("task in corso: il modello congelato cade (429 ripetuti) e passa a un sostituto dei livelli, solo per quel task", async () => {
  reset();
  const { d, raised, logs } = make(new Set());
  const t = taskWith("t82");
  d.tasks.set("t82", t);
  const other = taskWith("t83");
  other.models.agents = { ...other.models.agents, reviewer: H, qa: H, security: H };
  d.tasks.set("t83", other);
  const f = path.join(HOME, "availability.jsonl");
  const ev = (at = Date.now()) => JSON.stringify({ at, model: NEMO, status: 429, kind: "rate", team: "dev" }) + "\n";
  fs.appendFileSync(f, ev() + ev());
  await d.liveFailures();
  assert.equal(t.models.agents.qa, NEMO, "due soli errori: ancora niente");
  fs.appendFileSync(f, ev());
  await d.liveFailures();
  for (const role of ["reviewer", "qa", "security"]) {
    assert.ok(!/nemotron/.test(t.models.agents[role]), role);
    assert.ok(!/:free$/.test(t.models.agents[role]), "mai un gratuito");
  }
  assert.equal(t.models.agents.backend, D, "gli autori non si toccano");
  assert.deepEqual(engine.snapshotRuleErrors(t), []);
  assert.deepEqual(other.models.agents.qa, H, "l'altro task non usava quel modello");
  assert.ok(raised.some((r) => /t82.*non risponde.*passano a/.test(r.t)), JSON.stringify(raised));
  assert.ok(logs.some((l) => /\[t82\] failover:/.test(l)));
  assert.ok(t.pendingModels?.qa, "l'agente si riavvia col modello nuovo");
});

test("task in corso, 402 senza alcun sostituto valido: lo dice una volta sola", async () => {
  reset();
  const { d, raised } = make(new Set([D, I, H, K]));
  const t = taskWith("t90");
  d.tasks.set("t90", t);
  const f = path.join(HOME, "availability.jsonl");
  const line = JSON.stringify({ at: Date.now(), model: NEMO, status: 402, kind: "credit", team: "dev" }) + "\n";
  fs.appendFileSync(f, line);
  await d.liveFailures();
  fs.appendFileSync(f, line);
  await d.liveFailures();
  assert.equal(t.models.agents.qa, NEMO);
  assert.equal(raised.filter((r) => /no valid replacement for/.test(r.t)).length, 1);
});

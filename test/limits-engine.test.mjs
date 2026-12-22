import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openLimitsHold, resumeLimits } from "../src/engine.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(fs.readFileSync(path.join(root, "config", "limits.json"), "utf8"));

const engine = await import("../src/engine.mjs");
const { createTask, grantLimits, answerLimits } = engine;

const playbook = {
  id: "t159", title: "Prova limiti",
  steps: [
    { id: "backend", role: "backend", needs: [] },
    { id: "frontend", role: "frontend", needs: ["backend"] },
  ],
};

function makeTask({ level = 2, field = "stepTokens", observed = 13000000, from = 12000000, extraPending = false } = {}) {
  const { task } = createTask(structuredClone(playbook), { project: root, team: "dev" });
  const pending = {
    id: "lim-t1-backend-stepTokens-1", kind: "limits", field, role: "backend", step: "backend",
    level, round: level - 1, observed, from, ceiling: config.fields[field].levels["L" + level],
    question: "qualer margine?", createdAt: "2026-01-01T00:00:00.000Z",
    proposals: [
      { id: "grant", action: "grant", level: 3, field, to: config.fields[field].levels.L3, amount: config.fields[field].levels.L3 - from, why: "Margine L3 configurato", closeTask: false },
      { id: "split", action: "split", tasks: [{ title: "Parte uno" }, { title: "Parte due" }] },
      { id: "postpone", action: "postpone", task: { title: "Rimandato" } },
      { id: "cancel", action: "cancel" },
    ],
  };
  task.pending = pending;
  task.status = level <= 2 ? "waiting_decision" : "waiting_user";
  const st = task.steps.backend;
  st.status = "blocked"; st.blockedPhase = "working"; st.blockReason = "tetto superato";
  st.blockedBy = { kind: "limits", level, role: "backend", field, pending: pending.id };
  if (extraPending) {
    const p2 = { ...pending, id: "lim-t1-frontend-stepTokens-2", step: "frontend", role: "frontend", level: 3 };
    const s2 = task.steps.frontend;
    s2.status = "blocked"; s2.blockedPhase = "working"; s2.blockReason = "tetto";
    s2.blockedBy = { kind: "limits", level: 3, role: "frontend", field, pending: p2.id };
    task.limitsPending = [pending, p2];
  } else task.limitsPending = [pending];
  return task;
}

const clone = (t) => structuredClone(t);
function expectError(task, fn, code) {
  const before = clone(task);
  const r = fn();
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.code, code, JSON.stringify(r));
  assert.ok(r.error);
  assert.deepEqual(r.effects, []);
  assert.deepEqual(task, before, "errore deve essere atomico");
  return r;
}

test("grantLimits OK L2: ledger 11 chiavi, ripresa mirata, running", () => {
  const task = makeTask({ level: 2 });
  const r = grantLimits(task, { level: 2, field: "stepTokens", why: "il margine chiude e consegna il task", by: "orchestrator", closeTask: true }, { config });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.code, undefined);
  assert.equal(task.grants.length, 1);
  const g = task.grants[0];
  assert.deepEqual(Object.keys(g).sort(), ["amount", "at", "by", "field", "from", "id", "level", "role", "to", "why", "round"].sort());
  assert.equal(g.level, 2); assert.equal(g.round, 2); assert.equal(g.by, "orchestrator"); assert.equal(g.role, "backend");
  assert.equal(g.from, 12000000); assert.equal(g.to, 16000000); assert.equal(g.amount, 4000000);
  assert.equal(task.pending, null); assert.equal(task.status, "running");
  assert.notEqual(task.steps.backend.status, "blocked");
  assert.equal(task.steps.backend.blockedBy, undefined);
});

test("grantLimits OK con amount esplicito", () => {
  const task = makeTask({ level: 1, from: 8000000, observed: 9000000 });
  const r = grantLimits(task, { level: 1, field: "stepTokens", amount: 2000000, why: "serve per finire", by: "cto" }, { config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.grants[0].to, 10000000); assert.equal(task.grants[0].amount, 2000000);
  assert.equal(task.grants[0].round, 1);
});

test("grantLimits errori atomici: nessun pending", () => {
  const { task } = createTask(structuredClone(playbook), { project: root, team: "dev" });
  expectError(task, () => grantLimits(task, { level: 2, field: "stepTokens", why: "chiude", by: "x" }, { config }), "LIMIT_PENDING_MISSING");
});

test("grantLimits errori atomici: level mismatch / esaurito, role-field mismatch, input", () => {
  let task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 1, field: "stepTokens", why: "chiude", by: "x", closeTask: true }, { config }), "LIMIT_ROLE_MISMATCH");
  task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 4, field: "stepTokens", why: "chiude", by: "x", closeTask: true }, { config }), "LIMIT_LEVEL_EXHAUSTED");
  task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 2, field: "stepTokens", role: "frontend", why: "chiude", by: "x", closeTask: true }, { config }), "LIMIT_ROLE_MISMATCH");
  task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 2, field: "taskTokens", why: "chiude", by: "x", closeTask: true }, { config }), "LIMIT_ROLE_MISMATCH");
  task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 2, field: "stepTokens", to: 1, amount: 1, why: "chiude", by: "x", closeTask: true }, { config }), "LIMIT_INPUT_INVALID");
  task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 2, field: "stepTokens", why: "  ", by: "x", closeTask: true }, { config }), "LIMIT_INPUT_INVALID");
  task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 2, field: "stepTokens", why: "chiude", by: "x", closeTask: true, pendingId: "altra" }, { config }), "LIMIT_INPUT_INVALID");
  task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 2, field: "bogus", why: "chiude", by: "x", closeTask: true }, { config }), "LIMIT_INPUT_INVALID");
});

test("grantLimits errori atomici: to<=from, to<observed, to>ceiling", () => {
  let task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 2, field: "stepTokens", to: 12000000, why: "chiude", by: "x", closeTask: true }, { config }), "LIMIT_CAP_EXCEEDED");
  task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 2, field: "stepTokens", to: 12500000, why: "chiude", by: "x", closeTask: true }, { config }), "LIMIT_CAP_EXCEEDED");
  task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 2, field: "stepTokens", to: 17000000, why: "chiude", by: "x", closeTask: true }, { config }), "LIMIT_CAP_EXCEEDED");
});

test("grantLimits L2: why generica senza closeTask -> LIMITED_CLOSE", () => {
  const task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 2, field: "stepTokens", why: "serve più margine per continuare", by: "orchestrator" }, { config }), "LIMIT_CLOSE_JUSTIFICATION_REQUIRED");
});

test("grantLimits: secondo pending promosso, stato resta waiting_user", () => {
  const task = makeTask({ level: 2, extraPending: true });
  const r = grantLimits(task, { level: 2, field: "stepTokens", why: "chiude il task", by: "orchestrator", closeTask: true }, { config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.pending.id, "lim-t1-frontend-stepTokens-2");
  assert.equal(task.status, "waiting_user");
  assert.equal(task.steps.frontend.status, "blocked");
});

test("answerLimits resume: oltre tetto -> LIMIT_STILL_EXCEEDED; rientrato -> running senza grant", () => {
  let task = makeTask({ level: 3 });
  expectError(task, () => answerLimits(task, { action: "resume", by: "owner" }, { config }), "LIMIT_STILL_EXCEEDED");
  task = makeTask({ level: 3, observed: 11000000 });
  const r = answerLimits(task, { action: "resume", by: "owner" }, { config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.status, "running"); assert.equal(task.pending, null);
  assert.equal(task.grants?.length ?? 0, 0);
});

test("answerLimits grant solo L3; L2 -> LIMIT_ROLE_MISMATCH", () => {
  let task = makeTask({ level: 2 });
  expectError(task, () => answerLimits(task, { action: "grant", proposalId: "grant", by: "orchestrator" }, { config }), "LIMIT_ROLE_MISMATCH");
  task = makeTask({ level: 3 });
  const r = answerLimits(task, { action: "grant", proposalId: "grant", by: "owner" }, { config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.grants[0].level, 3); assert.equal(task.grants[0].round, 3); assert.equal(task.grants[0].by, "owner");
  assert.equal(task.status, "running");
});

test("answerLimits: proposalId inesistente/conflitto, action non valida", () => {
  let task = makeTask({ level: 3 });
  expectError(task, () => answerLimits(task, { action: "cancel", proposalId: "nope", by: "x" }, { config }), "LIMIT_PROPOSAL_INVALID");
  task = makeTask({ level: 3 });
  expectError(task, () => answerLimits(task, { action: "cancel", proposalId: "split", by: "x" }, { config }), "LIMIT_PROPOSAL_INVALID");
  task = makeTask({ level: 3 });
  expectError(task, () => answerLimits(task, { action: "bogus", by: "x" }, { config }), "LIMIT_INPUT_INVALID");
});

test("answerLimits cancel: cancelled, followupIds=[]", () => {
  const task = makeTask({ level: 3 });
  const r = answerLimits(task, { action: "cancel", proposalId: "cancel", by: "owner" }, { config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.status, "cancelled"); assert.equal(task.pending, null);
  assert.deepEqual(task.followupIds, []); assert.deepEqual(r.followupIds, []);
});

test("answerLimits split: <2 titoli -> LIMIT_SPLIT_INVALID atomico; >=2 -> successori creati, origine cancelled", () => {
  let task = makeTask({ level: 3 });
  expectError(task, () => answerLimits(task, { action: "split", tasks: [{ title: "uno" }], by: "x" }, { config }), "LIMIT_SPLIT_INVALID");
  const created = [];
  const fn = (pb, meta) => { const c = createTask(pb, meta); created.push(c); return c; };
  task = makeTask({ level: 3 });
  const r = answerLimits(task, { action: "split", tasks: [{ title: "Uno", description: "d1" }, { title: "Due" }], by: "owner" }, { config, createTask: fn });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(created.length, 2);
  assert.equal(task.status, "cancelled"); assert.equal(task.followupIds.length, 2);
  for (const c of created) { assert.equal(c.task.project, root); assert.equal(c.task.team, "dev"); assert.equal(c.task.port, task.port ?? c.task.port); }
});

test("answerLimits split: followupIds reali da createTask di default, atomicita' su creazione fallita", () => {
  let task = makeTask({ level: 3 }); task.id = "t1"; task.title = "Origine";
  const r = answerLimits(task, { action: "split", tasks: [{ title: "Uno" }, { title: "Due" }], by: "owner" }, { config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.followupIds.length, 2); assert.ok(r.followupIds.every((id) => typeof id === "string" && id));
  assert.deepEqual(task.followupIds, r.followupIds);
  task = makeTask({ level: 3 });
  expectError(task, () => answerLimits(task, { action: "split", tasks: [{ title: "Uno" }, { title: "Due" }], by: "owner" }, { config, createTask: (pb, meta) => { if (meta.title === "Due") throw new Error("boom"); return createTask(pb, { ...meta, id: "ok-1" }); } }), "LIMIT_INPUT_INVALID");
});

test("grantLimits: config/team non validi -> errore atomico, niente throw", () => {
  let task = makeTask({ level: 2 });
  expectError(task, () => grantLimits(task, { level: 2, field: "stepTokens", why: "chiude", by: "x", closeTask: true }, { config: { bogus: 1 } }), "LIMIT_INPUT_INVALID");
  task = makeTask({ level: 2 }); task.team = "BAD TEAM!";
  expectError(task, () => grantLimits(task, { level: 2, field: "stepTokens", why: "chiude", by: "x", closeTask: true }, { config }), "LIMIT_INPUT_INVALID");
});

test("grantLimits: pending solo su task.pending (fuori limitsPending) -> ripresa reale", () => {
  const task = makeTask({ level: 2 }); task.limitsPending = [];
  const r = grantLimits(task, { level: 2, field: "stepTokens", why: "chiude e consegna", by: "orchestrator", closeTask: true }, { config });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(task.status, "running"); assert.ok(r.effects.length >= 1);
});

test("grantLimits legacy taskTokens {tokens,reason}: ledger unico senza extraTokens (t162), alias XOR", () => {
  let task = makeTask({ level: 3, field: "taskTokens", from: 30_000_000, observed: 31_000_000 });
  const r = grantLimits(task, { level: 3, field: "taskTokens", why: "chiude il task", by: "owner", tokens: 5_000_000, reason: "consegno oggi" }, { config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(!task.extraTokens, "nessun extraTokens: canale rimosso, solo ledger");
  assert.equal(task.grants.length, 1); assert.deepEqual(Object.keys(task.grants[0]).sort(), ["amount","at","by","field","from","id","level","role","to","why","round"].sort());
  assert.equal(task.grants[0].to, 35_000_000); assert.equal(task.grants[0].amount, 5_000_000);
  // to esplicito non-token: niente extraTokens aggiuntivo.
  task = makeTask({ level: 3, field: "taskTokens", from: 30_000_000, observed: 31_000_000 });
  const r2 = grantLimits(task, { level: 3, field: "taskTokens", amount: 4_000_000, why: "chiude il task", by: "owner" }, { config });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.ok(!task.extraTokens, "amount esplicito non tocca extraTokens");
  // XOR violati e cap legacy.
  task = makeTask({ level: 3, field: "taskTokens", from: 30_000_000, observed: 31_000_000 });
  expectError(task, () => grantLimits(task, { level: 3, field: "taskTokens", amount: 1000, tokens: 1000, why: "x chiude", by: "o" }, { config }), "LIMIT_INPUT_INVALID");
  expectError(task, () => grantLimits(task, { level: 3, field: "taskTokens", tokens: 11_000_000, reason: "supera cap legacy", why: "supera cap legacy", by: "o" }, { config }), "LIMIT_CAP_EXCEEDED");
});

test("findOpenLimits: task.pending se kind limits, altrimenti primo limitsPending", () => {
  const task = makeTask({ level: 2 });
  assert.equal(engine.findOpenLimits(task), task.pending);
  const t2 = makeTask({ level: 2 }); t2.pending = null;
  assert.equal(engine.findOpenLimits(t2), t2.limitsPending[0]);
  const t3 = makeTask({ level: 2 }); t3.pending = null; t3.limitsPending = [];
  assert.equal(engine.findOpenLimits(t3), null);
});

test("answerLimits split con altra attesa: promuove la seconda, non cancelled", () => {
  const task = makeTask({ level: 3, extraPending: true });
  const r = answerLimits(task, { action: "split", tasks: [{ title: "A" }, { title: "B" }], by: "owner" }, { config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.followupIds.length, 2);
  assert.equal(task.status, "waiting_user", "seconda attesa L3 attiva");
  assert.equal(task.pending?.id, "lim-t1-frontend-stepTokens-2");
  assert.equal(task.steps.frontend.status, "blocked");
  const sm = engine.summarize(task);
  assert.deepEqual(Object.keys(sm.pending).sort(), ["kind","label"]);
});

test("answerLimits cancel con altra attesa: promuove, followupIds resta []", () => {
  const task = makeTask({ level: 3, extraPending: true });
  const r = answerLimits(task, { action: "cancel", by: "owner" }, { config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(task.followupIds, []);
  assert.equal(task.pending?.id, "lim-t1-frontend-stepTokens-2");
  assert.equal(task.status, "waiting_user");
});

test("answerLimits grant: due attese -> promuove la successiva, stato resta in attesa", () => {
  const task = makeTask({ level: 3 });
  const second = { ...task.steps.backend.blockedBy, pending: "lim-second", step: "other" };
  task.limitsPending = [task.pending, { id: "lim-second", kind: "limits", field: "stepTokens", role: "backend", step: "other", level: 2, round: 1, observed: 100, from: 8000000, ceiling: 16000000, question: "q2", proposals: [] }];
  task.steps.other = { status: "blocked", blockedBy: { ...second, kind: "limits" } };
  const r = answerLimits(task, { action: "grant", to: 20000000, why: "motivo pieno", by: "owner" }, { config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.status, "waiting_decision"); assert.equal(task.pending.id, "lim-second");
  assert.equal(task.steps.other.status, "blocked");
  assert.ok(Array.isArray(r.effects));
});

test("answerLimits grant: due attese, promosso il prossimo pending con status status", () => {
  const task = makeTask({ level: 3 }); task.id = "t1"; task.title = "Origine";
  const summ = engine.summarize?.(task);
  // draft engine: summarize non espone run-state; status via proprietà task dirette
  assert.equal(task.status, "waiting_user");
  const second = { ...task.steps.backend.blockedBy, pending: "lim-second", step: "other" };
  task.limitsPending = [task.pending, { id: "lim-second", kind: "limits", field: "stepTokens", role: "backend", step: "other", level: 2, round: 1, observed: 100, from: 8000000, ceiling: 16000000, question: "q2", proposals: [] }];
  task.steps.other = { status: "blocked", blockedBy: { ...second, kind: "limits" } };
  const r = answerLimits(task, { action: "grant", to: 20000000, why: "motivo pieno", by: "owner" }, { config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.pending.id, "lim-second"); assert.equal(task.status, "waiting_decision");
  assert.equal(engine.summarize(task).status, "waiting_decision");
});

test("answerLimits split: seconda create fallisce -> compensazione (rimossi 1, origine intatta)", () => {
  const created = []; const removed = [];
  let n = 0;
  const fn = (pb, meta) => { n += 1; if (n === 2) throw new Error("boom create"); const c = createTask(pb, meta); created.push(c.task ?? c); return c; };
  const task = makeTask({ level: 3 });
  const before = structuredClone(task);
  const r = answerLimits(task, { action: "split", tasks: [{ title: "A" }, { title: "B" }], by: "owner", onRemove: (s) => removed.push(s.id) }, { config, createTask: fn });
  assert.equal(r.ok, false); assert.equal(r.code, "LIMIT_INPUT_INVALID"); assert.match(r.error, /fallita/);
  assert.equal(created.length, 1); assert.deepEqual(removed, [created[0].id]);
  assert.equal(created[0].status, "cancelled");
  assert.equal(task.status, before.status); assert.deepEqual(task.pending, before.pending);
  assert.ok(!task.followupIds, "nessun followupIds sull'origine");
  assert.deepEqual(task.grants ?? [], before.grants ?? []);
});

// t162 (a): proroga L1 senza pending limits usa la primitiva unica (grant ledger) via flush.
test("grantTaskTokens con altro pending attivo: ledger ok, attesa intatta (t162 c)", () => {
  const task = makeTask({ level: 2, field: "stepTokens", observed: 9_000_000, from: 8_000_000 });
  const pid = task.pending.id;
  const r = engine.grantTaskTokens(task, { tokens: 2_000_000, by: "cto", why: "ultimo giro per chiudere il task", step: "backend", config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.grants.length, 1); assert.equal(task.grants[0].field, "taskTokens");
  assert.ok(!task.extraTokens);
  assert.equal(task.pending?.id, pid, "l'attesa stepTokens resta attiva dopo il grant sintetico");
  assert.equal(task.status, "waiting_decision");
});

test("grantTaskTokens senza pending limits: grant ledger L1, mai extraTokens", () => {
  const { task } = createTask(structuredClone(playbook), { project: root, team: "dev", title: "Proroga L1" });
  if (!engine.grantTaskTokens) throw new Error("primitiva unica grantTaskTokens assente");
  const r = engine.grantTaskTokens(task, { tokens: 2_000_000, step: "backend", by: "cto", why: "ultimo giro per chiudere il task", config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.grants?.length, 1);
  assert.equal(task.grants[0].level, 1); assert.equal(task.grants[0].by, "cto");
  assert.equal(task.grants[0].field, "taskTokens"); assert.equal(task.grants[0].amount, 2_000_000);
  assert.ok(!task.extraTokens, "nessun extraTokens: solo ledger");
  assert.equal(task.steps.backend.status, "working", "ripreso dal cuore limits, non dal retry globale");
});

test("grantTaskTokens con pending taskTokens L2: grant su quello, extraTokens intatto", () => {
  const task = makeTask({ level: 2, field: "taskTokens", observed: 50_000_000, from: 45_000_000 });
  const beforeExtra = task.extraTokens ?? 0;
  const r = engine.grantTaskTokens(task, { tokens: 5_000_000, step: "backend", by: "cto", why: "chiude il task", config });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.grants?.length, 1); assert.equal(task.grants[0].level, 2);
  assert.equal(task.extraTokens ?? 0, beforeExtra, "extraTokens rimossi come canale: mai toccato");
});

test("A1 primitive: openLimitsHold/resumeLimits esportate da engine, schema limitsPending array", () => {
  assert.equal(typeof openLimitsHold, "function");
  assert.equal(typeof resumeLimits, "function");
  assert.equal(typeof engine.openLimitsHold, "function");
  assert.equal(typeof engine.resumeLimits, "function");
  const { task } = createTask(structuredClone(playbook), { project: root, team: "dev" });
  task.id = "t1";
  task.steps.backend.status = "blocked"; task.steps.backend.blockedPhase = "working";
  const r = openLimitsHold(task, "backend", { field: "stepTokens", observed: 100, from: 50, ceiling: 200, question: "q", now: "2026-01-01T00:00:00.000Z" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(Array.isArray(task.limitsPending), "limitsPending deve essere un array");
  assert.equal(task.limitsPending.length, 1);
  assert.equal(task.limitsPending[0].kind, "limits");
  assert.equal(task.limitsPending[0], r.pending);
  assert.equal(task.pending, r.pending);
  assert.equal(task.steps.backend.blockedBy.pending, r.pending.id);
});

test("A1 primitive: openLimitsHold level clamp(stepExtra+1,1,3) e preserva blockedBy non-limits", () => {
  for (const [extra, level] of [[undefined, 1], [0, 1], [1, 2], [1.5, 2], [2, 3], [5, 3]]) {
    const { task } = createTask(structuredClone(playbook), { project: root, team: "dev" });
    task.id = "t1";
    if (extra !== undefined) task.stepExtra = { backend: extra };
    task.steps.backend.status = "blocked"; task.steps.backend.blockedPhase = "working";
    const r = openLimitsHold(task, "backend", { field: "stepTokens", observed: 13000000, from: 12000000, ceiling: 16000000, question: "margine?", now: "2026-01-01T00:00:00.000Z" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.pending.level, level, `stepExtra ${extra}`);
    assert.equal(r.pending.round, level - 1);
    assert.equal(r.pending.role, "backend");
    assert.deepEqual(task.steps.backend.blockedBy, { kind: "limits", level, role: "backend", field: "stepTokens", pending: r.pending.id });
    assert.equal(task.status, level >= 3 ? "waiting_user" : "waiting_decision");
    const before = clone(task);
    const again = openLimitsHold(task, "backend", { field: "stepTokens", now: "2026-02-02T00:00:00.000Z" });
    assert.equal(again.ok, true); assert.equal(again.pending, r.pending);
    assert.deepEqual(task, before, "idempotenza: nessuna mutazione, nessun duplicato");
    assert.equal(task.limitsPending.length, 1);
  }

  const { task } = createTask(structuredClone(playbook), { project: root, team: "dev" });
  task.id = "t1";
  task.steps.backend.status = "blocked";
  const foreignBlock = { kind: "independence", control: "gate", role: "reviewer", at: "2026-01-01T00:00:00.000Z" };
  task.steps.backend.blockedBy = foreignBlock;
  const foreignPending = { kind: "approval", step: "frontend", label: "ok umano" };
  task.pending = foreignPending; task.status = "waiting_user"; task.limitsPending = [];
  const before = clone(task);
  const r = openLimitsHold(task, "backend", { field: "stepTokens", observed: 1, from: 0, ceiling: 10 });
  assert.equal(r.ok, false); assert.equal(r.code, "LIMIT_HOLD_FOREIGN"); assert.ok(r.error); assert.deepEqual(r.effects, []);
  assert.deepEqual(task, before, "blockedBy non-limits e attesa altrui intatti");

  const other = makeTask({ level: 3, extraPending: true });
  other.steps.backend.status = "blocked"; delete other.steps.backend.blockedBy; other.steps.backend.blockedPhase = "working";
  const beforeOther = clone(other);
  const hold = openLimitsHold(other, "backend", { field: "stepTokens", observed: 1, from: 0, ceiling: 10, now: "2026-01-01T00:00:00.000Z" });
  assert.equal(hold.ok, true, JSON.stringify(hold));
  assert.deepEqual(other.pending, beforeOther.pending, "pending altrui intatto");
  assert.equal(other.status, beforeOther.status, "status altrui intatto");
  assert.deepEqual(other.limitsPending.find((p) => p.id === beforeOther.pending.id), beforeOther.pending);
});

test("A1 primitive: resumeLimits riprende solo blockedBy della propria attesa e lascia pending/status altrui, attend end multiple promosse", () => {
  const task = makeTask({ level: 3, extraPending: true });
  const own = task.pending;
  const p2 = task.limitsPending[1];
  const p3 = { ...p2, id: "lim-t1-docs-stepTokens-2", step: "docs", role: "backend", level: 2, round: 1 };
  task.playbook.steps.push({ id: "docs", role: "backend", needs: [] });
  task.steps.docs = { status: "blocked", round: 0, escalations: 0, feedback: [], summary: "", files: [], authorModels: [], advisorModels: [], blockedPhase: "working", blockedBy: { kind: "limits", level: 2, role: "backend", field: "stepTokens", pending: p3.id } };
  task.limitsPending = [own, p2, p3];
  const frontendBefore = clone(task.steps.frontend);
  const summaryKeys = Object.keys(engine.summarize(task)).sort();

  const mismatch = expectError(task, () => resumeLimits(task, "lim-second-inesistente"), "LIMIT_RESUME_MISMATCH");
  assert.ok(mismatch.error);
  const wrongOwner = clone(task);
  wrongOwner.steps.frontend.blockedBy.pending = "lim-altro";
  expectError(wrongOwner, () => resumeLimits(wrongOwner, p2), "LIMIT_RESUME_MISMATCH");
  const wrongKind = clone(task);
  wrongKind.steps.backend.blockedBy = { kind: "independence", control: "gate", role: "reviewer" };
  expectError(wrongKind, () => resumeLimits(wrongKind, own), "LIMIT_RESUME_MISMATCH");

  const r = resumeLimits(task, own.id);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.notEqual(task.steps.backend.status, "blocked");
  assert.equal(task.steps.backend.blockedBy, undefined);
  assert.deepEqual(task.steps.frontend, frontendBefore, "passo di attesa altrui intatto");
  assert.equal(task.pending, p2, "promossa la successiva");
  assert.equal(task.status, "waiting_user");
  assert.deepEqual(task.limitsPending, [p2, p3]);
  assert.deepEqual(Object.keys(engine.summarize(task)).sort(), summaryKeys, "summarize invariato nella forma");

  const r2 = resumeLimits(task, p2);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(task.pending, p3);
  assert.equal(task.status, "waiting_decision");
  assert.deepEqual(task.limitsPending, [p3]);

  // Attesa altrui (non-limits) in task.pending: resume della propria non la tocca.
  const t2 = makeTask({ level: 3, extraPending: true });
  const own2 = t2.limitsPending[0];
  const next = t2.limitsPending[1];
  const foreign = { kind: "approval", step: "frontend", label: "ok umano" };
  t2.pending = foreign; t2.status = "waiting_user";
  const nextBefore = clone(next);
  const rr = resumeLimits(t2, own2);
  assert.equal(rr.ok, true, JSON.stringify(rr));
  assert.equal(t2.pending, foreign, "pending altrui intatto");
  assert.equal(t2.status, "waiting_user", "status altrui intatto");
  assert.deepEqual(t2.limitsPending, [next]);
  assert.deepEqual(next, nextBefore, "altra attesa immutata");
  assert.notEqual(t2.steps.backend.status, "blocked");
  assert.equal(t2.steps.frontend.status, "blocked");
});

test("A1 primitive: resumeLimits e grantLimits dopo reload JSON confrontano pending per id", () => {
  const task = makeTask({ level: 3, extraPending: true });
  const reloaded = JSON.parse(JSON.stringify(task));
  assert.notEqual(reloaded.pending, reloaded.limitsPending[0], "reload: cloni distinti con stesso id");
  const ownId = reloaded.pending.id;
  const next = reloaded.limitsPending[1];
  const r = resumeLimits(reloaded, reloaded.pending);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(reloaded.pending, next, "promossa la successiva, non la risolta");
  assert.deepEqual(reloaded.limitsPending, [next]);
  assert.equal(reloaded.status, "waiting_user");
  assert.notEqual(reloaded.steps.backend.status, "blocked");
  assert.equal(reloaded.steps.backend.blockedBy, undefined);

  const reloadedId = JSON.parse(JSON.stringify(task));
  const nextId = reloadedId.limitsPending[1];
  const rId = resumeLimits(reloadedId, ownId);
  assert.equal(rId.ok, true, JSON.stringify(rId));
  assert.equal(reloadedId.pending, nextId);
  assert.deepEqual(reloadedId.limitsPending, [nextId]);

  const reloadedGrant = JSON.parse(JSON.stringify(makeTask({ level: 2 })));
  const g = grantLimits(reloadedGrant, { level: 2, field: "stepTokens", why: "il margine chiude e consegna il task", by: "orchestrator", closeTask: true }, { config });
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(reloadedGrant.pending, null, "nessun pending risolto promosso");
  assert.deepEqual(reloadedGrant.limitsPending, []);
  assert.equal(reloadedGrant.status, "running");
});

test("t196 H1: retry() non riapre attese limits aperte; grant sintetico non tocca passo di altra attesa", () => {
  const task = makeTask({ level: 2 });
  task.steps.frontend.status = "blocked"; task.steps.frontend.blockedPhase = "working";
  task.steps.frontend.blockedBy = { kind: "cap" };
  const r = engine.retry(task, "nota");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.steps.backend.status, "blocked", "passo in attesa limits non riaperto da retry globale");
  assert.equal(task.steps.backend.blockedBy.pending, task.pending.id);
  assert.equal(task.steps.frontend.status, "queued", "passo cap-blocked ripreso come prima");
  const onlyLimits = clone(task); onlyLimits.steps.frontend.status = "queued"; delete onlyLimits.steps.frontend.blockedBy;
  const noLimits = engine.retry(onlyLimits, "x");
  assert.equal(noLimits.ok, false, "nessun passo riapribile: solo attesa limits");
  assert.equal(onlyLimits.steps.backend.status, "blocked");
  // grant sintetico taskTokens su step con attesa limits aperta (altro campo): non risume
  const t2 = makeTask({ level: 2 });
  const g = engine.grantTaskTokens(t2, { tokens: 2_000_000, by: "cto", why: "chiude il task", step: "backend", config, level: 1, observed: 1_000_000 });
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(t2.steps.backend.status, "blocked", "attesa stepTokens intatta dopo grant sintetico taskTokens");
  assert.equal(t2.steps.backend.blockedBy.pending, t2.pending.id);
  assert.equal(t2.pending.id, "lim-t1-backend-stepTokens-1");
});

test("answerLimits postpone: un successore con titolo proposta o origine", () => {
  const created = [];
  const fn = (pb, meta) => { const c = createTask(pb, meta); created.push(c); return c; };
  const task = makeTask({ level: 2 });
  const r = answerLimits(task, { action: "postpone", proposalId: "postpone", by: "orchestrator" }, { config, createTask: fn });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(created.length, 1); assert.equal(created[0].task.title, "Rimandato");
  assert.equal(task.status, "cancelled"); assert.equal(task.followupIds.length, 1);
  const task2 = makeTask({ level: 2 }); task2.title = "Titolo origine";
  const r2 = answerLimits(task2, { action: "postpone", by: "orchestrator" }, { config, createTask: fn });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(created.at(-1).task.title, "Titolo origine", "senza proposalId riusa titolo origine (contratto)");
});

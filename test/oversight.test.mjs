import test from "node:test";
import assert from "node:assert/strict";
import { liveSummary, checkAssignment, checkTask, assignmentDue, stepEstimateMin, taskEstimateMin } from "../src/oversight.mjs";

const MIN = 60_000;
const opt = { margin: 10 * MIN, answer: 5 * MIN };

test("stime: dal playbook, con un valore di ripiego", () => {
  const pb = { taskLimitMin: 60, steps: [{ id: "plan", limitMin: 10 }, { id: "backend", limitMin: 30 }, { id: "x" }] };
  assert.equal(stepEstimateMin(pb, "backend"), 30);
  assert.equal(stepEstimateMin(pb, "x"), 15);
  assert.equal(stepEstimateMin(pb, "boh"), 15);
  assert.equal(taskEstimateMin(pb), 60);
});

test("incarico: nessuna domanda prima di stima + 10 minuti, poi il manager chiede conto", () => {
  const a = { since: 0, estimateMin: 30 };
  assert.equal(checkAssignment(a, 39 * MIN, opt).action, "none");
  assert.equal(checkAssignment(a, 41 * MIN, opt).action, "ask");
});

test("incarico: la previsione dell'agente sposta la scadenza", () => {
  const a = { since: 0, estimateMin: 30, progress: { at: 20 * MIN, percent: 40, remainingMin: 40 } };
  assert.equal(assignmentDue(a), 60 * MIN);
  assert.equal(checkAssignment(a, 69 * MIN, opt).action, "none");
  assert.equal(checkAssignment(a, 71 * MIN, opt).action, "ask");
});

test("incarico: silenzio dopo la richiesta, avanzamento fermo, risposta valida", () => {
  const base = { since: 0, estimateMin: 10, askedAt: 25 * MIN };
  assert.equal(checkAssignment(base, 27 * MIN, opt).action, "none");
  assert.equal(checkAssignment(base, 31 * MIN, opt).action, "silent");
  const fermo = { ...base, askedPercent: 50, progress: { at: 26 * MIN, percent: 50, remainingMin: 5 } };
  assert.equal(checkAssignment(fermo, 27 * MIN, opt).action, "stalled");
  const ok = { ...base, askedPercent: 30, progress: { at: 26 * MIN, percent: 60, remainingMin: 20 } };
  assert.equal(checkAssignment(ok, 27 * MIN, opt).action, "answered");
});

test("task: l'orchestratore viene avvisato una volta, dopo stima + 10 minuti, e non per i passi bloccati", () => {
  const t = { status: "running", activeMs: 0, createdAt: new Date(0).toISOString(), playbook: { taskLimitMin: 60, steps: [] }, steps: { a: { status: "running" } } };
  assert.equal(checkTask({ ...t, activeMs: 69 * MIN }, 1e12, { margin: 10 * MIN }).action, "none");
  assert.equal(checkTask(t, 1e12, { margin: 10 * MIN }).action, "none"); // vecchio ma mai lavorato: non è in ritardo
  const r = checkTask({ ...t, activeMs: 80 * MIN }, 80 * MIN, { margin: 10 * MIN });
  assert.equal(r.action, "overdue");
  assert.equal(checkTask({ ...t, activeMs: 80 * MIN, overdueNotifiedAt: 79 * MIN }, 80 * MIN + 1, { margin: 10 * MIN }).action, "none");
  assert.equal(checkTask({ ...t, activeMs: 80 * MIN, steps: { a: { status: "blocked" } } }, 80 * MIN).action, "none");
});

test("elenco per l'orchestratore: solo i task vivi, una riga ciascuno, ben sotto i 12k caratteri", () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ id: `t${i}`, title: "x".repeat(500), status: i < 5 ? "running" : "done", steps: { a: { status: i === 0 ? "blocked" : "done", reason: "y".repeat(900) } }, diary: Array(500).fill("riga lunga") }));
  const r = liveSummary(many);
  assert.equal(r.conclusi, 195);
  assert.equal(r.vivi.length, 5);
  assert.ok(r.vivi[0].bloccato[0].length < 170);
  assert.ok(JSON.stringify(r).length < 3000, "l'elenco intero occupava decine di migliaia di token");
});

// Baseline e stabilità: snapshot, due giri, freeze; instabilità ⇒ baseline riparte (K6).
import test from "node:test";
import assert from "node:assert/strict";
import { approveProofs, planProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.YANO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "yano-engstab-home-"));
const { ROOT, readJson } = await import("../src/config.mjs");
const engine = await import("../src/engine.mjs");
const playbook = readJson(path.join(ROOT, "playbooks", "refactoring.json"));
const mk = () => engine.createTask(playbook, { id: "t68", title: "r", description: "", worktree: "/w", port: 3100 }).task;

// Porta il task fino al passo stability (inventario, proposta approvata, baseline approvata).
function toStability(task) {
  engine.inventoryResult(task, "inventory", { complete: true, hash: "h", entries: [{ id: "e1" }] });
  engine.submit(task, "architect", { assignmentId: task.assignments.architect.id, verdict: "done", summary: "p", paths: ["src/"], models: ["m/arch"], tests: planProofs(task) });
  engine.submit(task, "cto", { assignmentId: task.assignments.cto.id, verdict: "approved", summary: "ok", models: ["m/cto"] });
  engine.decisionAwait(task, { kind: "proposal", ok: true, by: "ale", blocks: [{ id: "b1", inventory: ["e1"], paths: ["src/"] }] });
  engine.admit(task);
  engine.submit(task, "tester", { assignmentId: task.assignments.tester.id, verdict: "done", summary: "suite", models: ["m/test"] });
  approveProofs(engine, task);
  engine.submit(task, "reviewer", { assignmentId: task.assignments.reviewer.id, verdict: "approved", summary: "ok", models: ["m/rev"] });
}

test("stabilità: due giri uguali ⇒ freeze con runs 2 e record", () => {
  const task = mk();
  toStability(task);
  assert.equal(task.steps.stability.status, "stability");
  const r = engine.stabilityResult(task, "stability", { ok: true, resultsHash: "r", hash: "snap", files: ["e2e/a.spec.js"], repoFiles: ["e2e/a.spec.js"], failures: [], tests: ["t1"] });
  assert.ok(r.ok);
  assert.equal(task.steps.stability.status, "done");
  assert.deepEqual(task.baseline, { at: task.baseline.at, runs: 2, resultsHash: "r", ok: true, failures: [] });
  assert.equal(task.frozen.by, "motore");
  assert.equal(task.frozen.hash, "snap");
  assert.ok(task.history.some((h) => h.type === "freeze"));
});

test("stabilità: esiti diversi ⇒ baseline riparte, nessun gate_failed, a valle pending", () => {
  const task = mk();
  toStability(task);
  const r = engine.stabilityResult(task, "stability", { ok: false, reason: "test instabile: checkout (esito A ≠ B)" });
  assert.ok(r.ok);
  assert.equal(task.frozen, undefined);
  assert.equal(task.baseline, undefined);
  assert.equal(task.steps.stability.status, "pending");
  // Non è un gate: nessuno stato gate_failed da attendere.
  assert.ok(!Object.values(task.steps).some((s) => s.status === "gate_failed"));
  // baseline è tornato indietro con il motivo nei feedback e riparte.
  assert.equal(task.steps.baseline.round, 1);
  assert.ok(task.steps.baseline.feedback.some((f) => /instabile/.test(f)));
  assert.ok(task.assignments.tester, "baseline riparte");
  assert.equal(task.steps.parity.status, "pending");
});

test("stabilità: inventario incompleto ⇒ niente congelamento", () => {
  const task = mk();
  task.steps.stability.status = "stability";
  const r = engine.stabilityResult(task, "stability", { ok: true, hash: "x" });
  assert.ok(r.ok);
  assert.equal(task.steps.stability.status, "blocked");
  assert.equal(task.frozen, undefined);
});

test("stabilità: un bug con test sparito dallo snapshot è un difetto, non un bug ignorato", () => {
  const task = mk();
  toStability(task);
  task.pending = { kind: "bugs", bugs: [{ id: "b1", test: "bug-1", observed: "x", expected: "y" }], label: "x" };
  const r = engine.stabilityResult(task, "stability", { ok: true, resultsHash: "r", hash: "snap", files: ["e2e/a.spec.js"], failures: ["bug-1"], tests: ["altro"] });
  assert.ok(r.ok);
  assert.equal(task.steps.stability.status, "blocked");
  assert.match(task.steps.stability.blockReason, /sparito dallo snapshot/);
});

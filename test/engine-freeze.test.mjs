// Congelamento: file congelati protetti, sblocco solo umano, hash del congelato (K7, K8).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.YANO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "yano-engfreeze-home-"));
const { ROOT, readJson } = await import("../src/config.mjs");
const engine = await import("../src/engine.mjs");
const playbook = readJson(path.join(ROOT, "playbooks", "refactoring.json"));
const mk = () => engine.createTask(playbook, { id: "t68", title: "r", description: "", worktree: "/w", port: 3100 }).task;

// Task pronto per il primo blocco, con la suite congelata.
function frozenTask() {
  const task = mk();
  for (const s of ["inventory", "proposal", "baseline", "stability"]) task.steps[s].status = "done";
  task.frozen = { at: "x", by: "motore", dir: ".yano/refactor/t68/suite/", files: ["e2e/a.spec.js"], repoFiles: ["e2e/a.spec.js"], hash: "h", inventoryHash: "i", blocksHash: "b", tests: ["bug-1"] };
  task.baseline = { at: "x", runs: 2, resultsHash: "r", ok: true, failures: ["bug-1"] };
  task.blocks = { at: "x", hash: "b", list: [{ id: "b1", title: "uno", inventory: [], paths: ["src/"] }] };
  task.cursor = { block: 0, step: 0, at: "x" };
  engine.admit(task);
  return task;
}

test("congelamento: un ruolo diverso da baseline non tocca i file congelati", () => {
  const task = frozenTask();
  assert.equal(task.steps.rewrite.status, "working");
  const r = engine.submit(task, "refactorer", { assignmentId: task.assignments.refactorer.id, verdict: "done", summary: "x", files: ["e2e/a.spec.js"], models: ["m/ref"] });
  assert.equal(r.ok, false);
  assert.match(r.error, /file congelati: e2e\/a\.spec\.js/);
  // L'incarico resta attivo: nessuna consegna consumata.
  assert.ok(task.assignments.refactorer);
});

test("congelamento: lo sblocco richiede un motivo", () => {
  const task = frozenTask();
  assert.equal(engine.unfreeze(task, { by: "ale", why: "" }).error, "manca il motivo");
  assert.equal(engine.unfreeze(task, { by: "ale", why: "x".repeat(200) }).error, "motivo troppo lungo (max 120)");
});

test("congelamento: unfreeze azzera baseline/parity/frozen e rimette baseline in coda", () => {
  const task = frozenTask();
  task.parity = { verdict: "diff" };
  const r = engine.unfreeze(task, { by: "ale", why: "suite da rifare" });
  assert.ok(r.ok);
  assert.equal(task.frozen, undefined);
  assert.equal(task.baseline, undefined);
  assert.equal(task.parity, undefined);
  assert.equal(task.steps.baseline.status, "working"); // queued poi dispatchata
  assert.deepEqual(r.unfrozen, ["e2e/a.spec.js"]);
  assert.equal(task.unfrozen[0].why, "suite da rifare");
});

test("congelamento: nessun file congelato da sbloccare", () => {
  const task = mk();
  assert.equal(engine.unfreeze(task, { by: "ale", why: "x" }).error, "nessun file congelato");
});

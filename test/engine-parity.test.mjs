// Gate di parità: equal ⇒ done; diff ⇒ difetti a rewrite in un solo giro; bloccato (K12).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.YANO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "yano-engpar-home-"));
const { ROOT, readJson } = await import("../src/config.mjs");
const engine = await import("../src/engine.mjs");
const playbook = readJson(path.join(ROOT, "playbooks", "refactoring.json"));
const mk = () => engine.createTask(playbook, { id: "t68", title: "r", description: "", worktree: "/w", port: 3100 }).task;

// Stato tipico al gate: blocchi e scansione/security finiti, manca la parità.
function beforeParity(task) {
  for (const s of ["inventory", "proposal", "baseline", "stability", "rewrite", "blockqa", "scan", "security"]) task.steps[s].status = "done";
  task.steps.parity.status = "parity";
  task.frozen = { at: "x", files: [], repoFiles: [], hash: "h", inventoryHash: "i", blocksHash: "b" };
}

test("parità: referto uguale ⇒ parity done e task.parity equal", () => {
  const task = mk();
  beforeParity(task);
  const coverage = { entries: 2, covered: 2, missing: [] };
  const r = engine.parityResult(task, "parity", { verdict: "equal", coverage, report: "/x/report.json" });
  assert.ok(r.ok);
  assert.equal(task.steps.parity.status, "done");
  assert.equal(task.parity.verdict, "equal");
  assert.deepEqual(task.parity.coverage, coverage);
});

test("parità: un mismatch produce difetti a rewrite in un solo giro", () => {
  const task = mk();
  beforeParity(task);
  const r = engine.parityResult(task, "parity", { verdict: "diff", coverage: { entries: 2, covered: 2, missing: [] }, mismatches: ["test:checkout", "probe:http:ordini", "db:orders"] });
  assert.ok(r.ok);
  assert.equal(task.steps.parity.status, "pending"); // rilasciato dalla barriera
  assert.equal(task.steps.parity.round, 1);
  assert.equal(task.steps.rewrite.round, 1);
  assert.equal(task.steps.rewrite.status, "working"); // torna a lavorare con i difetti
  assert.ok(task.steps.rewrite.feedback.some((f) => /checkout/.test(f)));
  // Non arriva a merge.
  assert.equal(task.steps.merge.status, "pending");
});

test("parità: copertura incompleta ⇒ diff (non equal)", () => {
  const task = mk();
  beforeParity(task);
  engine.parityResult(task, "parity", { verdict: "diff", coverage: { entries: 42, covered: 39, missing: ["a", "b", "c"] }, mismatches: [] });
  assert.equal(task.parity.verdict, "diff");
});

test("parità: referto assente o hash diverso ⇒ bloccato, mai superato", () => {
  const task = mk();
  beforeParity(task);
  const r = engine.parityResult(task, "parity", { verdict: "diff", reason: "snapshot congelato modificato" });
  assert.ok(r.ok);
  assert.equal(task.steps.parity.status, "blocked");
  assert.match(task.steps.parity.blockReason, /snapshot congelato modificato/);
});

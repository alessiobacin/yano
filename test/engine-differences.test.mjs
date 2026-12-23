// Differenze volute: copy conserva, fix corregge, prova basata sul test originale (K13, K14, K15).
import test from "node:test";
import assert from "node:assert/strict";
import { planProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.YANO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "yano-engdiff-home-"));
const { ROOT, readJson } = await import("../src/config.mjs");
const engine = await import("../src/engine.mjs");
const playbook = readJson(path.join(ROOT, "playbooks", "refactoring.json"));
const mk = () => engine.createTask(playbook, { id: "t68", title: "r", description: "", worktree: "/w", port: 3100 }).task;

// Porta il task al passo baseline in lavorazione.
function toBaseline(task) {
  engine.inventoryResult(task, "inventory", { complete: true, hash: "h", entries: [{ id: "e1" }] });
  engine.submit(task, "architect", { assignmentId: task.assignments.architect.id, verdict: "done", summary: "p", paths: ["src/"], models: ["m/arch"], tests: planProofs(task) });
  engine.submit(task, "cto", { assignmentId: task.assignments.cto.id, verdict: "approved", summary: "ok", models: ["m/cto"] });
  engine.decisionAwait(task, { kind: "proposal", ok: true, by: "ale", blocks: [{ id: "b1", inventory: ["e1"], paths: ["src/"] }] });
  engine.admit(task);
}

// Task con la suite già congelata, al primo blocco di riscrittura.
function frozen(t) {
  for (const s of ["inventory", "proposal", "baseline", "stability"]) t.steps[s].status = "done";
  t.frozen = { at: "x", by: "motore", dir: "d", files: ["e2e/a.spec.js"], repoFiles: [], hash: "h", inventoryHash: "i", blocksHash: "b", tests: ["bug-1"] };
  t.baseline = { at: "x", runs: 2, resultsHash: "r", ok: true, failures: ["bug-1"] };
  t.blocks = { at: "x", hash: "b", list: [{ id: "b1", title: "uno", inventory: [], paths: ["src/"] }] };
  t.cursor = { block: 0, step: 0, at: "x" };
  engine.admit(t);
  return t;
}

test("differenze: alla baseline un bug con test in refactor/suite.json è accettato, uno sconosciuto no", () => {
  const task = mk();
  toBaseline(task);
  const ok = engine.submit(task, "tester", { assignmentId: task.assignments.tester.id, verdict: "done", summary: "suite", models: ["m/test"], oldBugs: [{ id: "b1", title: "totale errato", test: "bug-1", observed: "10", expected: "12" }], suite: ["bug-1", "altro"] });
  assert.ok(ok.ok, ok.error);
  assert.equal(task.pending.kind, "bugs");
  assert.deepEqual(task.pending.bugs.map((b) => b.id), ["b1"]);

  const bad = mk();
  toBaseline(bad);
  const r = engine.submit(bad, "tester", { assignmentId: bad.assignments.tester.id, verdict: "done", summary: "s", models: ["m/test"], oldBugs: [{ id: "b1", title: "t", test: "ghost", observed: "x", expected: "y" }], suite: ["bug-1"] });
  assert.equal(r.ok, false);
  assert.match(r.error, /bug b1: test ghost is not in refactor\/suite\.json/);
});

test("differenze: dopo il freeze si può citare solo un test congelato e fallito sulla vecchia app", () => {
  const task = frozen(mk());
  const ghost = engine.submit(task, "refactorer", { assignmentId: task.assignments.refactorer.id, verdict: "done", summary: "b", models: ["m/ref"], oldBugs: [{ id: "b9", title: "t", test: "bug-9", observed: "x", expected: "y" }] });
  assert.equal(ghost.ok, false);
  assert.match(ghost.error, /bug[\s\S]*is not part of the frozen suite/);

  const passing = frozen(mk());
  passing.baseline.failures = [];
  const r = engine.submit(passing, "refactorer", { assignmentId: passing.assignments.refactorer.id, verdict: "done", summary: "b", models: ["m/ref"], oldBugs: [{ id: "b1", title: "t", test: "bug-1", observed: "x", expected: "y" }] });
  assert.equal(r.ok, false);
  assert.match(r.error, /bug b1: test bug-1 passes on the old app, it is not a bug/);
});

test("differenze: decisione caso per caso, solo copy|fix, registrata come differenza", () => {
  const task = mk();
  task.pending = { kind: "bugs", bugs: [{ id: "b1", test: "bug-1", observed: "x", expected: "y" }, { id: "b2", test: "bug-2", observed: "x", expected: "y" }], label: "x" };
  assert.equal(engine.decisionBugs(task, { decisions: [{ id: "b1", decision: "boh" }] }).error, "invalid decision: boh (copy, fix)");
  assert.equal(engine.decisionBugs(task, { decisions: [{ id: "zz", decision: "fix" }] }).error, "unknown bug: zz");
  const r = engine.decisionBugs(task, { decisions: [{ id: "b1", decision: "copy" }] });
  assert.ok(r.ok);
  assert.deepEqual(r.decided, ["b1"]);
  assert.equal(task.differences[0].by, "utente");
  assert.equal(task.differences[0].user, true);
  assert.equal(task.differences[0].test, "bug-1");
  assert.deepEqual(r.pending.bugs.map((b) => b.id), ["b2"]);
  engine.decisionBugs(task, { decisions: [{ id: "b2", decision: "fix" }] });
  assert.equal(task.pending, undefined);
});

test("differenze: un agente non può aggiungerle né sbloccare i file congelati", () => {
  const task = frozen(mk());
  const d = engine.submit(task, "refactorer", { assignmentId: task.assignments.refactorer.id, verdict: "done", summary: "b", models: ["m/ref"], differences: [{ id: "b1", decision: "fix" }] });
  assert.equal(d.ok, false);
  assert.match(d.error, /only the user can add intended differences/);
  const u = engine.submit(task, "refactorer", { assignmentId: task.assignments.refactorer.id, verdict: "done", summary: "b", models: ["m/ref"], unfreeze: "x" });
  assert.equal(u.ok, false);
  assert.match(u.error, /only the user can unlock the frozen files/);
});

test("differenze: copy e fix governano il gate (tre casi K13)", async () => {
  const { compare } = await import("../src/parity.mjs");
  const full = { entries: 1, covered: 1, missing: [] };
  const old = [{ test: "a", status: "passed" }, { test: "bug-1", status: "failed" }];
  const got = (status) => [{ test: "a", status: "passed" }, { test: "bug-1", status }];
  const copy = compare({ old, new: got("passed"), differences: [{ id: "b1", decision: "copy", by: "utente", test: "bug-1" }], baselineFailures: ["bug-1"], coverage: full });
  assert.equal(copy.verdict, "diff");
  const fix = compare({ old, new: got("passed"), differences: [{ id: "b1", decision: "fix", by: "utente", test: "bug-1" }], baselineFailures: ["bug-1"], coverage: full });
  assert.equal(fix.verdict, "equal");
  const stalled = compare({ old, new: got("failed"), differences: [{ id: "b1", decision: "fix", by: "utente", test: "bug-1" }], baselineFailures: ["bug-1"], coverage: full });
  assert.equal(stalled.verdict, "diff");
});

test("differenze: un fix deciso dall'utente chiude il gate anche con by reale diverso da 'utente'", async () => {
  const { compare } = await import("../src/parity.mjs");
  const task = mk();
  task.pending = { kind: "bugs", bugs: [{ id: "b1", test: "bug-1", observed: "x", expected: "y" }], label: "x" };
  engine.decisionBugs(task, { decisions: [{ id: "b1", decision: "fix" }], by: "Alessio da terminale" });
  assert.equal(task.differences[0].user, true);
  const r = compare({ old: [{ test: "bug-1", status: "failed" }], new: [{ test: "bug-1", status: "passed" }], differences: task.differences, baselineFailures: ["bug-1"], coverage: { entries: 1, covered: 1, missing: [] } });
  assert.equal(r.verdict, "equal", JSON.stringify(r.mismatches));
});

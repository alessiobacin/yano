// Macchina a stati refactoring: inventario, proposta+ok umano, pauseBefore, blocchi, summarize (K1, K2).
import test from "node:test";
import assert from "node:assert/strict";
import { planProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.YANO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "yano-engref-home-"));
const { ROOT, readJson } = await import("../src/config.mjs");
const engine = await import("../src/engine.mjs");

const playbook = readJson(path.join(ROOT, "playbooks", "refactoring.json"));
const mk = (extra = {}) => engine.createTask(playbook, { id: "t68", title: "rifacimento", description: "", worktree: "/w", port: 3100, ...extra }).task;
const id = (task, role) => task.assignments[role]?.id;

// Porta la proposta fino all'approvazione umana (inventario completo, review cto approvata).
function toApproval(task) {
  engine.inventoryResult(task, "inventory", { complete: true, hash: "h", entries: [{ id: "e1" }] });
  const a = task.assignments.architect;
  engine.submit(task, "architect", { assignmentId: a.id, verdict: "done", summary: "proposta", files: ["consegne/refactoring/proposta.md"], paths: ["src/"], models: ["m/arch"], tests: planProofs(task) });
  const r = task.assignments.cto;
  return engine.submit(task, "cto", { assignmentId: r.id, verdict: "approved", summary: "ok", models: ["m/cto"] });
}

test("refactoring: inventario incompleto blocca la proposta", () => {
  const task = mk();
  assert.equal(task.steps.inventory.status, "inventory");
  const r = engine.inventoryResult(task, "inventory", { complete: false, unrecognized: [{ source: "src/x.mjs:3", reason: "rotta senza percorso letterale" }] });
  assert.ok(r.ok);
  assert.equal(task.steps.inventory.status, "blocked");
  assert.match(task.steps.inventory.blockReason, /inventario incompleto: 1/);
  assert.equal(task.steps.proposal.status, "pending");
  assert.equal(task.assignments.architect, undefined);
});

test("refactoring: inventario completo lascia partire la proposta", () => {
  const task = mk();
  engine.inventoryResult(task, "inventory", { complete: true, hash: "h", entries: [{ id: "e1" }, { id: "e2" }] });
  assert.deepEqual(task.inventory.ids, ["e1", "e2"]);
  assert.equal(task.steps.proposal.status, "working");
  assert.ok(task.assignments.architect);
});

test("refactoring: la proposta approvata dalla review aspetta l'ok umano; niente a valle", () => {
  const task = mk();
  const r = toApproval(task);
  assert.ok(r.ok);
  assert.equal(task.steps.proposal.status, "approval");
  assert.equal(task.pending.kind, "proposal");
  assert.deepEqual(task.paths, ["src/"]);
  // Nessun passo a valle è schedulato finché la proposta non è done.
  assert.equal(task.steps.baseline.status, "pending");
  assert.equal(task.assignments.tester, undefined);
  // Con --no la proposta torna indietro.
  const no = engine.decisionAwait(task, { kind: "proposal", ok: false, by: "ale" });
  assert.ok(no.ok);
  assert.equal(task.steps.proposal.round, 1);
  assert.equal(task.pending, undefined);
  assert.ok(task.assignments.architect, "la proposta torna a lavorare");
});

test("refactoring: l'ok umano sulla proposta (blocchi validi) fa ripartire da baseline", () => {
  const task = mk();
  toApproval(task);
  const r = engine.decisionAwait(task, { kind: "proposal", ok: true, by: "ale", blocks: [{ id: "b1", title: "tutto", inventory: ["e1"], paths: ["src/"] }] });
  assert.ok(r.ok, r.error);
  assert.equal(task.steps.proposal.status, "done");
  assert.deepEqual(task.cursor, { block: 0, step: 0, at: task.cursor.at });
  assert.deepEqual(task.blocks.list[0].inventory, ["e1"]);
  engine.admit(task);
  assert.equal(task.steps.baseline.status, "working");
  assert.ok(task.assignments.tester);
});

test("refactoring: blocchi che non coprono l'inventario sono rifiutati", () => {
  const task = mk();
  engine.inventoryResult(task, "inventory", { complete: true, hash: "h", entries: [{ id: "e1" }, { id: "e2" }] });
  const a = task.assignments.architect;
  engine.submit(task, "architect", { assignmentId: a.id, verdict: "done", summary: "p", paths: ["src/"], models: ["m/arch"], tests: planProofs(task) });
  engine.submit(task, "cto", { assignmentId: task.assignments.cto.id, verdict: "approved", summary: "ok", models: ["m/cto"] });
  const r = engine.decisionAwait(task, { kind: "proposal", ok: true, by: "ale", blocks: [{ id: "b1", inventory: ["e1"], paths: ["src/"] }] });
  assert.equal(r.ok, false);
  assert.match(r.error, /blocks: inventory entries not covered: e2/);
});

test("refactoring: su un'app il motore aggiunge staging/approve/release e il merge apre lo staging", () => {
  const { task } = engine.createTask(playbook, { id: "t68", title: "rifacimento", description: "", team: "dev", worktree: "/w", port: 3100, app: "sito", project: "/p", enforceApp: true });
  assert.deepEqual(task.playbook.steps.slice(-4).map((s) => s.id), ["merge", "staging", "approve", "release"]);
  assert.deepEqual(task.playbook.steps.find((s) => s.id === "approve").fixes, ["rewrite", "blockqa"]);
});

test("refactoring: il merge senza piano di migrazione non apre lo staging", () => {
  const { task } = engine.createTask(playbook, { id: "t68", title: "rifacimento", description: "", team: "dev", worktree: "/w", port: 3100, app: "sito", project: "/p", enforceApp: true });
  for (const s of ["inventory", "proposal", "baseline", "stability", "rewrite", "blockqa", "parity", "scan", "security"]) task.steps[s].status = "done";
  task.steps.migration.status = "done";
  task.steps.migration.files = ["consegne/refactoring/migrazione.md"];
  task.steps.merge.status = "merging";
  const r = engine.merged(task, "merge", { ok: true, commit: "abc1234" });
  assert.ok(r.ok);
  assert.equal(task.steps.merge.status, "blocked");
  assert.match(task.steps.merge.blockReason, /staging stopped: consegne\/refactoring\/rollback\.md is missing/);
  assert.equal(task.release, undefined, "nessuna versione in staging senza piano completo");
});

test("refactoring: i blocchi avanzano uno per volta, rewrite done solo dopo l'ultimo", () => {
  const task = mk();
  for (const s of ["inventory", "proposal", "baseline", "stability"]) task.steps[s].status = "done";
  task.blocks = { at: "x", hash: "h", list: [{ id: "b1", title: "uno", inventory: ["e1"], paths: ["src/"] }, { id: "b2", title: "due", inventory: ["e2"], paths: ["src/"] }, { id: "b3", title: "tre", inventory: ["e3"], paths: ["src/"] }] };
  task.cursor = { block: 0, step: 0, at: "x" };
  engine.admit(task);
  for (let b = 0; b < 3; b++) {
    assert.equal(task.steps.rewrite.status, "working", `blocco ${b + 1}: rewrite`);
    engine.submit(task, "refactorer", { assignmentId: id(task, "refactorer"), verdict: "done", summary: `blocco ${b + 1}`, models: ["m/ref"] });
    engine.submit(task, "reviewer", { assignmentId: id(task, "reviewer"), verdict: "approved", summary: "ok", models: ["m/rev"] });
    assert.equal(task.steps.blockqa.status, "working", `blocco ${b + 1}: blockqa`);
    if (b < 2) assert.notEqual(task.steps.rewrite.status, "done");
    engine.submit(task, "qa", { assignmentId: id(task, "qa"), verdict: "done", summary: "ok", models: ["m/qa"] });
  }
  assert.equal(task.steps.rewrite.status, "done");
  assert.equal(task.steps.blockqa.status, "done");
});

test("refactoring: blockqa con i modelli di rewrite è rifiutato", () => {
  const task = mk();
  for (const s of ["inventory", "proposal", "baseline", "stability"]) task.steps[s].status = "done";
  task.blocks = { at: "x", hash: "h", list: [{ id: "b1", title: "uno", inventory: [], paths: ["src/"] }] };
  task.cursor = { block: 0, step: 0, at: "x" };
  engine.admit(task);
  engine.submit(task, "refactorer", { assignmentId: id(task, "refactorer"), verdict: "done", summary: "b", models: ["m/ref"] });
  engine.submit(task, "reviewer", { assignmentId: id(task, "reviewer"), verdict: "approved", summary: "ok", models: ["m/rev"] });
  const r = engine.submit(task, "qa", { assignmentId: id(task, "qa"), verdict: "done", summary: "ok", models: ["m/ref"] });
  assert.ok(r.ok);
  assert.equal(task.steps.blockqa.status, "blocked");
  assert.match(task.log.at(-1).text, /controllo non indipendente/);
});

test("refactoring: summarize espone inventario, congelato, parità, differenze", () => {
  const task = mk();
  task.inventory = { hash: "h", count: 3 };
  task.frozen = { files: ["e2e/a.spec.js"], at: "x" };
  task.parity = { verdict: "equal", coverage: { entries: 3, covered: 3, missing: [] } };
  task.differences = [{ id: "b1", decision: "fix" }];
  const s = engine.summarize(task);
  assert.deepEqual(s.inventory, { hash: "h", count: 3 });
  assert.deepEqual(s.parity.verdict, "equal");
  assert.equal(s.differences.length, 1);
});

// Macchina a stati del rilascio (contratto t67, E): motore puro, nessun broker e nessun I/O.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-release-engine-"));
process.env.YANO_HOME = path.join(tmp, "home");

const engine = await import("../src/engine.mjs");
const apps = await import("../src/apps.mjs");
const { loadPlaybook } = await import("../src/config.mjs");

const project = path.join(tmp, "sito");
fs.mkdirSync(project, { recursive: true });

// Playbook minimo che rilascia: un passo di lavoro, un gate che lo corregge, il merge.
const playbook = () => ({
  name: "feature",
  app: true,
  escalateTo: "cto",
  steps: [
    { id: "plan", role: "backend", allowSkip: true, optional: true },
    { id: "backend", role: "backend", needs: ["plan"], review: "reviewer", optional: true },
    { id: "frontend", role: "frontend", needs: ["plan"], review: "reviewer", optional: true },
    { id: "qa", role: "qa", kind: "gate", needs: ["backend", "frontend"], fixes: ["backend", "frontend"] },
    { id: "merge", type: "merge", needs: ["qa"], review: "backend" },
  ],
});

const meta = () => ({ id: "t42", title: "le note non si salvano", description: "x", team: "dev", app: "sito", project, worktree: path.join(tmp, "wt"), port: 3100 });

function doneUpToMerge(task) {
  for (const id of ["plan", "backend", "qa"]) task.steps[id].status = "done";
  task.steps.frontend.status = "done";
  task.steps.frontend.skipped = true;
  task.steps.merge.status = "merging";
}

test("criterio 1: app:true senza progetto configurato, merge senza flag, app senza merge", () => {
  assert.throws(() => engine.createTask(playbook(), { ...meta(), app: undefined, enforceApp: true }), /the app is missing: no environment configuration/);
  const noFlag = { ...playbook(), app: undefined };
  assert.throws(() => engine.createTask(noFlag, meta()), /is the app sito: use a playbook that releases \(app: true\)/);
  assert.throws(() => engine.createTask({ app: true, steps: [{ id: "backend", fixes: ["backend"] }] }, meta()), /app playbook without a merge/);
  assert.throws(() => engine.createTask({ app: true, steps: [{ id: "merge", type: "merge" }] }, meta()), /app playbook without correctable steps/);
  // Senza app e senza merge: flusso v29 identico.
  const plain = engine.createTask({ steps: [{ id: "backend", role: "backend" }] }, { id: "t1", title: "x", description: "", team: "dev" });
  assert.equal(plain.task.app, undefined);
  assert.deepEqual(plain.effects.map((e) => e.type), ["dispatch"]);
});

test("il playbook del task ha i tre passi, il file no", () => {
  const { task } = engine.createTask(playbook(), meta());
  assert.deepEqual(task.playbook.steps.slice(-3).map((s) => s.id), ["staging", "approve", "release"]);
  assert.deepEqual(task.playbook.steps.find((s) => s.id === "approve").fixes, ["backend", "frontend"]);
  assert.equal(task.steps.approve.status, "pending");
  assert.equal(engine.portFor(task, "approve"), task.port, "approve non è un gate: nessuna porta");
});

test("criterio 4: merge ok → staging → release_pending (+suspend, nessun dispatch) → approve → release → done", () => {
  const { task } = engine.createTask(playbook(), meta());
  doneUpToMerge(task);
  const merged = engine.merged(task, "merge", { ok: true, commit: "abc1234" });
  assert.ok(merged.ok);
  assert.equal(task.steps.merge.status, "done");
  assert.equal(task.status, "running", "niente review_pending in modalità rilascio");
  assert.equal(task.release.commit, "abc1234");
  assert.deepEqual(merged.effects.map((e) => e.type), ["release"]);
  assert.equal(task.steps.staging.status, "releasing");
  assert.ok(!merged.effects.some((e) => e.type === "dispatch"), "nessun agente per il rilascio");

  const staged = engine.stagingDone(task, { commit: "def5678", digest: "sha256:abc", stagingUrl: "https://staging.example.internal", dataMode: "fake" });
  assert.equal(task.status, "release_pending");
  assert.equal(task.steps.approve.status, "release_pending");
  assert.deepEqual(staged.effects.map((e) => e.type), ["suspend", "notify"]);
  assert.equal(staged.effects[1].event, "release_pending");
  assert.ok(!staged.effects.some((e) => e.type === "dispatch" || e.type === "release"));

  const decision = engine.releaseDecision(task, { ok: true, by: "Alessio da terminale" });
  assert.ok(decision.ok, decision.error);
  assert.equal(task.status, "running");
  assert.equal(task.steps.approve.status, "done");
  assert.deepEqual(decision.effects, [{ type: "release", step: "release", phase: "production" }]);

  const promoted = engine.promoteDone(task, { commit: "def5678", digest: "sha256:abc", backup: "sito-def5678" });
  assert.equal(task.status, "done");
  assert.deepEqual(promoted.effects.map((e) => e.event), ["task_done"]);
});

test("criterio 24: rifiuto con frontend saltato non crea il passo, backend riparte", () => {
  const { task } = engine.createTask(playbook(), meta());
  doneUpToMerge(task);
  engine.merged(task, "merge", { ok: true, commit: "abc1234" });
  engine.stagingDone(task, { commit: "def5678", stagingUrl: "https://staging.example.internal", dataMode: "fake" });
  const before = JSON.stringify(task.steps.frontend);
  // Il rifiuto senza nota non passa e non tocca niente.
  const snapshot = JSON.stringify(task.steps);
  assert.match(engine.releaseDecision(task, { ok: false }).error, /write the note: what is wrong \(yano release reject t42 --note "…"\)/);
  assert.equal(JSON.stringify(task.steps), snapshot, "un rifiuto senza nota non cambia lo stato");
  const r = engine.releaseDecision(task, { ok: false, note: "il totale è sbagliato", by: "Alessio" });
  assert.ok(r.ok, r.error);
  assert.equal(task.status, "running");
  assert.equal(task.steps.backend.status, "working", "riparte subito, con un incarico nuovo");
  assert.ok(r.effects.some((e) => e.type === "dispatch" && e.role === "backend"));
  assert.ok(!r.effects.some((e) => e.type === "dispatch" && e.role === "frontend"), "il frontend saltato non riparte");
  assert.equal(task.steps.backend.feedback.at(-1), "Rilascio rifiutato da Alessio: il totale è sbagliato");
  assert.equal(JSON.stringify(task.steps.frontend), before, "il frontend saltato non riparte");
  for (const id of ["qa", "merge", "staging", "approve", "release"]) assert.equal(task.steps[id].status, "pending", id);
  // Produzione intatta: nessun effetto la tocca.
  assert.ok(!r.effects.some((e) => e.type === "release"));
});

test("criterio 23: incident-code torna a repair e riapre verify e merge, diagnosi conservata", () => {
  const incident = {
    app: true,
    escalateTo: "triage",
    steps: [
      { id: "diagnose", role: "triage", allowSkip: true },
      { id: "repair", role: "fixer", needs: ["diagnose"], review: "verifier", optional: true },
      { id: "verify", role: "verifier", kind: "gate", needs: ["repair"], fixes: ["repair"] },
      { id: "merge", type: "merge", needs: ["verify"], review: "fixer" },
    ],
  };
  const { task } = engine.createTask(incident, meta());
  assert.deepEqual(task.playbook.steps.find((s) => s.id === "approve").fixes, ["repair"]);
  for (const id of ["diagnose", "repair", "verify"]) task.steps[id].status = "done";
  task.steps.merge.status = "merging";
  engine.merged(task, "merge", { ok: true, commit: "abc1234" });
  engine.stagingDone(task, { commit: "def5678", stagingUrl: "https://staging.example.internal", dataMode: "fake" });
  const r = engine.releaseDecision(task, { ok: false, note: "il servizio ricade", by: "Alessio" });
  assert.ok(r.ok, r.error);
  assert.ok(["queued", "working"].includes(task.steps.repair.status));
  assert.equal(task.steps.verify.status, "pending");
  assert.equal(task.steps.merge.status, "pending");
  assert.equal(task.steps.diagnose.status, "done", "la diagnosi resta");
  assert.ok(!r.ok === false && JSON.stringify(r).includes("TypeError") === false);
});

test("criterio 4/6: yano ok rifiutato in modalità rilascio, close e stati", () => {
  const { task } = engine.createTask(playbook(), meta());
  doneUpToMerge(task);
  engine.merged(task, "merge", { ok: true, commit: "abc1234" });
  engine.stagingDone(task, { commit: "def5678", dataMode: "fake" });
  assert.match(engine.okReview(task).error, /task t42 is checked on staging: use yano release approve\|reject/);
  // Lo stato di attesa non occupa un posto in coda: nessun agente vivo.
  assert.equal(engine.occupying(task), false);
});

test("un rilascio fallito ferma il passo e chiede", () => {
  const { task } = engine.createTask(playbook(), meta());
  doneUpToMerge(task);
  engine.merged(task, "merge", { ok: true, commit: "abc1234" });
  const r = engine.releaseFailed(task, "staging", "501 PROTECTION_UNVERIFIABLE");
  assert.equal(task.steps.staging.status, "blocked");
  assert.deepEqual(r.effects.map((e) => e.event), ["blocked"]);
});

test("criterio 2: l'app reale usa feature (app:true), incident resta per la configurazione", () => {
  const feature = loadPlaybook("feature");
  assert.equal(feature.app, true);
  const { task } = engine.createTask(feature, meta());
  assert.ok(task.steps.staging && task.steps.approve && task.steps.release);
  // incident (senza app:true) su un progetto che è un'app: rifiutato.
  const incident = { ...loadPlaybook("feature") };
  delete incident.app;
  assert.throws(() => engine.createTask(incident, meta()), /is the app sito: use a playbook that releases/);
  assert.ok(apps.withRelease(feature).steps.length === feature.steps.length + 3);
});

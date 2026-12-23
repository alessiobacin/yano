// Ricette del motore (contratto v37): passi attivi per tipo e forma, guardia degli skip, escalation.
import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";
import * as dev from "../src/development.mjs";
import { loadPlaybook } from "../src/config.mjs";
import * as diaryApi from "../src/diary.mjs";

const start = (type, backendOnly) => {
  const playbook = dev.recipe(loadPlaybook("feature"), { type, backendOnly });
  const { task } = engine.createTask(playbook, { id: "t1", title: "x", description: "y", root: "/r", worktree: "/w", base: "main", port: 3100, development: { type, backendOnly, evidence: [], sensitive: false, escalatedAt: null, chosenBy: "utente" } });
  return task;
};
const plan = (task) => task.playbook.steps.find((s) => s.allowSkip);

test("createTask crea solo i passi attivi della ricetta", () => {
  const combos = [["veloce", false], ["veloce", true], ["medio", false], ["medio", true], ["approfondito", false], ["approfondito", true]];
  for (const [type, backendOnly] of combos) {
    const t = start(type, backendOnly);
    assert.deepEqual(Object.keys(t.steps), t.playbook.steps.map((s) => s.id), `${type}/${backendOnly}: nessun passo latente`);
    assert.ok(!Object.hasOwn(t.steps, "reviewer"), `${type}/${backendOnly}: il gate reviewer è latente finché non serve`);
    assert.equal(Object.hasOwn(t.steps, "security"), type === "approfondito", `${type}/${backendOnly}: security solo in approfondito`);
    assert.equal(Object.hasOwn(t.steps, "visual"), !backendOnly, `${type}/${backendOnly}: visual solo con interfaccia`);
    assert.ok(Object.hasOwn(t.steps, "scan"), `${type}/${backendOnly}: la scansione c'è sempre`);
    assert.equal(t.development.type, type);
    assert.equal(t.development.backendOnly, backendOnly);
  }
});

test("il piano lo fa il fullstack in veloce e il CTO in medio e approfondito", () => {
  assert.equal(plan(start("veloce", false)).role, "backend");
  assert.equal(plan(start("medio", false)).role, "cto");
  assert.equal(plan(start("approfondito", true)).role, "cto");
});

test("skip: rifiutato quando lascia zero passi di sviluppo", () => {
  // Backend-only medio: l'unico passo di sviluppo è `backend`.
  const be = start("medio", true);
  const a = be.assignments.cto;
  const proofs = (task, skip) => task.playbook.steps.filter((x) => !x.type && x.kind !== "gate" && !x.allowSkip && task.steps[x.id] && !skip.includes(x.id)).map((x) => ({ step: x.id, command: "node --test test/a.test.mjs", expected: "exit 0: i test passano" }));
  const r = engine.submit(be, "cto", { assignmentId: a.id, verdict: "done", summary: "piano", models: ["m1"], paths: ["src/"], frontend: "nessuna", skip: ["backend"], tests: proofs(be, ["backend"]) });
  assert.equal(r.ok, false);
  assert.match(r.error, /after the skips at least one development step must stay active/);
  // Con due passi di sviluppo saltarne uno resta valido.
  const ui = start("medio", false);
  const b = ui.assignments.cto;
  const ok = engine.submit(ui, "cto", { assignmentId: b.id, verdict: "done", summary: "piano", models: ["m1"], paths: ["src/"], frontend: "nessuna", skip: ["frontend"], tests: proofs(ui, ["frontend"]) });
  assert.ok(ok.ok, ok.error);
  // In veloce `fullstack` non è saltabile.
  const fast = start("veloce", false);
  const c = fast.assignments.backend;
  const no = engine.submit(fast, "backend", { assignmentId: c.id, verdict: "done", summary: "piano", models: ["m1"], paths: ["src/"], frontend: "nessuna", skip: ["fullstack"], tests: proofs(fast, ["fullstack"]) });
  assert.equal(no.ok, false);
});

test("escalation: i due gate compaiono una volta e la barriera li rilascia in un giro", () => {
  const t = start("medio", true);
  const first = dev.escalate(t, { paths: ["src/auth/session.ts"] });
  assert.deepEqual(first.added, ["reviewer", "security"]);
  assert.equal(t.steps.reviewer.status, "pending");
  assert.equal(t.steps.security.status, "pending");
  // Idempotente: il secondo giro non li aggiunge più.
  assert.deepEqual(dev.escalate(t, { paths: ["src/auth/session.ts"] }).added, []);
  // I due gate bocciano sullo stesso passo: la barriera lo rimanda indietro una volta sola.
  t.assignments = {};
  for (const [id, text] of [["reviewer", "manca il test del login"], ["security", "il token resta nei log"]]) {
    t.steps[id].status = "gate_failed";
    t.steps[id].defects = [{ step: "backend", text }];
  }
  const effects = [...engine.gateRelease(t), ...engine.reschedule(t)];
  assert.equal(effects.filter((e) => e.type === "dispatch").length, 1, "un solo incarico di correzione");
  assert.equal(t.steps.backend.status, "working");
  assert.match(t.steps.backend.feedback.at(-1), /manca il test del login/);
  assert.match(t.steps.backend.feedback.at(-1), /il token resta nei log/);
});

test("senza gate security il giudizio della scansione va al controllore della ricetta", () => {
  const t = start("veloce", false);
  assert.ok(!Object.hasOwn(t.steps, "security"));
  const findings = [{ tool: "gitleaks", rule: "generic-api-key", file: "src/a.js", line: 3, grave: true }];
  t.steps.scan.status = "scanning";
  engine.scanResult(t, "scan", { status: "ok", clean: false, grave: true, summary: "grave", findings });
  // Le stesse segnalazioni dopo il giro di correzioni: decide il gate attivo, il QA.
  t.steps.scan.status = "scanning";
  const r = engine.scanResult(t, "scan", { status: "ok", clean: false, grave: true, summary: "grave", findings });
  assert.ok(r.ok, r.error);
  const judged = Object.entries(t.assignments).find(([, a]) => a.kind === "judgment");
  assert.equal(judged?.[0], "qa", "il giudice è il controllore della ricetta, non un security assente");
  assert.equal(t.steps.scan.status, "judging");
});

test("status e diario raccontano il tipo di sviluppo", () => {
  const t = start("medio", true);
  const status = engine.summarize(t);
  assert.deepEqual(status.development, t.development);
  assert.equal(status.development.type, "medio");
  assert.equal(status.development.backendOnly, true);
  // Il diario lo dice in chiaro, e nomina l'escalation quando c'è stata.
  const diary = diaryApi.render(t);
  assert.match(diary, /Tipo di sviluppo: medio \(solo backend\)/);
  dev.escalate(t, { paths: ["src/auth/session.ts"] });
  assert.match(diaryApi.render(t), /Tipo di sviluppo: medio \(solo backend\) · diff sensibile/);
});

test("con security attivo il giudizio della scansione è di security, non del reviewer", () => {
  // Approfondito backend-only: security è un gate attivo che dipende dalla scansione.
  const t = start("approfondito", true);
  assert.ok(Object.hasOwn(t.steps, "security"), "security è attivo in approfondito");
  const findings = [{ tool: "gitleaks", rule: "generic-api-key", file: "src/a.js", line: 3, grave: true }];
  t.steps.scan.status = "scanning";
  engine.scanResult(t, "scan", { status: "ok", clean: false, grave: true, summary: "grave", findings });
  t.steps.scan.status = "scanning";
  const r = engine.scanResult(t, "scan", { status: "ok", clean: false, grave: true, summary: "grave", findings });
  assert.ok(r.ok, r.error);
  const judged = Object.entries(t.assignments).find(([, a]) => a.kind === "judgment");
  assert.equal(judged?.[0], "security", "il giudice è il gate di sicurezza, non il reviewer");
});

test("dopo l'escalation il giudizio della scansione resta di security, non del reviewer aggiunto", () => {
  const t = start("medio", true);
  dev.escalate(t, { paths: ["src/auth/session.ts"] });
  assert.deepEqual(t.playbook.steps.filter((s) => s.kind === "gate").map((s) => s.id), ["reviewer", "security"], "entrambi i gate dipendono dalla scansione");
  const findings = [{ tool: "gitleaks", rule: "generic-api-key", file: "src/a.js", line: 3, grave: true }];
  t.steps.scan.status = "scanning";
  engine.scanResult(t, "scan", { status: "ok", clean: false, grave: true, summary: "grave", findings });
  t.steps.scan.status = "scanning";
  const r = engine.scanResult(t, "scan", { status: "ok", clean: false, grave: true, summary: "grave", findings });
  assert.ok(r.ok, r.error);
  const judged = Object.entries(t.assignments).find(([, a]) => a.kind === "judgment");
  assert.equal(judged?.[0], "security", "con security attivo giudica security, non il reviewer");
});

import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";
import { planProofs, approveProofs } from "./fixtures/proofs.mjs";
import * as diary from "../src/diary.mjs";
import { loadPlaybook } from "../src/config.mjs";

const make = () => engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", port: 3110 }).task;
const raw = (t, role, verdict, extra = {}) => {
  const a = t.assignments[role];
  const models = [a?.kind === "review" || a?.kind === "gate" ? "controllore" : "autore"];
  const plan = a?.kind === "work" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip ? { paths: ["src/", "test/"], tests: planProofs(t, extra.skip) } : {};
  return engine.submit(t, role, { assignmentId: a?.id, verdict, summary: "s", models, ...plan, ...extra });
};
const send = (t, role, verdict, extra = {}) => {
  const a = t.assignments[role];
  const r = raw(t, role, verdict, extra);
  assert.ok(r.ok, r.error);
  if (a?.kind === "work" && t.steps[a.step].status === "waiting_proof") approveProofs(engine, t, extra.skip);
  return r;
};
const approve = (t, role, extra = {}) => {
  send(t, role, "approved", extra);
  // il gate dei percorsi ammette solo dopo l'approvazione del piano
  if (t.paths && t.admitted !== true) engine.admit(t);
};
const planned = (t) => {
  send(t, "backend", "done");
  approve(t, "cto");
};
const visualDone = (t) => {
  if (t.steps.visual.status === "visual_qa") assert.ok(engine.visualResult(t, "visual", { status: "skipped" }).ok);
};
// Lavoro consegnato fino al gate: backend e frontend approvati, visuale chiusa.
const toGate = (t, backendExtra = {}) => {
  send(t, "backend", "done");
  approve(t, "reviewer", backendExtra);
  send(t, "frontend", "done");
  approve(t, "reviewer");
  visualDone(t);
};

test("soli ritocchi approvati: passo done, nessun nuovo giro, ritocchi nel diario", () => {
  const t = make();
  planned(t);
  send(t, "backend", "done");
  send(t, "reviewer", "approved", { findings: [{ text: "rinomina il campo x in y", blocking: false }] });
  assert.equal(t.steps.backend.status, "done");
  assert.equal(t.steps.backend.round, 0);
  assert.equal(t.assignments.backend, undefined);
  assert.deepEqual(t.steps.backend.touchups, ["rinomina il campo x in y"]);
  const touchup = t.history.filter((h) => h.type === "touchup");
  assert.equal(touchup.length, 1);
  assert.equal(touchup[0].step, "backend");
  assert.equal(touchup[0].text, "rinomina il campo x in y");
  assert.match(diary.render(t), /## Ritocchi \(non bloccanti\)[\s\S]*rinomina il campo x in y/);
});

test("un bloccante e due ritocchi: un solo giro, feedback unico", () => {
  const t = make();
  planned(t);
  send(t, "backend", "done");
  assert.equal(t.assignments.backend, undefined);
  send(t, "reviewer", "changes_requested", { findings: [{ text: "bug vero: il totale ignora l'IVA", blocking: true }, { text: "ritocco uno", blocking: false }, { text: "ritocco due", blocking: false }] });
  assert.equal(t.steps.backend.round, 1);
  assert.equal(t.assignments.backend.step, "backend");
  const fb = t.steps.backend.feedback.at(-1);
  assert.match(fb, /bug vero/);
  assert.match(fb, /ritocco uno/);
  assert.match(fb, /ritocco due/);
  assert.equal(t.steps.backend.feedback.length, 1);
  assert.deepEqual(t.steps.backend.touchups ?? [], []);
});

test("approvato con un bloccante: rifiutato, incarico intatto", () => {
  const t = make();
  planned(t);
  send(t, "backend", "done");
  const id = t.assignments.reviewer.id;
  const r = raw(t, "reviewer", "approved", { findings: [{ text: "bug vero", blocking: true }] });
  assert.equal(r.ok, false);
  assert.match(r.error, /a blocking finding cannot be approved: use changes_requested/);
  assert.equal(t.assignments.reviewer.id, id);
  assert.equal(t.steps.backend.status, "reviewing");
  assert.equal(t.steps.backend.round, 0);
});

test("changes_requested con soli ritocchi: rifiutato, si consegna approved", () => {
  const t = make();
  planned(t);
  send(t, "backend", "done");
  const id = t.assignments.reviewer.id;
  const r = raw(t, "reviewer", "changes_requested", { findings: [{ text: "ritocco", blocking: false }] });
  assert.equal(r.ok, false);
  assert.match(r.error, /approved/);
  assert.equal(t.assignments.reviewer.id, id);
});

test("findings fuori dalla review: rifiutato", () => {
  const t = make();
  const r = raw(t, "backend", "done", { findings: [{ text: "x", blocking: false }] });
  assert.equal(r.ok, false);
  assert.match(r.error, /findings/);
});

test("findings non validi: rifiutato senza cambiare nulla", () => {
  const t = make();
  planned(t);
  send(t, "backend", "done");
  const id = t.assignments.reviewer.id;
  for (const findings of [{ text: "", blocking: false }, { text: "x", blocking: "no" }, "x"]) {
    const r = raw(t, "reviewer", "approved", { findings });
    assert.equal(r.ok, false, JSON.stringify(findings));
  }
  assert.equal(t.assignments.reviewer.id, id);
});

test("ritocchi approvati poi QA failed: la correzione li porta con sé e si svuotano", () => {
  const t = make();
  planned(t);
  toGate(t, { findings: [{ text: "ritocco al backend", blocking: false }] });
  assert.equal(t.steps.qa.status, "working");
  send(t, "qa", "failed", { defects: [{ step: "backend", text: "il totale è sbagliato" }] });
  assert.equal(t.steps.backend.status, "done", "il rilascio aspetta l'esito di security");
  assert.ok(engine.scanResult(t, "scan", { status: "ok", clean: true, grave: false, summary: "Scansione pulita" }).ok);
  send(t, "security", "passed");
  assert.equal(t.steps.backend.status, "working");
  const fb = t.steps.backend.feedback.at(-1);
  assert.match(fb, /ritocco al backend/);
  assert.match(fb, /QA: il totale è sbagliato/);
  assert.deepEqual(t.steps.backend.touchups ?? [], []);
  assert.equal(t.steps.qa.status, "pending");
  assert.equal(t.steps.backend.rejected, true);
});

test("changes_requested senza findings: bocciatura come prima", () => {
  const t = make();
  planned(t);
  send(t, "backend", "done");
  send(t, "reviewer", "changes_requested", { summary: "manca il test del totale" });
  assert.equal(t.steps.backend.round, 1);
  assert.match(t.steps.backend.feedback.at(-1), /manca il test del totale/);
});

test("diario: ritocchi e misura per passo con giri, consegne, bocciature e tempo", () => {
  const t = make();
  planned(t);
  send(t, "backend", "done");
  send(t, "reviewer", "changes_requested", { summary: "manca il test del totale" });
  send(t, "backend", "done");
  approve(t, "reviewer", { findings: [{ text: "aggiungi il caso del totale a zero", blocking: false }] });
  const md = diary.render(t);
  assert.match(md, /## Ritocchi \(non bloccanti\)[\s\S]*aggiungi il caso del totale a zero/);
  assert.match(md, /## Passi/);
  assert.match(md, /\| Passo \| Giri \| Consegne \| Bocciature \| Tempo \|/);
  // 4 consegne del passo backend: lavoro, review bocciata, lavoro, review approvata.
  assert.match(md, /\| backend \| 1 \| 4 \| 1 \| \d+(?:\.\d)? min \|/);
  // La misura sta prima del consumo, che resta l'ultima tabella.
  assert.ok(md.indexOf("## Passi") < md.indexOf("## Consumo per passo") || !md.includes("## Consumo per passo"));
});

test("brief della review: la regola di classificazione e il parametro findings", () => {
  const t = make();
  planned(t);
  send(t, "backend", "done");
  const brief = engine.brief(t, t.assignments.reviewer);
  assert.match(brief, /findings/);
  assert.match(brief, /bloccante/i);
  assert.match(brief, /perdita di dati/);
  // La QA non si indebolisce: il gate continua a bocciare con defects.
  const gate = t.playbook.steps.find((s) => s.id === "qa");
  assert.deepEqual(gate.fixes, ["backend", "frontend"]);
});

test("review del merge bocciata: i bloccanti arrivano anche con summary vuoto", () => {
  const t = make();
  // Stato di una pulizia prima del merge già in controllo.
  t.steps.merge.status = "reviewing";
  t.steps.merge.fix = { kind: "cleanup", detail: "file non committati" };
  t.steps.merge.authorModels = ["autore"];
  t.assignments.backend = { id: "t1-99", role: "backend", step: "merge", kind: "review" };
  const r = engine.submit(t, "backend", {
    assignmentId: "t1-99",
    verdict: "changes_requested",
    summary: "",
    models: ["controllore"],
    findings: [{ text: "il .gitignore esclude src/", blocking: true }, { text: "rinomina x", blocking: false }],
  });
  assert.ok(r.ok, r.error);
  assert.match(t.steps.merge.feedback.at(-1), /Review \(bloccanti\): il \.gitignore esclude src\/; ritocchi: rinomina x/);
  assert.equal(t.steps.merge.round, 1);
  // il giro di correzione parte davvero: lo prende chi risolve (escalateTo)
  assert.equal(t.assignments.cto.step, "merge");
  assert.equal(t.steps.merge.status, "fixing");
});

test("review del merge approvata con soli ritocchi: restano in elenco, nessun giro", () => {
  const t = make();
  t.steps.merge.status = "reviewing";
  t.steps.merge.fix = { kind: "cleanup", detail: "file non committati" };
  t.steps.merge.authorModels = ["autore"];
  t.assignments.backend = { id: "t1-98", role: "backend", step: "merge", kind: "review" };
  const r = engine.submit(t, "backend", {
    assignmentId: "t1-98",
    verdict: "approved",
    summary: "",
    models: ["controllore"],
    findings: [{ text: "rinomina y", blocking: false }],
  });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.merge.round, 0);
  assert.deepEqual(t.steps.merge.touchups, ["rinomina y"]);
  assert.equal(t.history.filter((h) => h.type === "touchup").length, 1);
});

// Motore puro: QA e revisione di sicurezza in parallelo sullo stesso commit (contratto v30).
// I due gate partono insieme su porte diverse, senza modificare i file; i difetti tornano in un
// solo giro solo quando tutti i gate non saltati hanno un esito definitivo.
import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";
import { planProofs, approveProofs } from "./fixtures/proofs.mjs";
import { loadPlaybook } from "../src/config.mjs";

const make = () => engine.createTask(loadPlaybook("feature"), { id: "t30", title: "x", description: "y", worktree: "/w", port: 3100 }).task;
const send = (t, role, verdict, extra = {}) => {
  const a = t.assignments[role];
  const models = [a?.kind === "review" || a?.kind === "gate" ? "controllore" : "autore"];
  const plan = a?.kind === "work" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip ? { paths: ["src/", "test/"], tests: planProofs(t, extra.skip) } : {};
  const r = engine.submit(t, role, { assignmentId: a?.id, verdict, summary: "s", models, ...plan, ...extra });
  assert.ok(r.ok, r.error);
  if (a?.kind === "work" && t.steps[a.step].status === "waiting_proof") approveProofs(engine, t, extra.skip);
  if (a?.kind === "review" && verdict === "approved" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip) engine.admit(t);
  return r;
};
const scanned = (t) => {
  if (t.steps.scan.status !== "scanning") return;
  assert.ok(engine.scanResult(t, "scan", { status: "ok", clean: true, grave: false, summary: "Scansione pulita: 0 segnalazioni" }).ok);
};
const visualDone = (t) => {
  if (t.steps.visual?.status === "visual_qa") assert.ok(engine.visualResult(t, "visual", { status: "ok", summary: "QA visuale superata", findings: [] }).ok);
};
// Fino al punto in cui la QA visuale (e la scansione) possono partire.
const toGates = (plan = {}) => {
  const t = make();
  send(t, "backend", "done", plan);
  send(t, "cto", "approved");
  for (const r of ["backend", "frontend"]) {
    if (t.steps[r].skipped) continue;
    send(t, r, "done");
    send(t, "reviewer", "approved");
  }
  visualDone(t);
  return t;
};
const defect = (text) => ({ defects: [{ step: "backend", text }] });

test("portFor: la porta dell'incarico viene dall'ordine dei gate del playbook", () => {
  const t = toGates();
  assert.equal(engine.portFor(t, "qa"), 3100);
  assert.equal(engine.portFor(t, "security"), 3101);
  assert.equal(engine.portFor(t, "backend"), 3100, "un passo che non è un gate tiene la porta del task");
  const qaBrief = engine.brief(t, t.assignments.qa);
  assert.match(qaBrief, /Porta riservata a questo incarico: 3100\./);
  assert.match(qaBrief, /[Gg]ira in parallelo ad altri controlli sullo stesso commit: non modificare i file, non fare commit/);
  scanned(t);
  const secBrief = engine.brief(t, t.assignments.security);
  assert.match(secBrief, /Porta riservata a questo incarico: 3101\./);
  assert.match(secBrief, /[Gg]ira in parallelo ad altri controlli sullo stesso commit: non modificare i file, non fare commit/);
});

test("scansione e QA visuale partono insieme; al primo schedule utile i due gate sono insieme", () => {
  const t = toGates();
  assert.equal(t.steps.scan.status, "scanning", "la scansione non aspetta la QA");
  assert.deepEqual(Object.keys(t.assignments), ["qa"]);
  assert.equal(t.steps.security.status, "pending");
  scanned(t);
  assert.deepEqual(Object.keys(t.assignments).sort(), ["qa", "security"]);
  assert.equal(t.steps.merge.status, "pending");
});

test("QA bocciata mentre security lavora: nessun incarico allo sviluppatore, difetti conservati", () => {
  const t = toGates();
  scanned(t);
  send(t, "qa", "failed", defect("delete rotto"));
  assert.equal(t.steps.qa.status, "gate_failed");
  assert.deepEqual(t.steps.qa.defects.map((d) => d.text), ["delete rotto"]);
  assert.equal(t.steps.backend.status, "done");
  assert.equal(t.assignments.backend, undefined);
  assert.equal(t.steps.security.status, "working");
});

test("fallimento precoce: QA bocciata con security ancora pending non rilascia niente", () => {
  const t = toGates();
  assert.equal(t.steps.security.status, "pending");
  const r = send(t, "qa", "failed", defect("delete rotto"));
  assert.equal(t.steps.qa.status, "gate_failed");
  assert.equal(t.steps.backend.status, "done", "nessun sendBack");
  assert.equal(t.steps.backend.round, 0);
  assert.equal(t.assignments.backend, undefined);
  assert.equal(r.effects.some((e) => e.type === "dispatch"), false, "la barriera resta chiusa");
});

test("security bocciata dopo: un solo sendBack con i difetti di entrambi, un solo giro", () => {
  const t = toGates();
  send(t, "qa", "failed", defect("delete rotto"));
  scanned(t);
  send(t, "security", "failed", defect("SQL injection"));
  assert.equal(t.steps.backend.round, 1, "un giro, non due");
  assert.deepEqual(t.steps.backend.feedback, ["QA: delete rotto; revisione di sicurezza: SQL injection"]);
  assert.deepEqual([t.steps.qa.status, t.steps.security.status], ["pending", "pending"]);
  assert.equal(t.steps.merge.status, "pending");
  assert.equal(t.assignments.backend.step, "backend");
});

test("QA bocciata e security superata: un rilascio con i soli difetti della QA", () => {
  const t = toGates();
  send(t, "qa", "failed", defect("delete rotto"));
  scanned(t);
  send(t, "security", "passed");
  assert.deepEqual(t.steps.backend.feedback, ["QA: delete rotto"]);
  assert.equal(t.steps.backend.round, 1);
  assert.deepEqual([t.steps.qa.status, t.steps.security.status], ["pending", "pending"]);
  assert.equal(t.steps.scan.status, "pending", "la correzione riapre i controlli a valle");
  assert.equal(t.assignments.backend.step, "backend");
});

test("security bocciata e QA superata dopo: il rilascio arriva al done della QA", () => {
  const t = toGates();
  scanned(t);
  send(t, "security", "failed", defect("SQL injection"));
  assert.equal(t.steps.backend.round, 0, "la QA sta ancora lavorando");
  send(t, "qa", "passed");
  assert.deepEqual(t.steps.backend.feedback, ["revisione di sicurezza: SQL injection"]);
  assert.equal(t.steps.backend.round, 1);
  assert.deepEqual([t.steps.qa.status, t.steps.security.status], ["pending", "pending"]);
});

test("entrambi superati: il merge parte solo quando nessun gate è in attesa", () => {
  const t = toGates();
  assert.equal(t.steps.merge.status, "pending");
  send(t, "qa", "passed");
  assert.equal(t.steps.merge.status, "pending", "security non ha ancora un esito");
  scanned(t);
  send(t, "security", "passed");
  assert.equal(t.steps.merge.status, "merging");
});

test("security saltata non conta nella barriera: la QA rilascia e il merge parte subito", () => {
  const t = toGates({ skip: ["security"] });
  assert.deepEqual([t.steps.security.status, t.steps.security.skipped], ["done", true]);
  send(t, "qa", "failed", defect("delete rotto"));
  assert.equal(t.steps.backend.round, 1);
  assert.equal(t.steps.qa.status, "pending");
  send(t, "backend", "done", { files: ["test/delete.test.mjs"] });
  send(t, "reviewer", "approved");
  visualDone(t);
  scanned(t);
  send(t, "qa", "passed");
  assert.equal(t.steps.merge.status, "merging");
});

test("il rilascio chiamato di nuovo non produce doppioni", () => {
  const t = toGates();
  send(t, "qa", "failed", defect("delete rotto"));
  scanned(t);
  send(t, "security", "passed");
  const before = { round: t.steps.backend.round, feedback: t.steps.backend.feedback.length, roles: Object.keys(t.assignments).length };
  assert.deepEqual(engine.gateRelease(t), []);
  assert.deepEqual(
    { round: t.steps.backend.round, feedback: t.steps.backend.feedback.length, roles: Object.keys(t.assignments).length },
    before,
  );
});

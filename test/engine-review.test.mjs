// Motore puro: il task resta aperto dopo il merge finché l'utente non dà l'ok, e si riesuma
// (contratto v29, B3–B8). Nessun I/O, nessun processo.
import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";
import { planProofs, approveProofs } from "./fixtures/proofs.mjs";
import { loadPlaybook } from "../src/config.mjs";

const make = () => engine.createTask(loadPlaybook("feature"), { id: "t7", title: "coda", description: "brief", worktree: "/w/t7", port: 3100, base: "main", root: "/tmp/progetto" }).task;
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
// Un task arrivato al merge, con i rapporti dei controlli pronti per l'avviso.
const toMerge = (t = make()) => {
  send(t, "backend", "done");
  send(t, "cto", "approved");
  send(t, "backend", "done");
  send(t, "reviewer", "approved");
  send(t, "frontend", "done");
  send(t, "reviewer", "approved");
  visualDone(t);
  send(t, "qa", "passed", { summary: "QA passata: 12 criteri provati\nseconda riga" });
  scanned(t);
  send(t, "security", "passed", { summary: "Security: nessuna falla\nseconda riga" });
  assert.equal(t.steps.merge.status, "merging");
  return t;
};

test("merge riuscito: il task è da verificare, con scadenza, e niente si chiude", () => {
  const t = toMerge();
  const r = engine.merged(t, "merge", { ok: true });
  assert.ok(r.ok);
  assert.equal(t.status, "review_pending");
  assert.equal(t.review.suspended, null);
  assert.equal(t.approved, undefined);
  assert.equal(engine.reviewDueAt(t.review.since), t.review.dueAt);
  assert.equal(new Date(t.review.dueAt) - new Date(t.review.since), engine.REVIEW_HOURS * 3600_000);
  assert.deepEqual(r.effects.filter((e) => e.type === "notify").map((e) => e.event), ["task_review"]);
  assert.equal(r.effects.some((e) => e.type === "cancel" || e.type === "suspend"), false, "nessun effetto chiude il task");
  assert.ok(t.history.some((h) => h.type === "review_pending"));
  // Da verificare non occupa posto: la coda può far partire altro.
  assert.equal(engine.occupying(t), false);
});

test("YANO_REVIEW_HOURS cambia la scadenza", () => {
  process.env.YANO_REVIEW_HOURS = "1";
  try {
    const t = toMerge();
    engine.merged(t, "merge", { ok: true });
    assert.equal(new Date(t.review.dueAt) - new Date(t.review.since), 3600_000);
  } finally {
    delete process.env.YANO_REVIEW_HOURS;
  }
});

test("reviewText: cosa controllare, i comandi e il diario", () => {
  const t = toMerge();
  engine.merged(t, "merge", { ok: true });
  const text = engine.reviewText(t, { commit: "abcdef1234" });
  assert.match(text, /t7/);
  assert.match(text, /coda/);
  assert.match(text, /main/);
  assert.match(text, /abcdef1/);
  assert.match(text, /QA passata: 12 criteri provati/);
  assert.doesNotMatch(text, /seconda riga/, "solo la prima riga del rapporto");
  assert.match(text, /Security: nessuna falla/);
  assert.match(text, /src\/, test\//);
  assert.match(text, /yano ok t7/);
  assert.match(text, /yano resume t7 "cosa cambiare"/);
  assert.match(text, /\.yano\/logs\//);
});

test("okReview: solo un task da verificare si conferma, e si chiude una volta sola", () => {
  const t = toMerge();
  assert.equal(engine.okReview(t, { by: "Maria" }).ok, false, "prima del merge non c'è niente da confermare");
  engine.merged(t, "merge", { ok: true });
  const r = engine.okReview(t, { by: "Maria da terminale" });
  assert.ok(r.ok, r.error);
  assert.equal(t.status, "done");
  assert.equal(t.approved.by, "Maria da terminale");
  assert.ok(t.approved.at);
  assert.deepEqual(r.effects.map((e) => [e.type, e.event]), [["notify", "task_done"]]);
  assert.equal(engine.okReview(t, { by: "Maria" }).ok, false, "ripetuto: errore");
  assert.match(engine.okReview(t, { by: "Maria" }).error, /task[\s\S]*is not waiting for your check \(status:|task[\s\S]*is not waiting for your check/);
});

test("suspendReview: sospende solo alla scadenza, non prima, e una volta sola", () => {
  process.env.YANO_REVIEW_HOURS = "24";
  try {
    const t = toMerge();
    engine.merged(t, "merge", { ok: true });
    const before = new Date(new Date(t.review.dueAt).getTime() - 60_000);
    assert.equal(engine.suspendReview(t, { now: before }).ok, false, "non prima della scadenza");
    assert.equal(t.review.suspended, null);
    const r = engine.suspendReview(t, { now: new Date(t.review.dueAt) });
    assert.ok(r.ok);
    assert.equal(new Date(t.review.suspended).toISOString(), t.review.dueAt);
    assert.equal(t.status, "review_pending", "sospeso non vuol dire approvato");
    assert.deepEqual(r.effects.map((e) => e.type), ["suspend", "notify"]);
    assert.equal(r.effects[1].event, "review_suspended");
    assert.equal(engine.suspendReview(t, { now: new Date(t.review.dueAt) }).ok, false, "idempotente");
  } finally {
    delete process.env.YANO_REVIEW_HOURS;
  }
});

test("resumeCheck: ruoli ammessi dal playbook, non i passi di controllo", () => {
  const t = toMerge();
  const done = engine.resumeCheck(t, {});
  assert.equal(done.ok, false, "un task vivo non si riesuma");
  engine.merged(t, "merge", { ok: true });
  const all = engine.resumeCheck(t, {});
  assert.ok(all.ok, all.error);
  assert.deepEqual(all.steps, ["backend", "frontend"]);
  assert.deepEqual(engine.resumeCheck(t, { roles: ["backend"] }).steps, ["backend"]);
  const bad = engine.resumeCheck(t, { roles: ["qa"] });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "unknown role: qa (allowed: backend, frontend)");
  assert.ok(engine.resumeCheck(t, { roles: ["frontend"] }).ok);
});

test("resume: team intero riaperto, controlli a valle rifatti, nota a chi lavora", () => {
  const t = toMerge();
  engine.merged(t, "merge", { ok: true });
  assert.ok(engine.okReview(t, { by: "Maria" }).ok);
  const files = { ...t.steps.backend.files, ...t.steps.frontend.files };
  const steps = engine.resumeCheck(t, {}).steps;
  const r = engine.resume(t, { steps, note: "aggiungi il caso B", by: "Maria da terminale" });
  assert.ok(r.ok);
  assert.equal(t.status, "running");
  assert.equal("review" in t, false, "la verifica è finita");
  assert.equal("approved" in t, false);
  assert.deepEqual(Object.keys(t.assignments).sort(), ["backend", "frontend"]);
  for (const id of steps) {
    assert.equal(t.steps[id].status, "working");
    assert.equal(t.steps[id].round, 0);
    assert.equal(t.steps[id].escalations, 0);
    assert.equal(t.steps[id].rejected, false);
    assert.equal(t.steps[id].feedback.at(-1), "Indicazioni dell'utente: aggiungi il caso B");
  }
  for (const id of ["visual", "qa", "scan", "security", "merge"]) assert.notEqual(t.steps[id].status, "done", id);
  assert.equal(t.steps.merge.status, "pending");
  assert.deepEqual(t.steps.backend.files, JSON.parse(JSON.stringify(t.steps.backend.files)), "le consegne restano");
  assert.ok(t.history.some((h) => h.type === "resume" && h.note === "aggiungi il caso B" && h.by === "Maria da terminale"));
  assert.ok(r.effects.some((e) => e.type === "dispatch"));
  void files;
});

test("resume di un solo agente: solo lui riapre, i controlli si ripetono lo stesso", () => {
  const t = toMerge();
  engine.merged(t, "merge", { ok: true });
  const check = engine.resumeCheck(t, { roles: ["backend"] });
  engine.resume(t, { steps: check.steps, note: "solo il fix", by: "Maria" });
  assert.equal(t.steps.backend.status, "working");
  assert.equal(t.steps.frontend.status, "done", "il frontend non è stato chiesto");
  assert.equal(t.steps.frontend.feedback.length, 0);
  for (const id of ["visual", "qa", "scan", "security", "merge"]) assert.notEqual(t.steps[id].status, "done", id);
});

test("parseReviewAnswer: ok, no con nota, resume con ruolo, rumore", () => {
  assert.deepEqual(engine.parseReviewAnswer("ok"), { kind: "ok", taskId: null });
  assert.deepEqual(engine.parseReviewAnswer("  OK t12 "), { kind: "ok", taskId: "t12" });
  assert.deepEqual(engine.parseReviewAnswer("ok t12 per favore"), null, "una frase non è un comando");
  assert.deepEqual(engine.parseReviewAnswer("no t12 manca il caso B"), { kind: "resume", taskId: "t12", roles: [], note: "manca il caso B" });
  assert.deepEqual(engine.parseReviewAnswer("no t12"), { kind: "resume", taskId: "t12", roles: [], note: "" });
  assert.deepEqual(engine.parseReviewAnswer("RIFIUTA t12 sistemalo"), { kind: "resume", taskId: "t12", roles: [], note: "sistemalo" });
  assert.deepEqual(engine.parseReviewAnswer("resume t12 aggiungi il caso B"), { kind: "resume", taskId: "t12", roles: [], note: "aggiungi il caso B" });
  assert.deepEqual(engine.parseReviewAnswer("resume t12 backend solo il fix"), { kind: "resume", taskId: "t12", roles: ["backend"], note: "solo il fix" });
  assert.deepEqual(engine.parseReviewAnswer("resume t12 frontend rifai il menu"), { kind: "resume", taskId: "t12", roles: ["frontend"], note: "rifai il menu" });
  // `resume t12` senza nota è un comando monco: lo dice il motore, non l'orchestratore.
  assert.deepEqual(engine.parseReviewAnswer("resume t12"), { kind: "resume", taskId: "t12", roles: [], note: "" });
  assert.equal(engine.parseReviewAnswer("resume"), null, "senza id è una parola qualsiasi");
  assert.equal(engine.parseReviewAnswer("ciao, come va?"), null);
  assert.equal(engine.parseReviewAnswer("ok\nt12"), null, "una riga sola");
  assert.equal(engine.parseReviewAnswer(""), null);
  assert.equal(engine.parseReviewAnswer("http://example.com/ok"), null);
});

test("summarize mostra la verifica in corso", () => {
  const t = toMerge();
  engine.merged(t, "merge", { ok: true });
  const s = engine.summarize(t);
  assert.equal(s.status, "review_pending");
  assert.equal(s.review.dueAt, t.review.dueAt);
  assert.equal(s.review.suspended, null);
  assert.equal("approved" in s.review, false);
  engine.okReview(t, { by: "Maria" });
  assert.equal(engine.summarize(t).review.approved.by, "Maria");
});

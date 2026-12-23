import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";
import { planProofs, approveProofs } from "./fixtures/proofs.mjs";
import { loadPlaybook, loadTeam, modelRuleErrors, resolveTeam } from "../src/config.mjs";
import { MEASURES } from "../src/visual/measures.mjs";

const make = () => engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", port: 3110 }).task;
const send = (t, role, verdict, extra = {}) => {
  const a = t.assignments[role];
  const models = [a?.kind === "review" || a?.kind === "gate" ? "controllore" : "autore"];
  const plan = a?.kind === "work" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip ? { paths: ["src/"], tests: planProofs(t, extra.skip) } : {};
  const r = engine.submit(t, role, { assignmentId: a?.id, verdict, summary: "s", models, ...plan, ...extra });
  assert.ok(r.ok, r.error);
  if (a?.kind === "work" && t.steps[a.step].status === "waiting_proof") approveProofs(engine, t, extra.skip);
  if (a?.kind === "review" && verdict === "approved" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip) engine.admit(t);
  return r;
};
const scanned = (t) => {
  if (t.steps.scan?.status === "scanning") engine.scanResult(t, "scan", { status: "ok", clean: true, grave: false, summary: "Scansione pulita" });
};
// backend e frontend consegnati e approvati: la QA visuale parte al posto della QA.
const toVisual = (skip) => {
  const t = make();
  send(t, "backend", "done", { skip, files: skip ? [] : [] });
  send(t, "cto", "approved");
  send(t, "backend", "done");
  send(t, "reviewer", "approved");
  if (!skip?.includes("frontend")) {
    send(t, "frontend", "done");
    send(t, "reviewer", "approved");
  }
  return t;
};
// Copertura completa: senza tutte le misure richieste superate un "ok" viene declassato.
const measures = (statusOf = () => "passed") => MEASURES.map((m) => ({ id: m.id, phase: m.phase, size: m.size, input: m.input, status: statusOf(m) }));
const clean = (t, extra = {}) => {
  const r = engine.visualResult(t, "visual", { status: "ok", summary: "QA visuale superata", findings: [], probes: [], models: ["m1"], calls: 2, measures: measures(), scope: "full", engines: ["chromium"], ...extra });
  assert.ok(r.ok, r.error);
  return r;
};

test("con il frontend la QA visuale parte prima della QA, senza incarico a un agente", () => {
  const t = toVisual();
  assert.equal(t.steps.visual.status, "visual_qa");
  assert.equal(t.steps.qa.status, "pending");
  assert.deepEqual(Object.keys(t.assignments), []);
});

test("visualApplicable: senza lavoro frontend non si applica, con un file di interfaccia sì", () => {
  const skipped = toVisual(["frontend"]);
  assert.equal(engine.visualApplicable(skipped), false);
  const withUi = toVisual(["frontend"]);
  withUi.steps.backend.files = ["app/page.tsx"];
  assert.equal(engine.visualApplicable(withUi), true);
  const css = toVisual(["frontend"]);
  css.steps.backend.files = ["src/index.css"];
  assert.equal(engine.visualApplicable(css), true);
  const pub = toVisual(["frontend"]);
  pub.steps.backend.files = ["public/logo.svg"];
  assert.equal(engine.visualApplicable(pub), true);
  const server = toVisual(["frontend"]);
  server.steps.backend.files = ["src/server.mjs", "README.md"];
  assert.equal(engine.visualApplicable(server), false);
  // frontend non saltato: sempre applicabile.
  assert.equal(engine.visualApplicable(toVisual()), true);
});

test("skipped: passo saltato; senza interfaccia anche il QA si salta, nessun incarico", () => {
  const t = toVisual(["frontend"]);
  const r = engine.visualResult(t, "visual", { status: "skipped" });
  assert.ok(r.ok, r.error);
  assert.deepEqual([t.steps.visual.status, t.steps.visual.skipped], ["done", true]);
  assert.match(t.steps.visual.summary, /visual QA not applicable: no frontend work/);
  assert.deepEqual([t.steps.qa.status, t.steps.qa.skipped], ["done", true]);
  assert.equal(t.assignments.qa, undefined);
  assert.equal((t.history ?? []).find((h) => h.kind === "visual")?.verdict, "skipped");
});

test("failed: passo bloccato con notifica", () => {
  const t = toVisual();
  const r = engine.visualResult(t, "visual", { status: "failed", summary: "QA visuale non eseguita" });
  assert.equal(t.steps.visual.status, "blocked");
  const note = r.effects.find((e) => e.type === "notify" && e.event === "blocked");
  assert.ok(note, JSON.stringify(r.effects));
  assert.match(note.reason, /non eseguita/);
  assert.equal(t.assignments.qa, undefined);
});

test("app non avviata: torna agli autori con il motivo, due volte; poi si blocca e avvisa", () => {
  const t = toVisual();
  for (const giro of [1, 2]) {
    const r = engine.visualResult(t, "visual", { status: "failed", summary: "app non avviata: nessuna risposta HTTP 200" });
    assert.ok(r.ok, r.error);
    assert.equal(t.steps.visual.appFailRounds, giro);
    assert.notEqual(t.steps.visual.status, "blocked");
    assert.ok(t.steps.backend.feedback.some((f) => /non ha potuto avviare l'app/.test(f)));
    // Gli autori riconsegnano e la QA visuale riparte.
    t.steps.visual.status = "visual_qa";
  }
  const r = engine.visualResult(t, "visual", { status: "failed", summary: "app non avviata: nessuna risposta HTTP 200" });
  assert.equal(t.steps.visual.status, "blocked");
  assert.ok(r.effects.find((e) => e.type === "notify" && e.event === "blocked"));
});

test("unavailable: la QA prosegue col brief NON ESEGUITA, mai superata", () => {
  const t = toVisual();
  const r = engine.visualResult(t, "visual", { status: "unavailable", summary: "nessun modello ha risposto", calls: 4 });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.visual.status, "done");
  assert.match(t.steps.visual.summary, /^QA visuale NON ESEGUITA: nessun modello/);
  const note = r.effects.find((e) => e.type === "notify");
  assert.equal(note.event, "visual_not_run");
  const deliver = (t.history ?? []).find((h) => h.kind === "visual" && h.type === "deliver");
  assert.equal(deliver.verdict, "not_run");
  assert.equal(t.steps.visual.calls, 4);
  assert.equal(t.assignments.qa.step, "qa");
  const brief = engine.brief(t, t.assignments.qa);
  assert.match(brief, /NON ESEGUITA/);
  assert.doesNotMatch(brief, /QA visuale superata/i);
});

test("ok senza rilievi è passed; ok con rilievi è found; partial conserva lo stato", () => {
  const a = toVisual();
  clean(a);
  assert.equal((a.history ?? []).find((h) => h.kind === "visual")?.verdict, "passed");
  assert.equal(a.assignments.qa.step, "qa");

  const b = toVisual();
  clean(b, { findings: [{ id: "f1", kind: "model", text: "punto fuori" }] });
  assert.equal((b.history ?? []).find((h) => h.kind === "visual")?.verdict, "found");
  assert.deepEqual(b.steps.visual.findings.map((f) => f.id), ["f1"]);

  const c = toVisual();
  clean(c, { status: "partial", findings: [] });
  assert.equal((c.history ?? []).find((h) => h.kind === "visual")?.verdict, "partial");
});

test("la QA deve consegnare un verdetto motivato per ogni rilievo, senza id ignoti né duplicati", () => {
  const t = toVisual();
  clean(t, { findings: [{ id: "f1", kind: "model", text: "x" }, { id: "f2", kind: "dom", text: "y" }] });
  const qa = t.assignments.qa;
  const go = (visual, extra = {}) => engine.submit(t, "qa", { assignmentId: qa.id, verdict: "passed", summary: "s", models: ["controllore"], visual, ...extra });
  assert.equal(go([]).ok, false, "senza verdetti");
  assert.equal(go([{ id: "f1", verdict: "false", reason: "ok" }]).ok, false, "manca f2");
  assert.equal(go([{ id: "f1", verdict: "false", reason: "" }, { id: "f2", verdict: "false", reason: "ok" }]).ok, false, "motivo vuoto");
  assert.equal(go([{ id: "f1", verdict: "no", reason: "x" }, { id: "f2", verdict: "false", reason: "ok" }]).ok, false, "verdetto invalido");
  assert.equal(go([{ id: "f1", verdict: "false", reason: "x" }, { id: "f2", verdict: "false", reason: "y" }, { id: "zz", verdict: "false", reason: "z" }]).ok, false, "id ignoto");
  assert.equal(go([{ id: "f1", verdict: "false", reason: "x" }, { id: "f1", verdict: "false", reason: "y" }]).ok, false, "duplicato");
});

test("un rilievo vero non può arrivare con passed; con defects torna ai fixes", () => {
  const t = toVisual();
  clean(t, { findings: [{ id: "f1", kind: "model", text: "punto fuori" }] });
  const qa = t.assignments.qa;
  const verdicts = [{ id: "f1", verdict: "true", reason: "esce dallo schermo" }];
  const passed = engine.submit(t, "qa", { assignmentId: qa.id, verdict: "passed", summary: "s", models: ["controllore"], visual: verdicts });
  assert.equal(passed.ok, false);
  assert.match(passed.error, /a true finding is a defect: passed cannot be delivered|a true finding must also be listed in defects/);
  // Un vero senza difetti indicati è rifiutato anche con failed.
  const noDefects = engine.submit(t, "qa", { assignmentId: qa.id, verdict: "failed", summary: "s", models: ["controllore"], visual: verdicts, defects: [] });
  assert.equal(noDefects.ok, false);
  assert.match(noDefects.error, /every defect must have a step among: backend, frontend/);
  // Con failed e defects verso i fixes: accettato, il lavoro torna indietro.
  const failed = engine.submit(t, "qa", { assignmentId: qa.id, verdict: "failed", summary: "s", models: ["controllore"], visual: verdicts, defects: [{ step: "frontend", text: "header fuori schermo" }] });
  assert.ok(failed.ok, failed.error);
  // I difetti tornano allo sviluppatore quando anche security ha un esito (contratto v30).
  assert.equal(t.steps.qa.status, "gate_failed");
  scanned(t);
  assert.ok(engine.submit(t, "security", { assignmentId: t.assignments.security.id, verdict: "passed", summary: "s", models: ["controllore"] }).ok);
  assert.equal(t.steps.qa.status, "pending");
  assert.match(t.steps.frontend.feedback.at(-1), /header fuori schermo/);
  // Verdetti nel diario, una riga per rilievo.
  const line = (t.history ?? []).find((h) => h.type === "visual" && /f1/.test(h.text ?? ""));
  assert.ok(line, JSON.stringify(t.history));
  assert.match(line.text, /vero — esce dallo schermo/);
});

test("rilievo falso con passed è accettato e la QA chiude", () => {
  const t = toVisual();
  clean(t, { findings: [{ id: "f1", kind: "model", text: "x" }] });
  const qa = t.assignments.qa;
  const r = engine.submit(t, "qa", { assignmentId: qa.id, verdict: "passed", summary: "s", models: ["controllore"], visual: [{ id: "f1", verdict: "false", reason: "il pulsante c'è" }] });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.qa.status, "done");
  assert.equal(t.steps.scan.status, "scanning");
});

test("retry e recheck ripetono la QA visuale", () => {
  const t = toVisual();
  engine.visualResult(t, "visual", { status: "failed", summary: "QA visuale non eseguita" });
  assert.ok(engine.retry(t).ok);
  assert.equal(t.steps.visual.status, "visual_qa");

  // Un merge con progetto avanzato ripete anche la QA visuale.
  const d = toVisual();
  clean(d);
  send(d, "qa", "passed");
  scanned(d);
  send(d, "security", "passed");
  engine.merged(d, "merge", { ok: false, kind: "updated" });
  assert.equal(d.steps.visual.status, "visual_qa");
});

test("il playbook con la QA visuale è valido; un gate non la elenca in fixes", () => {
  const team = resolveTeam(loadTeam("dev"), loadPlaybook("feature"));
  assert.deepEqual(modelRuleErrors(team, loadPlaybook("feature")), []);
  const bad = JSON.parse(JSON.stringify(loadPlaybook("feature")));
  bad.steps.find((s) => s.id === "qa").fixes.push("visual");
  assert.ok(modelRuleErrors(team, bad).some((e) => /visual/.test(e)), modelRuleErrors(team, bad).join("\n"));
});

test("visualResult salva le misure; un ok senza copertura è declassato a partial", () => {
  const t = toVisual();
  clean(t);
  assert.equal(t.steps.visual.measures.length, 9);
  assert.equal(t.steps.visual.visualScope, "full");
  assert.equal(t.steps.visual.visualStatus, "ok");

  const b = toVisual();
  const untried = measures((m) => (m.phase === "mobile" ? "not_run" : "passed"));
  const r = engine.visualResult(b, "visual", { status: "ok", summary: "QA visuale superata", findings: [], measures: untried, scope: "full", notTried: [{ id: "phone-360x740", reason: "desktop non superato" }] });
  assert.ok(r.ok, r.error);
  assert.equal(b.steps.visual.visualStatus, "partial");
  assert.match(b.steps.visual.summary, /non provate/i, b.steps.visual.summary);
  assert.match(b.steps.visual.summary, /phone-360x740/);
  const deliver = (b.history ?? []).find((h) => h.kind === "visual" && h.type === "deliver");
  assert.equal(deliver.verdict, "partial");
  // Il brief del gate non lo lascia passare per superato.
  const brief = engine.brief(b, b.assignments.qa);
  assert.doesNotMatch(brief, /QA visuale superata/i);
});

test("il brief del gate mostra la tabella delle misure, le non provate e l'emulazione", () => {
  const t = toVisual();
  clean(t, { measures: measures((m) => (m.phase === "mobile" ? "not_run" : "passed")) });
  t.steps.visual.measures.find((m) => m.id === "phone-360x740").reason = "desktop non superato";
  const brief = engine.brief(t, t.assignments.qa);
  assert.match(brief, /desktop-1280x800/);
  assert.match(brief, /phone-360x740/);
  assert.match(brief, /una misura non provata non è superata/i);
  assert.match(brief, /desktop non superato/);
  assert.match(brief, /emulazione/i);
  assert.match(brief, /WebKit/);

  // Ambito ridotto: il brief lo dice, il telefono non è richiesto.
  const d = toVisual();
  clean(d, { measures: measures((m) => (m.phase === "desktop" ? "passed" : "not_required")), scope: "desktop" });
  assert.match(engine.brief(d, d.assignments.qa), /solo desktop/i);
});

test("il brief del piano chiede di dichiarare l'ambito della QA visuale", () => {
  const t = make();
  const a = Object.values(t.assignments).find((x) => x.step === "plan");
  assert.ok(a, JSON.stringify(t.assignments));
  assert.match(engine.brief(t, a), /QA visuale: solo desktop/);
});

test("waiveVisual: chiude il passo visuale bloccato come NON ESEGUITA, con chi e perché", () => {
  const t = toVisual();
  engine.visualResult(t, "visual", { status: "failed", summary: "QA visuale non eseguita" });
  assert.equal(engine.waiveVisual(t, { by: "x", reason: "" }).ok, false);
  const r = engine.waiveVisual(t, { by: "Alessio", reason: "app senza interfaccia utile" });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.visual.status, "done");
  assert.match(t.steps.visual.summary, /visual QA NOT RUN: waived by Alessio: app senza interfaccia utile/);
  assert.equal(engine.waiveVisual(t, { by: "x", reason: "y" }).ok, false);
});

import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";
import { loadPlaybook, loadTeam, modelRuleErrors } from "../src/config.mjs";

const make = () => engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", port: 3110 }).task;
const send = (t, role, verdict, extra = {}) => {
  const a = t.assignments[role];
  const models = [a?.kind === "review" || a?.kind === "gate" ? "controllore" : "autore"];
  const r = engine.submit(t, role, { assignmentId: a?.id, verdict, summary: "s", models, ...extra });
  assert.ok(r.ok, r.error);
  return r;
};
const visualDone = (t) => {
  if (t.steps.visual?.status === "visual_qa") assert.ok(engine.visualResult(t, "visual", { status: "ok", summary: "QA visuale superata", findings: [] }).ok);
};
// Fino al passo scan: piano, lavoro, review, QA superato.
const toScan = () => {
  const t = make();
  send(t, "backend", "done");
  send(t, "cto", "approved");
  send(t, "backend", "done");
  send(t, "reviewer", "approved");
  send(t, "frontend", "done");
  send(t, "reviewer", "approved");
  visualDone(t);
  const r = send(t, "qa", "passed");
  return { t, r };
};
const ok = (t, extra = {}) => engine.scanResult(t, "scan", { status: "ok", clean: true, grave: false, summary: 'Scansione pulita: 0 segnalazioni\nStrumenti: gitleaks ok, semgrep ok', findings: [], ...extra });
const grave = {
  status: "ok",
  clean: false,
  grave: true,
  summary: 'Scansione GRAVE: 1 segnalazioni\nStrumenti: gitleaks ok (1)',
  // Il valore è composto a runtime (nei sorgenti non si scrive un segreto con la forma vera) e
  // sta solo nel finding: il motore non deve copiarlo né nel feedback né nella storia.
  findings: [{ tool: "gitleaks", rule: "generic-api-key", file: "src/config.js", line: 3, commit: "abc1234", severity: "high", grave: true, message: "segreto rilevato", fixAvailable: false, secret: 
    `sk-${"abcdefghijklmnopqrstuvwx"}` }],
};

test("dopo il QA la scansione parte da sola, senza incarico a nessun agente", () => {
  const { t, r } = toScan();
  assert.equal(t.steps.scan.status, "scanning");
  assert.deepEqual(r.effects.filter((e) => e.type === "scan").map((e) => e.step), ["scan"]);
  assert.equal(t.steps.security.status, "pending");
  assert.deepEqual(Object.keys(t.assignments), []);
});

test("esito grave: torna a chi sviluppa, la scansione si ripete, security non riceve nulla", () => {
  const { t } = toScan();
  const r = engine.scanResult(t, "scan", grave);
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.scan.status, "pending");
  assert.equal(t.steps.security.status, "pending");
  assert.equal(t.assignments.security, undefined);
  assert.deepEqual(Object.keys(t.assignments).sort(), ["backend", "frontend"]);
  for (const role of ["backend", "frontend"]) assert.match(t.steps[role].feedback.at(-1), /Scan: src\/config\.js:3 generic-api-key/);
  // Nel feedback e nella storia solo posizione e regola: il valore del finding non passa.
  assert.match(t.steps.backend.feedback.at(-1), /^Scan: src\/config\.js:3 generic-api-key$/);
  assert.equal(JSON.stringify(t.steps).includes(grave.findings[0].secret), false);
  assert.equal(JSON.stringify(t.history).includes(grave.findings[0].secret), false);
});

test("esito pulito: la scansione è fatta e security riceve il riassunto nel brief", () => {
  const { t } = toScan();
  ok(t);
  assert.equal(t.steps.scan.status, "done");
  assert.equal(t.assignments.security.step, "security");
  const brief = engine.brief(t, t.assignments.security);
  assert.match(brief, /Risultato di "scan":/);
  assert.match(brief, /Scansione pulita/);
  assert.match(brief, /\.yano-scan-ignore\.json/);
  assert.match(brief, /autorizzazioni/);
  assert.match(brief, /il test che la dimostra/);
  assert.match(brief, /\.yano\/scan\/scan\.json/);
});

test("strumento assente o fallito: passo bloccato, mai pulito", () => {
  const { t } = toScan();
  const r = engine.scanResult(t, "scan", { status: "failed", clean: false, grave: false, summary: "Scansione non conclusa\n! gitleaks: strumento non trovato", findings: [] });
  assert.equal(t.steps.scan.status, "blocked");
  const note = r.effects.find((e) => e.type === "notify" && e.event === "blocked");
  assert.ok(note, JSON.stringify(r.effects));
  assert.match(note.reason, /gitleaks/);
  assert.equal(t.assignments.security, undefined);
  // Ripresa: si rifà la scansione, non si salta.
  assert.ok(engine.retry(t).ok);
  assert.equal(t.steps.scan.status, "scanning");
});

test("scanResult senza scansione in corso è rifiutato", () => {
  assert.equal(engine.scanResult(make(), "scan", { status: "ok" }).ok, false);
});

test("il playbook con la scansione passa il controllo dei modelli; un gate non può correggerla", () => {
  const team = loadTeam("dev");
  assert.deepEqual(modelRuleErrors(team, loadPlaybook("feature")), []);
  const bad = JSON.parse(JSON.stringify(loadPlaybook("feature")));
  bad.steps.find((s) => s.id === "qa").fixes.push("scan");
  assert.ok(modelRuleErrors(team, bad).some((e) => /scan/.test(e)), modelRuleErrors(team, bad).join("\n"));
  const noFixes = JSON.parse(JSON.stringify(loadPlaybook("feature")));
  delete noFixes.steps.find((s) => s.id === "scan").fixes;
  assert.ok(modelRuleErrors(team, noFixes).some((e) => /fixes/.test(e)), modelRuleErrors(team, noFixes).join("\n"));
});

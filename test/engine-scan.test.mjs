import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";
import { planProofs, approveProofs } from "./fixtures/proofs.mjs";
import { loadPlaybook, loadTeam, modelRuleErrors, resolveTeam } from "../src/config.mjs";

const make = () => engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", port: 3110 }).task;
const send = (t, role, verdict, extra = {}) => {
  const a = t.assignments[role];
  const models = [a?.kind === "review" || a?.kind === "gate" ? "controllore" : "autore"];
  const plan = a?.kind === "work" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip ? { paths: ["src/"], tests: planProofs(t, extra.skip) } : {};
  const r = engine.submit(t, role, { assignmentId: a?.id, verdict, summary: "s", models, ...plan, ...extra });
  assert.ok(r.ok, r.error);
  if (a?.kind === "work" && t.steps[a.step].status === "waiting_proof") approveProofs(engine, t, extra.skip);
  // Nella prova il gate lo fa chi chiama: il piano approvato ammette lo sviluppo.
  if (a?.kind === "review" && verdict === "approved" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip) engine.admit(t);
  return r;
};
const visualDone = (t) => {
  if (t.steps.visual?.status !== "visual_qa") return null;
  const r = engine.visualResult(t, "visual", { status: "ok", summary: "QA visuale superata", findings: [] });
  assert.ok(r.ok, r.error);
  return r;
};
// Fino al passo scan: piano, lavoro, review; la QA visuale fa partire anche la scansione.
const toScan = () => {
  const t = make();
  send(t, "backend", "done");
  send(t, "cto", "approved");
  send(t, "backend", "done");
  send(t, "reviewer", "approved");
  send(t, "frontend", "done");
  const started = send(t, "reviewer", "approved");
  const visual = visualDone(t);
  const r = send(t, "qa", "passed");
  return { t, r, visual, started };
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

test("la scansione parte insieme alla QA visuale, senza incarico a nessun agente", () => {
  const { t, started } = toScan();
  assert.equal(t.steps.scan.status, "scanning");
  assert.deepEqual(started.effects.filter((e) => e.type === "scan").map((e) => e.step), ["scan"]);
  assert.ok(started.effects.some((e) => e.type === "visual"), "QA visuale e scansione partono insieme");
  assert.equal(t.steps.security.status, "pending", "security aspetta il rapporto della scansione");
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
  assert.match(brief, /suppressions di yano_submit/);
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
  const team = resolveTeam(loadTeam("dev"), loadPlaybook("feature"));
  assert.deepEqual(modelRuleErrors(team, loadPlaybook("feature")), []);
  const bad = JSON.parse(JSON.stringify(loadPlaybook("feature")));
  bad.steps.find((s) => s.id === "qa").fixes.push("scan");
  assert.ok(modelRuleErrors(team, bad).some((e) => /scan/.test(e)), modelRuleErrors(team, bad).join("\n"));
  const noFixes = JSON.parse(JSON.stringify(loadPlaybook("feature")));
  delete noFixes.steps.find((s) => s.id === "scan").fixes;
  assert.ok(modelRuleErrors(team, noFixes).some((e) => /fixes/.test(e)), modelRuleErrors(team, noFixes).join("\n"));
});

// --- v10 (t22): falsi positivi, giudizio di security, eccezioni approvate dall'utente -----------

const SUPP = { tool: "gitleaks", rule: "generic-api-key", file: "src/config.js", line: 3, commit: "abc1234", reason: "chiave finta del fixture" };
const other = (patch) => ({ ...grave, findings: grave.findings.map((f) => ({ ...f, ...patch })) });

// Dopo un esito grave: chi sviluppa corregge, la QA rifà, la scansione riparte.
const afterFixes = (t) => {
  send(t, "backend", "done");
  send(t, "reviewer", "approved");
  send(t, "frontend", "done");
  send(t, "reviewer", "approved");
  visualDone(t);
  send(t, "qa", "passed");
  assert.equal(t.steps.scan.status, "scanning");
};
// Fino al giudizio: prima scansione grave, correzione, stesse segnalazioni.
const toJudgment = () => {
  const { t } = toScan();
  assert.ok(engine.scanResult(t, "scan", grave).ok);
  afterFixes(t);
  assert.ok(engine.scanResult(t, "scan", grave).ok);
  assert.equal(t.steps.scan.status, "judging");
  return t;
};
const judge = (t, extra = {}) =>
  engine.submit(t, "security", { assignmentId: t.assignments.security?.id, verdict: "done", summary: "giudizio", models: ["security"], ...extra });

test("stesse segnalazioni gravi due volte: giudizio a security, nessun ritorno agli sviluppatori", () => {
  const { t } = toScan();
  assert.ok(engine.scanResult(t, "scan", grave).ok);
  assert.equal(t.steps.scan.round, 1);
  afterFixes(t);
  const r = engine.scanResult(t, "scan", grave);
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.scan.status, "judging");
  assert.equal(t.steps.scan.round, 1, "il giudizio non è un giro di correzione");
  assert.deepEqual(Object.keys(t.assignments), ["security"]);
  const d = r.effects.find((e) => e.type === "dispatch");
  assert.deepEqual([d.role, d.assignment.step, d.assignment.kind], ["security", "scan", "judgment"]);
  assert.equal(r.effects.some((e) => e.type === "cancel"), false);
});

test("segnalazioni diverse al secondo giro tornano agli sviluppatori", () => {
  const { t } = toScan();
  assert.ok(engine.scanResult(t, "scan", grave).ok);
  afterFixes(t);
  // Una riga in più: non è la stessa segnalazione, nessuna eccezione la copre.
  const r = engine.scanResult(t, "scan", other({ line: 9 }));
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.scan.status, "pending");
  assert.equal(t.assignments.security, undefined);
  assert.deepEqual(Object.keys(t.assignments).sort(), ["backend", "frontend"]);
});

test("brief del giudizio: elenco dei rilievi senza valori", () => {
  const t = toJudgment();
  const brief = engine.brief(t, t.assignments.security);
  assert.match(brief, /già bocciato una volta gli stessi rilievi/);
  assert.match(brief, /- gitleaks generic-api-key src\/config\.js:3 abc1234/);
  assert.match(brief, /suppressions/);
  assert.match(brief, /Non scrivere \.yano-scan-ignore\.json/);
  assert.equal(brief.includes(grave.findings[0].secret), false);
});

test("suppressions valide: passo in attesa dell'utente, nessuna eccezione ancora attiva", () => {
  const t = toJudgment();
  const r = judge(t, { suppressions: [SUPP] });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.scan.status, "approval");
  assert.equal(t.pending.kind, "scan");
  assert.equal(t.pending.step, "scan");
  assert.deepEqual(t.pending.entries.map((e) => e.tool), ["gitleaks"]);
  assert.match(t.pending.label, /eccezioni alla scansione: 1 segnalazioni \(gitleaks generic-api-key src\/config\.js:3\)/);
  const note = r.effects.find((e) => e.type === "notify" && e.event === "approval");
  assert.ok(note, JSON.stringify(r.effects));
  assert.equal(t.steps.scan.judged.length, 1);
  assert.equal(JSON.stringify(t).includes(grave.findings[0].secret), false);
});

test("approvazione: effetto scan-ignore, riscansione e passo superato", () => {
  const t = toJudgment();
  assert.ok(judge(t, { suppressions: [SUPP] }).ok);
  const r = engine.decisionScan(t, { ok: true, by: "Alessio" });
  assert.ok(r.ok, r.error);
  const ignore = r.effects.find((e) => e.type === "scan-ignore");
  assert.equal(ignore.step, "scan");
  assert.equal(ignore.by, "Alessio");
  assert.deepEqual(ignore.entries.map((e) => e.reason), [SUPP.reason]);
  assert.equal(t.pending, undefined);
  assert.equal(t.steps.scan.status, "scanning");
  ok(t);
  assert.equal(t.steps.scan.status, "done");
  assert.equal(t.assignments.security.step, "security");
});

test("approvazione negata: passo bloccato, nessuna riscansione", () => {
  const t = toJudgment();
  assert.ok(judge(t, { suppressions: [SUPP] }).ok);
  const r = engine.decisionScan(t, { ok: false, by: "Alessio" });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.scan.status, "blocked");
  assert.equal(t.steps.scan.blockReason, "eccezioni alla scansione negate da Alessio");
  assert.equal(r.effects.some((e) => e.type === "scan" || e.type === "scan-ignore"), false);
  assert.equal(t.pending, undefined);
});

test("suppressions fuori dal giudizio: consegna rifiutata", () => {
  const t = make();
  const a = t.assignments.backend;
  const r = engine.submit(t, "backend", { assignmentId: a.id, verdict: "done", summary: "s", models: ["a"], suppressions: [SUPP] });
  assert.equal(r.ok, false);
  assert.equal(r.error, "suppressions vale solo quando giudichi la scansione");
  assert.equal(t.assignments.backend, a);
});

test("suppressione incompleta, non corrispondente o ripetuta: consegna rifiutata", () => {
  const t = toJudgment();
  const { reason, ...noReason } = SUPP;
  let r = judge(t, { suppressions: [noReason] });
  assert.equal(r.error, "suppressione 1 incompleta: servono tool, rule, file e un motivo");
  r = judge(t, { suppressions: [{ ...SUPP, rule: "altra-regola" }] });
  assert.equal(r.error, "suppressione 1 non corrisponde a una segnalazione grave: gitleaks altra-regola src/config.js:3");
  r = judge(t, { suppressions: [SUPP, SUPP] });
  assert.equal(r.error, "suppressione 2 ripetuta: gitleaks generic-api-key src/config.js:3");
  assert.equal(t.steps.scan.status, "judging", "lo stato non cambia quando la consegna è rifiutata");
  assert.equal(t.pending, undefined);
});

test("difetti veri dichiarati: torna agli sviluppatori, e lo stesso gruppo non si giudica due volte", () => {
  const t = toJudgment();
  const r = judge(t, { suppressions: [] });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.scan.status, "pending");
  assert.deepEqual(Object.keys(t.assignments).sort(), ["backend", "frontend"]);
  assert.match(t.steps.backend.feedback.at(-1), /Scan: gitleaks generic-api-key src\/config\.js:3/);
  assert.equal(t.pending, undefined);
  afterFixes(t);
  const again = engine.scanResult(t, "scan", grave);
  assert.ok(again.ok, again.error);
  assert.equal(t.steps.scan.status, "blocked");
  assert.equal(t.steps.scan.blockReason, "le stesse segnalazioni sono già state giudicate: serve una correzione vera");
  assert.equal(t.assignments.security, undefined);
});

test("l'eccezione copre l'identità esatta del rilievo, mai una riga qualsiasi", () => {
  const t = toJudgment();
  assert.ok(judge(t, { suppressions: [{ ...SUPP, line: null, commit: null }] }).ok);
  assert.deepEqual([t.pending.entries[0].line, t.pending.entries[0].commit], [3, "abc1234"]);
});

test("una segnalazione nuova dopo un giudizio torna agli sviluppatori", () => {
  const t = toJudgment();
  assert.ok(judge(t, { suppressions: [SUPP] }).ok);
  assert.ok(engine.decisionScan(t, { ok: true, by: "Alessio" }).ok);
  assert.equal(t.steps.scan.status, "scanning");
  // Un'altra riga è una segnalazione nuova: nessuna eccezione la copre.
  assert.ok(engine.scanResult(t, "scan", other({ line: 9 })).ok);
  assert.equal(t.steps.scan.status, "pending");
  assert.deepEqual(Object.keys(t.assignments).sort(), ["backend", "frontend"]);
});

// Motore puro: i task già bloccati dal controllo non indipendente (contratto v38, task t73).
// La storia degli autori non si riscrive: si cambiano i soli modelli di controllo nello snapshot del
// task, e il retry riparte dal controllo. Nessun file della home, nessun processo, nessun git.
import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";
import { loadPlaybook } from "../src/config.mjs";

const KIMI = "group:kimi-k3.1-pro";
const ALTRO = "group:altro-controllore";
const MUSE = "opencode-go:muse-spark-1.3-contributor";
const DEEP = "opencode-go:deepseek-v4.1-flash";
const FREE = "group:gratuito:free";
const MANAGERS = ["cto"];

/** La fixture t59 di §B.2: backend fatto da muse e deepseek, controlli congelati su muse. */
const fixture = ({ mergeAuthors = [MUSE], planAuthors = [DEEP], backendAdvisors = [] } = {}) => {
  const t = engine.createTask(loadPlaybook("feature"), { id: "t59", title: "x", description: "y", worktree: "/w", port: 3100 }).task;
  t.assignments = {};
  t.models = { agents: { cto: KIMI, reviewer: MUSE, qa: MUSE, security: MUSE, backend: DEEP, frontend: DEEP }, advisor: null, manager: KIMI, levels: { manager: KIMI, workers: [MUSE, DEEP], advisor: KIMI } };
  for (const id of Object.keys(t.steps)) {
    t.steps[id].status = "pending";
    t.steps[id].authorModels = [];
    t.steps[id].advisorModels = [];
  }
  t.steps.plan.status = "done";
  t.steps.plan.authorModels = planAuthors;
  t.steps.backend.status = "blocked";
  t.steps.backend.authorModels = [MUSE, DEEP];
  t.steps.backend.advisorModels = backendAdvisors;
  t.steps.backend.summary = "consegnato";
  t.steps.backend.files = ["src/a.mjs"];
  t.steps.backend.blockReason = `controllo non indipendente: chi controlla ha usato [${MUSE}], chi ha lavorato [${MUSE}, ${DEEP}]. Cambia modello con "yano model set" e poi riprendi il task.`;
  t.history = [{ at: new Date().toISOString(), type: "blocked", step: "backend", text: t.steps.backend.blockReason }];
  t.steps.frontend.status = "done";
  t.steps.frontend.authorModels = [DEEP];
  t.steps.merge.authorModels = mergeAuthors;
  return t;
};

const control = (report, role) => report.controls.find((c) => c.role === role);

test("rapporto: autori della storia, controllori dello snapshot e conflitti", () => {
  const t = fixture();
  const r = engine.modelTaskReport(t, { managers: MANAGERS, served: [KIMI, ALTRO, MUSE, DEEP] });
  assert.equal(r.taskId, "t59");
  assert.equal(r.state, "running");
  assert.equal(r.frozen, true);
  assert.deepEqual(r.controls.map((c) => c.role), ["cto", "reviewer", "qa", "security", "backend"]);
  assert.deepEqual(r.authors.map((a) => a.model).sort(), [MUSE, DEEP].sort());
  assert.deepEqual(r.authors.find((a) => a.model === MUSE).steps, ["backend", "merge"]);
  assert.deepEqual(r.authors.find((a) => a.model === MUSE).roles, ["backend"]);
  assert.deepEqual(r.authors.find((a) => a.model === DEEP).steps, ["plan", "backend", "frontend"]);

  // Una review controlla il passo che revisiona; un gate controlla i suoi `fixes` non saltati.
  assert.deepEqual(control(r, "reviewer").checks, ["backend", "frontend"]);
  assert.equal(control(r, "qa").kind, "gate");
  assert.deepEqual(control(r, "qa").checks, ["backend", "frontend"]);
  assert.deepEqual(control(r, "security").checks, ["backend", "frontend"]);
  assert.deepEqual(control(r, "backend").checks, ["merge"]);
  assert.equal(control(r, "cto").manager, true);
  for (const role of ["reviewer", "qa", "security"]) assert.deepEqual(control(r, role).conflicts, [MUSE], `${role} in conflitto con la storia`);
  assert.deepEqual(control(r, "backend").conflicts, []);
  assert.equal(r.independent, false);
  // Un modello che ha lavorato una volta sola non è mai candidato, per nessun ruolo (#9 sull'unione).
  assert.deepEqual(r.candidates.map((c) => c.model), [KIMI, ALTRO]);
  assert.deepEqual(r.candidates.find((c) => c.model === KIMI).per, ["cto", "reviewer", "qa", "security", "backend"]);
});

test("check dei gate: un fixes saltato non entra nei checks, il marker usa l'id del gate", () => {
  const t = fixture();
  t.steps.frontend.skipped = true;
  const r = engine.modelTaskReport(t, { managers: MANAGERS });
  assert.deepEqual(control(r, "qa").checks, ["backend"]);
  assert.deepEqual(control(r, "qa").conflicts, [MUSE]);
  const ok = engine.modelTaskCheck(t, { role: "qa", model: KIMI, managers: MANAGERS });
  assert.deepEqual(ok, { ok: true, roles: ["qa"] });
  assert.deepEqual(engine.applyModelTask(t, { roles: ok.roles, model: KIMI }).restart, [{ role: "qa", step: "qa" }]);
  assert.deepEqual(t.pendingModels.qa.step, "qa");
});

test("caso t59: il cambio globale non sblocca il task esistente, il retry resta bloccato", () => {
  const t = fixture(); // è già dopo il cambio dei livelli: lo snapshot congela muse
  const steps = structuredClone(t.steps);
  const r = engine.retry(t);
  assert.equal(r.ok, false);
  assert.match(r.error, /controllo non indipendente su t59, backend/);
  assert.match(r.error, /yano model task t59/);
  assert.deepEqual(r.effects, [], "nessun effetto: né lavoro né commit");
  assert.deepEqual(t.steps, steps, "nessun passo toccato: o tutti o niente");
});

test("recupero legacy senza blockedBy, e anche col marker nuovo", () => {
  const legacy = fixture();
  assert.equal(legacy.steps.backend.blockedBy, undefined);
  assert.equal(engine.retry(legacy).ok, false);

  const nuovo = fixture();
  nuovo.steps.backend.blockedBy = { kind: "independence", control: "review", role: "reviewer", at: new Date().toISOString() };
  assert.equal(engine.retry(nuovo).ok, false);
});

test("apply: solo lo snapshot del task, una voce di diario per ruolo e il marker di riavvio", () => {
  const t = fixture();
  const check = engine.modelTaskCheck(t, { role: "reviewer", model: KIMI, managers: MANAGERS });
  assert.deepEqual(check, { ok: true, roles: ["reviewer"] });
  const applied = engine.applyModelTask(t, { roles: check.roles, model: KIMI, by: "coordinatore" });
  assert.deepEqual(applied, { changed: ["reviewer"], restart: [{ role: "reviewer", step: "backend" }] });
  assert.equal(t.models.agents.reviewer, KIMI);
  assert.equal(t.models.agents.qa, MUSE, "solo il ruolo scelto");
  assert.deepEqual(t.models.levels, { manager: KIMI, workers: [MUSE, DEEP], advisor: KIMI });
  assert.equal(t.models.advisor, null);
  assert.equal(t.models.manager, KIMI);
  const entry = t.history.filter((h) => h.type === "models");
  assert.equal(entry.length, 1);
  assert.equal(entry[0].role, "reviewer");
  assert.match(entry[0].text, /reviewer: opencode-go:muse-spark-1.3-contributor -> group:kimi-k3.1-pro \(solo questo task, richiesto da coordinatore\)/);
  assert.deepEqual({ model: t.pendingModels.reviewer.model, step: t.pendingModels.reviewer.step, by: t.pendingModels.reviewer.by }, { model: KIMI, step: "backend", by: "coordinatore" });
  assert.deepEqual(t.steps.backend.authorModels, [MUSE, DEEP], "la storia degli autori non si riscrive");
});

test("retry dopo il cambio: riparte dal controllo senza rieseguire né toccare il lavoro", () => {
  const t = fixture();
  engine.applyModelTask(t, { roles: engine.modelTaskCheck(t, { model: KIMI, managers: MANAGERS }).roles, model: KIMI });
  const r = engine.retry(t);
  assert.ok(r.ok, r.error);
  assert.ok(["review_queued", "reviewing"].includes(t.steps.backend.status), `atteso il controllo, non il lavoro: ${t.steps.backend.status}`);
  assert.equal(t.steps.qa.status, "pending");
  assert.equal(t.steps.security.status, "pending");
  assert.equal(t.steps.backend.summary, "consegnato");
  assert.deepEqual(t.steps.backend.files, ["src/a.mjs"]);
  assert.deepEqual(t.steps.backend.authorModels, [MUSE, DEEP]);
  assert.equal(t.steps.backend.blockReason, undefined);
  assert.equal(t.steps.backend.blockedBy, undefined);
  assert.deepEqual(r.effects.filter((e) => e.type === "commit" || e.type === "merge"), []);
  assert.ok(r.effects.some((e) => e.type === "dispatch" && e.role === "reviewer"), "riparte il controllo");
  assert.ok(!r.effects.some((e) => e.type === "dispatch" && e.role === "backend"), "il lavoro non si riesegue");
});

test("#9: un autore solo fuori dai checks del ruolo è rifiutato da entrambe le forme e fuori dai candidati", () => {
  // `merge` non è fra i checks di reviewer, che revisiona backend e frontend.
  const t = fixture({ mergeAuthors: [MUSE, ALTRO] });
  const perRole = engine.modelTaskCheck(t, { role: "reviewer", model: ALTRO, managers: MANAGERS });
  assert.equal(perRole.ok, false);
  assert.match(perRole.error, /ha lavorato in questo task \(merge\)/);
  const bulk = engine.modelTaskCheck(t, { model: ALTRO, managers: MANAGERS });
  assert.equal(bulk.ok, false);
  assert.match(bulk.error, /ha lavorato in questo task \(merge\)/);
  const r = engine.modelTaskReport(t, { managers: MANAGERS, served: [KIMI, ALTRO] });
  assert.deepEqual(r.candidates.map((c) => c.model), [KIMI], "l'autore fuori dai checks non è candidato");
  // Nessuna scrittura in nessuna delle due forme.
  assert.equal(t.models.agents.reviewer, MUSE);
  assert.equal(t.models.agents.qa, MUSE);
  assert.equal(t.pendingModels, undefined);
  assert.equal(t.history.filter((h) => h.type === "models").length, 0);
});

test("errori di §C.1: stato, ruolo non di controllo, ruolo senza conflitto, nessun conflitto, :free su manager", () => {
  const t = fixture();
  assert.match(engine.modelTaskCheck({ ...t, status: "review_pending" }, { model: KIMI, managers: MANAGERS }).error, /il task t59 non è in corso \(stato: review_pending\)/);
  assert.match(engine.modelTaskCheck(t, { role: "frontend", model: KIMI, managers: MANAGERS }).error, /ruolo non di controllo: frontend \(controllori: cto, reviewer, qa, security, backend\)/);
  assert.match(engine.modelTaskCheck(t, { role: "backend", model: ALTRO, managers: MANAGERS }).error, /ruolo backend non è in conflitto su t59: niente da cambiare/);

  const libero = fixture({ planAuthors: [KIMI] }); // solo cto è in conflitto
  assert.deepEqual(engine.modelTaskCheck(libero, { role: "cto", model: FREE, managers: MANAGERS }), { ok: false, error: `il modello ${FREE} è gratuito: orchestratore, manager e advisor vogliono un modello più capace` });

  const senza = fixture({ planAuthors: [ALTRO], backendAdvisors: [] });
  senza.models.agents = { ...senza.models.agents, reviewer: KIMI, qa: KIMI, security: KIMI };
  assert.match(engine.modelTaskCheck(senza, { model: ALTRO, managers: MANAGERS }).error, /nessun controllo in conflitto su t59: niente da cambiare/);
});

test("#12: dopo il cambio un controllo resterebbe non indipendente (advisor nella storia)", () => {
  const t = fixture({ backendAdvisors: [KIMI] });
  const check = engine.modelTaskCheck(t, { role: "reviewer", model: KIMI, managers: MANAGERS });
  assert.equal(check.ok, false);
  assert.match(check.error, /^controllo non indipendente: reviewer userebbe group:kimi-k3.1-pro/);
  // Per il capo del team l'advisor non conta, come in `independent()`.
  const r = engine.modelTaskReport(t, { managers: MANAGERS, served: [KIMI, ALTRO] });
  assert.deepEqual(r.candidates.find((c) => c.model === KIMI).per, ["cto", "backend"]);
});

test("fixture merge (§B.3): il bulk è rifiutato atomicamente, la forma per ruolo riesce", () => {
  const t = fixture({ mergeAuthors: [MUSE, DEEP] });
  const r = engine.modelTaskReport(t, { managers: MANAGERS });
  assert.deepEqual(control(r, "backend").conflicts, [DEEP]);
  const bulk = engine.modelTaskCheck(t, { model: KIMI, managers: MANAGERS });
  assert.equal(bulk.ok, false);
  assert.match(bulk.error, /il cambio romperebbe il controllo incrociato/);
  assert.equal(t.models.agents.reviewer, MUSE);
  assert.equal(t.pendingModels, undefined);
  assert.deepEqual(engine.modelTaskCheck(t, { role: "backend", model: ALTRO, managers: MANAGERS }), { ok: true, roles: ["backend"] });
  // Dopo il cambio per ruolo, backend non ri-blocca i controllori: nessuna coppia nuova uguale.
  t.models.agents.backend = ALTRO;
  assert.deepEqual(engine.snapshotRuleErrors(t), []);
});

test("messaggio del blocco: indica il comando per questo task, non solo `yano model set`", () => {
  const t = fixture();
  t.assignments = { reviewer: { id: "t59-1", role: "reviewer", step: "backend", kind: "review" } };
  const r = engine.submit(t, "reviewer", { assignmentId: "t59-1", verdict: "approved", summary: "ok", models: [MUSE] });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.backend.status, "blocked");
  assert.equal(t.steps.backend.blockedBy.kind, "independence");
  assert.equal(t.steps.backend.blockedBy.role, "reviewer");
  const reason = r.effects.find((e) => e.event === "blocked").reason;
  assert.match(reason, /Per questo task: "yano model task t59"/);
  assert.match(reason, /"yano model task t59 --control <modello>"/);
  assert.match(reason, /Un "yano model set" vale per i task nuovi, non sblocca questo\./);
  assert.ok(!t.pendingModels, "il blocco non cambia modelli");
});

test("nessun candidato indipendente: errore di §C.1 #10 senza scritture", () => {
  const t = fixture();
  assert.throws(() => engine.modelTaskReport(t, { managers: MANAGERS, served: [MUSE, DEEP] }), /nessun modello indipendente fra quelli serviti: 2 modelli nella storia degli autori/);
  assert.equal(t.pendingModels, undefined);
});

test("blockqa (lavoro independent, non un controllo): il retry riprende il lavoro", () => {
  // blockqa è un passo di lavoro con `independent: true`, senza `kind: gate` né `review`:
  // non è un controllo, quindi `yano model task` non lo tocca e il retry lo rimette in coda.
  const t = engine.createTask(loadPlaybook("refactoring"), { id: "t68", title: "x", description: "y", worktree: "/w", port: 3100 }).task;
  t.assignments = {};
  t.models = { agents: { cto: KIMI, reviewer: KIMI, qa: MUSE, refactorer: DEEP } };
  t.steps.stability.status = "done";
  t.steps.rewrite.status = "done";
  t.steps.rewrite.authorModels = [DEEP];
  t.steps.rewrite.files = ["src/b.mjs"];
  t.steps.blockqa.status = "blocked";
  t.steps.blockqa.summary = "verificato";
  t.steps.blockqa.files = ["refactor/suite.json"];
  t.steps.blockqa.blockReason = `controllo non indipendente: chi controlla ha usato [${MUSE}], chi ha lavorato [${DEEP}]. Cambia modello con "yano model set" e poi riprendi il task.`;
  t.history = [{ at: new Date().toISOString(), type: "blocked", step: "blockqa", text: t.steps.blockqa.blockReason }];
  // qa non è un ruolo di controllo: nessuna eccezione implicita lo rende tale.
  assert.match(engine.modelTaskCheck(t, { role: "qa", model: KIMI, managers: MANAGERS }).error, /ruolo non di controllo: qa/);
  const r = engine.retry(t);
  assert.ok(r.ok, r.error);
  assert.ok(["queued", "working"].includes(t.steps.blockqa.status), `come su main: il lavoro si rimette in coda, non al controllo: ${t.steps.blockqa.status}`);
  assert.ok(r.effects.some((e) => e.type === "dispatch" && e.role === "qa"), "riparte il lavoro con la QA");
  assert.ok(!r.effects.some((e) => e.role === "reviewer" || e.role === "cto"), "nessun controllo coinvolto");
  assert.equal(t.steps.blockqa.summary, "verificato");
  assert.deepEqual(t.steps.blockqa.files, ["refactor/suite.json"]);
  assert.deepEqual(t.steps.blockqa.authorModels, [], "la QA non scrive la storia degli autori");
  assert.deepEqual(r.effects.filter((e) => e.type === "commit" || e.type === "merge"), []);
});

test("independent() non cambia: manager e advisor restano rifiutati come autori", () => {
  const t = fixture();
  // Il manager (cto) controlla il piano: può approvarlo solo se non l'ha scritto lui.
  t.assignments = { cto: { id: "t59-2", role: "cto", step: "plan", kind: "review" } };
  const r = engine.submit(t, "cto", { assignmentId: "t59-2", verdict: "approved", summary: "ok", models: [DEEP] });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.plan.status, "blocked");
  assert.match(r.effects.find((e) => e.event === "blocked").reason, /controllo non indipendente/);
});

test("persistenza: snapshot e marker sopravvivono al salvataggio e rilettura del task", () => {
  const t = fixture();
  engine.applyModelTask(t, { roles: ["reviewer", "qa", "security"], model: KIMI, by: "coordinatore" });
  const back = JSON.parse(JSON.stringify(t));
  assert.equal(back.models.agents.reviewer, KIMI);
  assert.equal(back.models.agents.qa, KIMI);
  assert.equal(back.models.agents.security, KIMI);
  assert.equal(back.models.agents.backend, DEEP);
  assert.deepEqual(Object.keys(back.pendingModels).sort(), ["qa", "reviewer", "security"]);
  assert.equal(back.pendingModels.reviewer.step, "backend");
  assert.equal(back.pendingModels.qa.step, "qa");
  assert.equal(engine.modelTaskReport(back, { managers: MANAGERS }).independent, true);
  assert.equal(engine.retry(back).ok, true);
});

// --- Failover di un task in corso: il modello congelato cade (credito, limiti, errori del fornitore) ---
const NEMO = "group:nvidia/nemotron-3.5-super-vl:free";
const failFixture = () => {
  const t = engine.createTask(loadPlaybook("feature"), { id: "t82", title: "x", description: "y", worktree: "/w", port: 3100 }).task;
  t.assignments = {};
  t.models = { agents: { cto: KIMI, reviewer: NEMO, qa: NEMO, security: NEMO, backend: DEEP, frontend: DEEP }, advisor: null, manager: KIMI, levels: { manager: KIMI, workers: [NEMO, DEEP], advisor: KIMI } };
  for (const id of Object.keys(t.steps)) { t.steps[id].status = "pending"; t.steps[id].authorModels = []; t.steps[id].advisorModels = []; }
  t.steps.plan.status = "done"; t.steps.plan.authorModels = [DEEP];
  t.steps.backend.status = "reviewing"; t.steps.backend.authorModels = [DEEP];
  t.steps.frontend.status = "done"; t.steps.frontend.authorModels = [DEEP];
  return t;
};

test("failover: il modello caduto passa a un candidato valido, solo nello snapshot del task, con riavvio", () => {
  const t = failFixture();
  // Un gratuito e chi ha lavorato nei passi controllati non possono sostituire un controllore.
  const r = engine.failoverTask(t, NEMO, [FREE, DEEP, MUSE, ALTRO]);
  assert.equal(r.ok, true);
  assert.equal(r.model, MUSE);
  assert.deepEqual(r.roles.sort(), ["qa", "reviewer", "security"]);
  for (const role of ["reviewer", "qa", "security"]) assert.equal(t.models.agents[role], MUSE);
  assert.equal(t.models.agents.backend, DEEP, "gli altri ruoli non si toccano");
  assert.ok(t.pendingModels.qa && t.pendingModels.reviewer, "marker di riavvio");
  assert.deepEqual(engine.snapshotRuleErrors(t), [], "controllo incrociato intatto");
});

test("failover: senza sostituto indipendente il task prosegue in modalità solo, con un modello solo", () => {
  const t = failFixture();
  const r = engine.failoverTask(t, NEMO, [FREE, DEEP]);
  assert.equal(r.ok, true);
  assert.equal(r.degraded, true);
  assert.equal(t.models.mode, "solo");
  assert.equal(engine.snapshotRuleErrors(t).length, 0);
  assert.ok(r.roles.every((role) => t.pendingModels || t.models.agents[role]));
});

test("failover: se non c'è nessun modello a pagamento diverso da quello caduto, resta un errore e lo snapshot è intatto", () => {
  const t = failFixture();
  const before = JSON.stringify(t.models);
  const r = engine.failoverTask(t, NEMO, [FREE]);
  assert.equal(r.ok, false);
  assert.match(r.error, /nessun sostituto valido/);
  assert.equal(JSON.stringify(t.models), before);
  assert.equal(t.pendingModels, undefined);
});

test("failover: un modello che nessun ruolo usa, o un task fermo, non cambia niente", () => {
  const t = failFixture();
  assert.equal(engine.failoverTask(t, MUSE, [ALTRO]).ok, false);
  t.status = "done";
  assert.equal(engine.failoverTask(t, NEMO, [ALTRO]).ok, false);
});

test("failover: l'advisor caduto si sostituisce senza toccare gli agenti", () => {
  const t = failFixture();
  t.models.advisor = NEMO;
  t.models.agents = { ...t.models.agents, reviewer: MUSE, qa: MUSE, security: MUSE };
  const r = engine.failoverTask(t, NEMO, [ALTRO]);
  assert.equal(r.ok, true);
  assert.equal(t.models.advisor, ALTRO);
});

// Cicli che non finivano mai (t90): ripresa con fase, giri non azzerati, capo che decide, consegne totali, controlli a delta.
import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";
import { loadPlaybook } from "../src/config.mjs";
import { planProofs, approveProofs } from "./fixtures/proofs.mjs";

const make = () => engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", port: 3110 }).task;
const send = (t, role, verdict, extra = {}) => {
  const a = t.assignments[role];
  const models = [a?.kind === "review" || a?.kind === "gate" ? "controllore" : "autore"];
  const plan = a?.kind === "work" && t.playbook.steps.find((s) => s.id === "plan" && s.id === a.step) ? { paths: ["src/", "test/"], tests: planProofs(t, extra.skip) } : {};
  const r = engine.submit(t, role, { assignmentId: a?.id, verdict, summary: "s", models, ...plan, ...extra });
  assert.ok(r.ok, r.error);
  if (a?.kind === "work" && t.steps[a.step].status === "waiting_proof") approveProofs(engine, t, extra.skip);
  if (a?.kind === "review" && verdict === "approved" && a.step === "plan") engine.admit(t);
  return r;
};
const toBuild = () => { const t = make(); send(t, "backend", "done"); send(t, "cto", "approved"); return t; };

test("review fermata e ripresa: riparte la review, l'autore non viene riassegnato", () => {
  const t = toBuild();
  send(t, "backend", "done");
  assert.equal(t.assignments.reviewer.kind, "review");
  send(t, "reviewer", "stalled", { summary: "tetto" });
  assert.equal(t.steps.backend.status, "blocked");
  assert.equal(t.steps.backend.blockedPhase, "review");
  assert.ok(engine.retry(t, "ripresa").ok);
  assert.equal(t.assignments.reviewer.kind, "review");
  assert.equal(t.assignments.backend, undefined, "l'autore non rifà il lavoro");
});

test("lavoro fermato e ripreso: torna all'autore", () => {
  const t = toBuild();
  send(t, "backend", "stalled", { summary: "fermo" });
  assert.equal(t.steps.backend.blockedPhase, "work");
  assert.ok(engine.retry(t).ok);
  assert.equal(t.assignments.backend.kind, "work");
});

test("la ripresa automatica non azzera i giri; quella di chi decide sì", () => {
  const t = toBuild();
  send(t, "backend", "done");
  send(t, "reviewer", "changes_requested");
  send(t, "backend", "done");
  send(t, "reviewer", "changes_requested");
  assert.equal(t.steps.backend.round, 2);
  send(t, "backend", "stalled", { summary: "fermo" });
  assert.ok(engine.retry(t, "auto", { auto: true }).ok);
  assert.equal(t.steps.backend.round, 2, "i giri restano");
  send(t, "backend", "stalled", { summary: "fermo" });
  assert.ok(engine.retry(t, "decisione").ok);
  assert.equal(t.steps.backend.round, 0, "chi decide li azzera");
});

test("a giri esauriti decide il capo anche con l'advisor attivo", () => {
  const t = toBuild();
  t.advisor = { model: "forte" };
  for (let i = 0; i < 4; i++) { send(t, "backend", "done"); send(t, "reviewer", "changes_requested"); }
  assert.equal(t.assignments.cto.kind, "escalation");
  assert.match(engine.brief(t, t.assignments.cto), /CHIUDI/);
  assert.match(engine.brief(t, t.assignments.cto), /DIVIDI/);
});

test("decisione CHIUDI: il passo si chiude, i difetti residui diventano lavoro successivo", () => {
  const t = toBuild();
  for (let i = 0; i < 4; i++) { send(t, "backend", "done"); send(t, "reviewer", "changes_requested"); }
  const r = send(t, "cto", "done", { summary: "CHIUDI. Residuo: src/a.mjs:10 validazione debole" });
  assert.equal(t.steps.backend.status, "done");
  assert.equal(t.steps.backend.closedByCto, true);
  assert.equal(t.followups.length, 1);
  assert.ok(r.effects.some((e) => e.type === "notify" && e.event === "followups"));
});

test("decisione DIVIDI: il passo resta fermo con motivo 'split' e l'orchestratore è avvisato", () => {
  const t = toBuild();
  for (let i = 0; i < 4; i++) { send(t, "backend", "done"); send(t, "reviewer", "changes_requested"); }
  const r = send(t, "cto", "done", { summary: "DIVIDI in: a) contratto, b) sandbox" });
  assert.equal(t.steps.backend.status, "blocked");
  assert.equal(t.steps.backend.blockedBy.kind, "split");
  assert.ok(r.effects.some((e) => e.type === "notify" && e.event === "split"));
});

test("decisione PROSEGUI con PROROGA: un solo effetto di proroga con il valore dichiarato", () => {
  const t = toBuild();
  for (let i = 0; i < 4; i++) { send(t, "backend", "done"); send(t, "reviewer", "changes_requested"); }
  const r = send(t, "cto", "done", { summary: "PROSEGUI: un ultimo giro. PROROGA +4M perché manca il test" });
  assert.equal(t.steps.backend.status, "working");
  assert.deepEqual(r.effects.filter((e) => e.type === "extend").map((e) => e.tokens), [4_000_000]);
  assert.equal(engine.parseDecision("   chiudi tutto"), "chiudi");
  assert.equal(engine.parseDecision("boh"), "prosegui");
  assert.equal(engine.extensionOf("proroga +2,5M"), 2_500_000);
});

test("troppe consegne di lavoro sullo stesso passo: niente altri giri, decide il capo", () => {
  const t = toBuild();
  t.steps.backend.deliveries = engine.MAX_DELIVERIES - 1;
  send(t, "backend", "done");
  send(t, "reviewer", "changes_requested");
  assert.equal(t.assignments.cto.kind, "escalation");
  assert.match(t.steps.backend.escalateWhy ?? engine.brief(t, t.assignments.cto), /6 work deliveries on this step/);
});

test("controllo di seguito: il brief ricorda i difetti già segnalati e non chiede di rileggere tutto", () => {
  const t = toBuild();
  send(t, "backend", "done");
  send(t, "reviewer", "changes_requested", { findings: [{ text: "src/x.mjs:5 manca il controllo", blocking: true }] });
  send(t, "backend", "done", { files: ["test/x.test.mjs"] });
  assert.match(engine.brief(t, t.assignments.reviewer), /CONTROLLO DI SEGUITO/);
  assert.match(engine.brief(t, t.assignments.reviewer), /manca il controllo/);
});

test("followups solo nei controlli, e finiscono nel lavoro successivo senza bocciare", () => {
  const t = toBuild();
  const a = t.assignments.backend;
  assert.equal(engine.submit(t, "backend", { assignmentId: a.id, verdict: "done", summary: "s", models: ["autore"], followups: ["x"] }).ok, false);
  send(t, "backend", "done");
  const r = send(t, "reviewer", "approved", { followups: ["src/y.mjs:9 vecchio difetto non toccato dal task"] });
  assert.ok(r.ok);
  assert.equal(t.followups.length, 1);
  assert.equal(t.steps.backend.status, "done");
});

test("un task fermo per sovrapposizione con un passo bloccato si libera quando l'altro finisce", () => {
  const mk = (id, status, extra = {}) => ({ id, root: "/p", status, createdAt: id, paths: ["a.mjs"], steps: { s: { status } }, ...extra });
  const first = mk("t1", "review_pending");
  const second = mk("t2", "running", { steps: { s: { status: "blocked" } }, paused: { by: "t1", paths: ["a.mjs"], reason: "sovrapposizione" } });
  const out = engine.conflicts([first, second]);
  assert.equal(out.t2, null);
});

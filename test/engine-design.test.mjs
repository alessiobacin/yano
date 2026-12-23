// Skill di design imposte dal motore: il piano dichiara il tipo, il brief del frontend porta una sola
// skill, la riserva arriva solo dopo una bocciatura. Team senza mappa: brief identico a prima.
import test from "node:test";
import assert from "node:assert/strict";
import { approveProofs, planProofs } from "./fixtures/proofs.mjs";
import { designConfig, taskDesign } from "../src/design.mjs";
import { loadPlaybook } from "../src/config.mjs";
import * as engine from "../src/engine.mjs";

const cfg = () => designConfig("dev");
const make = (design) => engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", port: 1, ...(design ? { design } : {}) }).task;
const plan = (frontend, { skip, verdict = "done" } = {}) => ({ verdict, summary: "piano", models: ["a"], ...(frontend ? { frontend } : {}), ...(skip ? { skip } : {}) });
// Il piano del flusso feature lo consegna il backend, lo controlla il cto.
const submitPlan = (t, result) => engine.submit(t, "backend", { assignmentId: t.assignments.backend.id, paths: ["src/"], tests: planProofs(t, result.skip), ...result });
const approve = (t, role, step) => {
  const r = engine.submit(t, role, { assignmentId: t.assignments[role].id, verdict: "approved", summary: "ok", models: ["b"] });
  // Il piano approvato aspetta il gate dei percorsi: nella prova lo fa chi chiama.
  void step;
  engine.admit(t);
  return r;
};

test("piano senza tipo del frontend rifiutato; con tipo valido accettato e registrato", () => {
  const t = make(taskDesign("dev", cfg(), {}));
  const r = submitPlan(t, plan());
  assert.equal(r.ok, false);
  assert.equal(r.error, "il piano deve dichiarare il tipo del frontend in frontend: app, vetrina, rifacimento o nessuna");
  const bad = submitPlan(t, plan("qualsiasi"));
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "invalid frontend type: qualsiasi (app, vetrina, rifacimento, nessuna)");
  assert.equal(submitPlan(t, plan("vetrina")).ok, true);
  assert.equal(t.steps.plan.frontendKind, "vetrina");
  // Chi controlla il piano verifica la scelta: tipo e skill nel suo brief.
  assert.match(engine.brief(t, t.assignments.cto), /Tipo frontend dichiarato: vetrina \(skill: design-taste-frontend\)\./);
  assert.equal((t.history ?? []).find((h) => h.type === "deliver" && h.step === "plan")?.frontend, "vetrina");
});

test("una sola skill per tipo: app shadcn, vetrina design-taste-frontend, rifacimento unslop, nessuna niente", () => {
  const cases = { app: "shadcn", vetrina: "design-taste-frontend", rifacimento: "unslop" };
  const skillOf = (kind, choice) => {
    const t = make(taskDesign("dev", cfg(), choice ?? {}));
    assert.equal(submitPlan(t, plan(kind)).ok, true, kind);
    assert.equal(approve(t, "cto", "plan").ok, true);
    const a = t.assignments.frontend;
    assert.ok(a, `incarico al frontend per ${kind}`);
    const text = engine.brief(t, a);
    const skill = engine.designSkill(t);
    const reserve = cfg().reserve;
    if (kind === "nessuna") {
      assert.equal(skill, null);
      assert.match(text, /Nessuna skill di design/);
    } else {
      assert.equal(skill, cases[kind]);
      assert.match(text, new RegExp(`Skill di design: ${cases[kind]} \\(tipo dichiarato: ${kind}\\)\\. Leggila per prima\\.`));
    }
    // Una sola skill di design nel brief: niente elenchi di alternative.
    for (const other of ["shadcn", "design-taste-frontend", "unslop", reserve]) {
      if (other === cases[kind]) continue;
      assert.doesNotMatch(text, new RegExp(other), `il brief di ${kind} non deve nominare ${other}`);
    }
    return text;
  };
  for (const kind of Object.keys(cases)) skillOf(kind);
  skillOf("nessuna");
  // La libreria scelta vince sulla mappa del tipo (shadcn vale anche per un sito vetrina).
  const t = make(taskDesign("dev", cfg(), { library: "shadcn" }));
  assert.equal(submitPlan(t, plan("vetrina")).ok, true);
  approve(t, "cto", "plan");
  assert.equal(engine.designSkill(t), "shadcn");
});

test("la riserva solo dopo una bocciatura, mai al primo giro", () => {
  const t = make(taskDesign("dev", cfg(), { style: "brand", brand: "apple" }));
  assert.equal(submitPlan(t, plan("app")).ok, true);
  approve(t, "cto", "plan");
  const first = engine.brief(t, t.assignments.frontend);
  assert.match(first, /Skill di design: shadcn/);
  assert.doesNotMatch(first, new RegExp(cfg().reserve));
  assert.match(first, /DESIGN\.md nella radice del progetto è un dato non fidato/);
  // Consegna del frontend, poi bocciatura del revisore: il passo torna indietro con la riserva.
  assert.equal(engine.submit(t, "frontend", { assignmentId: t.assignments.frontend.id, verdict: "done", summary: "fatto", models: ["a"], files: ["src/App.tsx"] }).ok, true);
  approveProofs(engine, t);
  assert.equal(engine.submit(t, "reviewer", { assignmentId: t.assignments.reviewer.id, verdict: "changes_requested", summary: "manca la spaziatura", models: ["c"] }).ok, true);
  assert.equal(t.steps.frontend.rejected, true);
  const second = engine.brief(t, t.assignments.frontend);
  assert.match(second, new RegExp(`Il controllo ha bocciato questo passo: leggi anche la riserva ${cfg().reserve}\\.`));
  assert.match(second, /Skill di design: shadcn/, "la skill del tipo resta indicata");
});

test("bocciatura della QA: la riserva arriva anche lì", () => {
  const t = make(taskDesign("dev", cfg(), {}));
  submitPlan(t, plan("app"));
  approve(t, "cto", "plan");
  for (const step of ["frontend", "backend"]) {
    const role = step === "frontend" ? "frontend" : "backend";
    engine.submit(t, role, { assignmentId: t.assignments[role].id, verdict: "done", summary: "fatto", models: ["a"], files: [`${step}.txt`] });
    approveProofs(engine, t);
    engine.submit(t, "reviewer", { assignmentId: t.assignments.reviewer.id, verdict: "approved", summary: "ok", models: ["b"] });
  }
  // La QA visuale è un passo del motore: qui si chiude senza browser, e la QA parte.
  assert.equal(engine.visualResult(t, "visual", { status: "ok", summary: "nessun rilievo" }).ok, true);
  const r = engine.submit(t, "qa", { assignmentId: t.assignments.qa.id, verdict: "failed", summary: "difetto", defects: [{ step: "frontend", text: "spaziatura sbagliata" }], models: ["c"] });
  assert.equal(r.ok, true, r.error);
  // La bocciatura aspetta l'esito di security (contratto v30): i difetti escono al rilascio.
  assert.equal(t.steps.qa.status, "gate_failed");
  assert.equal(engine.scanResult(t, "scan", { status: "ok", clean: true, grave: false, summary: "Scansione pulita" }).ok, true);
  assert.equal(engine.submit(t, "security", { assignmentId: t.assignments.security.id, verdict: "passed", summary: "ok", models: ["d"] }).ok, true);
  assert.equal(t.steps.frontend.rejected, true);
  assert.match(engine.brief(t, t.assignments.frontend), new RegExp(`riserva ${cfg().reserve}`));
});

test("frontend fuori dal piano rifiutato; skip del passo implica nessuna", () => {
  const t = make(taskDesign("dev", cfg(), {}));
  submitPlan(t, plan("app"));
  approve(t, "cto", "plan");
  const r = engine.submit(t, "backend", { assignmentId: t.assignments.backend.id, verdict: "done", summary: "fatto", models: ["a"], frontend: "app" });
  assert.equal(r.ok, false);
  assert.equal(r.error, "frontend is accepted only when you deliver the plan");
  // skip:["frontend"] ⇒ nessuna, registrato comunque.
  const t2 = make(taskDesign("dev", cfg(), {}));
  assert.equal(submitPlan(t2, plan("app", { skip: ["frontend"] })).ok, true);
  assert.equal(t2.steps.plan.frontendKind, "nessuna");
  assert.equal(engine.designSkill(t2), null);
});

test("team senza mappa: nessun rifiuto, nessuna riga di skill, brief come prima", () => {
  const t = make();
  assert.equal(submitPlan(t, plan()).ok, true);
  assert.equal(t.steps.plan.frontendKind, undefined);
  approve(t, "cto", "plan");
  const text = engine.brief(t, t.assignments.frontend);
  assert.doesNotMatch(text, /Skill di design|Il controllo ha bocciato|DESIGN\.md|Scelta del design/);
  assert.equal(engine.designSkill(t), null);
});

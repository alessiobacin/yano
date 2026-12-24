// Contratto v39: la prova dichiarata nel piano e la chiusura vincolata al rapporto del motore.
import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";

const chain = (steps) => engine.createTask({
  name: "t", maxRounds: 2, escalateTo: "cto",
  steps: [
    { id: "plan", role: "backend", allowSkip: true, review: "cto", goal: "p" },
    ...steps,
  ],
}, { id: "t39", title: "x", description: "y", worktree: "/w", port: 3100 }).task;

const staged = (extra = []) => chain([{ id: "backend", role: "backend", needs: ["plan"], review: "reviewer", goal: "b" }, ...extra]);
const proof = (step = "backend", command = "node --test test/a.test.mjs") => ({ step, command, expected: "exit 0: i test passano" });
const send = (t, role, verdict, extra = {}) => {
  const a = t.assignments[role];
  const models = [a?.kind === "review" || a?.kind === "gate" ? "controllore" : "autore"];
  const plan = a?.kind === "work" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip ? { paths: ["src/"] } : {};
  return engine.submit(t, role, { assignmentId: a?.id, verdict, summary: "s", models, ...plan, ...extra });
};

test("piano senza prove: rifiutato", () => {
  const t = staged();
  const r = send(t, "backend", "done");
  assert.equal(r.ok, false);
  assert.match(r.error, /manca la prova per il passo backend del piano/);
  assert.equal(t.steps.plan.status, "working");
  assert.equal(t.steps.plan.tests, undefined);
});

test("prove ordinate e conservate nel piano e nella consegna", () => {
  const t = staged([{ id: "frontend", role: "frontend", needs: ["plan"], review: "reviewer", goal: "f" }]);
  const tests = [proof("frontend", "node --test test/f.test.mjs"), proof("backend")];
  assert.ok(send(t, "backend", "done", { tests }).ok);
  assert.deepEqual(t.steps.plan.tests, [...tests].sort((a, b) => a.step.localeCompare(b.step)));
  assert.equal(t.deliver, undefined, "prima dell'approvazione del piano non c'è consegna");
  assert.ok(send(t, "cto", "approved").ok);
  assert.deepEqual(t.deliver.tests, [...tests].sort((a, b) => a.step.localeCompare(b.step)));
});

test("prove fuori dal piano e voci non valide", () => {
  const t = staged();
  let r = send(t, "backend", "done");
  // Il piano è ancora aperto: una consegna di un altro passo non può portare prove.
  assert.ok(r.ok === false);
  const t2 = staged();
  assert.ok(send(t2, "backend", "done", { tests: [proof()] }).ok);
  const reviewer = t2.assignments.cto;
  r = engine.submit(t2, "cto", { assignmentId: reviewer.id, verdict: "approved", summary: "s", models: ["controllore"], tests: [] });
  assert.equal(r.ok, false);
  assert.match(r.error, /tests is accepted only when you deliver the plan/);
  const cases = [
    [{ step: "backend", command: "node --test a.mjs" }, /step, command and expected are required/],
    [proof("nope"), /unknown step/],
    [proof("plan"), /unknown step/],
    [{ step: "backend", command: "node --test a.mjs && node --test b.mjs", expected: "exit 0: tutto passa" }, /invalid command/],
    [{ step: "backend", command: "npm test", expected: "ok" }, /invalid expected/],
  ];
  for (const [entry, re] of cases) {
    const x = staged();
    const res = send(x, "backend", "done", { tests: [entry] });
    assert.equal(res.ok, false, JSON.stringify(entry));
    assert.match(res.error, re);
    assert.equal(x.steps.plan.status, "working");
  }
  const skip = staged([{ id: "frontend", role: "frontend", needs: ["plan"], review: "reviewer", optional: true, goal: "f" }]);
  const skipped = send(skip, "backend", "done", { skip: ["frontend"], tests: [proof("frontend")] });
  assert.match(skipped.error, /skipped step/);
  const dup = staged();
  const res = send(dup, "backend", "done", { tests: [proof(), proof()] });
  assert.match(res.error, /invalid proof for backend: duplicate/);
  const many = staged();
  const big = send(many, "backend", "done", { tests: Array.from({ length: 21 }, (_, i) => proof(`s${i}`)) });
  assert.match(big.error, /invalid proof: at most 20 entries/);
});

test("gate e passi automatici non chiedono prove", () => {
  const t = staged([{ id: "qa", kind: "gate", role: "qa", needs: ["backend"], goal: "q" }]);
  assert.match(send(t, "backend", "done", { tests: [proof(), proof("qa")] }).error, /invalid proof for[\s\S]*: unknown step|unknown step:/);
  assert.ok(send(t, "backend", "done", { tests: [proof()] }).ok);
  assert.ok(send(t, "cto", "approved").ok);
});

test("comandi ammessi: node, npm, curl senza concatenazione", () => {
  for (const command of ["node --test test/a.test.mjs", "npm test --silent", "curl -sf http://127.0.0.1:3100/health"]) {
    const t = staged();
    assert.ok(send(t, "backend", "done", { tests: [{ ...proof(), command }] }).ok, command);
  }
  const t = staged();
  const r = send(t, "backend", "done", { tests: [{ ...proof(), command: "sh -c 'node --test a.mjs'" }] });
  assert.match(r.error, /invalid proof for backend: invalid command/);
});

test("yano_submit da solo lascia il passo in waiting_proof: serve il rapporto del motore", () => {
  const t = staged();
  assert.ok(send(t, "backend", "done", { tests: [proof()] }).ok);
  assert.ok(send(t, "cto", "approved").ok);
  engine.admit(t);
  assert.equal(t.steps.backend.status, "working");
  const r = send(t, "backend", "done", { files: ["src/a.mjs"] });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.backend.status, "waiting_proof");
  assert.equal(r.effects.some((e) => e.type === "prove"), true);
  assert.equal(r.effects.some((e) => e.type === "commit"), false);
});

const report = (t, entry, { status = "passed", exitCode = 0, command, expected } = {}) => ({
  step: entry.step, command: command ?? entry.command, expected: expected ?? entry.expected,
  status, exitCode, durationMs: 12, output: "ok 1 - test\n",
});

test("rapporto valido chiude il passo; rapporto dell'agente o difforme non chiude", () => {
  const t = staged();
  assert.ok(send(t, "backend", "done", { tests: [proof()] }).ok);
  assert.ok(send(t, "cto", "approved").ok);
  engine.admit(t);
  send(t, "backend", "done");
  const entry = t.steps.plan.tests[0];
  assert.ok(!engine.proofResult(t, "backend", { report: report(t, entry), by: "agent" }).ok);
  assert.equal(t.steps.backend.status, "waiting_proof");
  t.playbook.maxRounds = 10;
  const bad = [
    report(t, entry, { exitCode: 1, status: "failed" }),
    report(t, entry, { command: "node --test altro.mjs" }),
    report(t, entry, { expected: "exit 0: altro" }),
    { ...report(t, entry), output: ["sk-finta-vale"] },
    { step: entry.step, command: entry.command },
  ];
  for (const r of bad) {
    const res = engine.proofResult(t, "backend", { report: r });
    assert.equal(res.ok, false, JSON.stringify(r));
    assert.equal(t.steps.backend.status, "working", "un rapporto non valido rimanda all'agente");
    assert.equal(send(t, "backend", "done").effects.some((e) => e.type === "prove"), true);
  }
  const ok = engine.proofResult(t, "backend", { report: report(t, entry) });
  assert.ok(ok.ok, ok.error);
  assert.equal(t.steps.backend.status, "reviewing");
  assert.equal(ok.effects.some((e) => e.type === "commit"), false, "yano committa all'approvazione, non alla prova");
  assert.equal(engine.proofResult(t, "backend", { report: report(t, entry) }).ok, false, "una sola chiusura");
});

test("prova conforme su un passo perBlock senza review avanza il blocco senza assegnare un ruolo undefined", () => {
  const t = engine.createTask({
    ...chain([]).playbook,
    blocks: ["backend"],
    steps: [
      chain([]).playbook.steps[0],
      { id: "backend", role: "backend", needs: ["plan"], perBlock: true, goal: "b" },
    ],
  }, { id: "tpb", title: "x", description: "y", worktree: "/w", port: 3100 }).task;
  t.blocks = { at: new Date().toISOString(), list: [{ id: "b1" }] };
  t.cursor = { block: 0, step: 0 };
  assert.ok(send(t, "backend", "done", { tests: [proof()] }).ok);
  assert.ok(send(t, "cto", "approved").ok);
  engine.admit(t);
  send(t, "backend", "done");
  assert.equal(t.steps.backend.status, "waiting_proof");
  const entry = t.steps.plan.tests[0];
  const r = engine.proofResult(t, "backend", { report: report(t, entry) });
  assert.ok(r.ok, r.error);
  assert.notEqual(t.steps.backend.status, "review_queued", "nessuna review: il passo non va in review");
  assert.equal(t.assignments.undefined, undefined, "nessuna assegnazione a ruolo undefined");
  assert.equal(r.effects.some((e) => e.type === "commit"), true);
  assert.equal(t.steps.backend.blocks?.[0]?.status, "done");
});

test("la prova non conforme consuma un giro e rispetta il tetto", () => {
  const t = staged();
  assert.ok(send(t, "backend", "done", { tests: [proof()] }).ok);
  assert.ok(send(t, "cto", "approved").ok);
  engine.admit(t);
  const entry = t.steps.plan.tests[0];
  for (let i = 0; i < 3; i++) {
    send(t, "backend", "done");
    const r = engine.proofResult(t, "backend", { report: { ...report(t, entry), exitCode: 1 } });
    assert.equal(r.ok, false);
    assert.equal(t.steps.backend.round, i + 1, "ogni prova fallita è un giro");
    if (i === 0) {
      assert.equal(r.effects.some((e) => e.type === "dispatch"), true, "il passo torna all'agente");
      assert.match(t.steps.backend.feedback.at(-1) ?? "", /^proof not compliant/, "feedback EN coerente con log/error");
      assert.equal((t.steps.backend.feedback.at(-1) ?? "").includes("Prova non conforme"), false, "nessuna stringa IT residua nel feedback");
    }
  }
  assert.match(t.steps.backend.status, /escalat|blocked/, "al tetto il passo non riparte");
});

test("waiting_proof riparte dopo un riavvio", () => {
  const t = staged();
  assert.ok(send(t, "backend", "done", { tests: [proof()] }).ok);
  assert.ok(send(t, "cto", "approved").ok);
  engine.admit(t);
  send(t, "backend", "done");
  assert.equal(t.steps.backend.status, "waiting_proof");
  const effects = engine.recoverProofWaits(t);
  assert.notEqual(t.steps.backend.status, "waiting_proof");
  assert.ok(effects.some((e) => e.type === "dispatch"), "il passo torna all'agente con un incarico");
});

test("al tetto dei giri la prova fallita dispatcha l'escalation", () => {
  const t = staged();
  const old = engine.proofResult;
  assert.ok(send(t, "backend", "done", { tests: [proof()] }).ok);
  assert.ok(send(t, "cto", "approved").ok);
  engine.admit(t);
  const entry = t.steps.plan.tests[0];
  let effects = [];
  for (let i = 0; i < 4; i++) {
    send(t, "backend", "done");
    const r = old(t, "backend", { report: { ...report(t, entry), exitCode: 1 } });
    if (r.effects.length) effects = r.effects;
  }
  assert.ok(effects.some((e) => e.type === "dispatch" && e.role === "cto"), JSON.stringify(effects));
});

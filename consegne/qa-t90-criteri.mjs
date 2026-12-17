// QA t90 — criteri §E del contratto v39, provati in modo indipendente dai test dell'autore.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as engine from "/work/tasks/t90/src/engine.mjs";
import { runDeclared, declaredReportPath, validProof } from "/work/tasks/t90/src/tests.mjs";

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(["PASS", name]); }
  catch (e) { results.push(["FAIL", name, e.message]); }
};
const checkAsync = async (name, fn) => {
  try { await fn(); results.push(["PASS", name]); }
  catch (e) { results.push(["FAIL", name, e.message]); }
};

// --- helper: catena plan(backend) -> backend(review) ---
const mk = (extra = [], playbookExtra = {}) => engine.createTask({
  name: "t", maxRounds: 2, escalateTo: "cto",
  steps: [
    { id: "plan", role: "backend", allowSkip: true, review: "cto", goal: "p" },
    { id: "backend", role: "backend", needs: ["plan"], review: "reviewer", goal: "b" },
    ...extra,
  ],
  ...playbookExtra,
}, { id: "qa-t39", title: "x", description: "y", worktree: "/w", port: 3100 }).task;

const proof = (step = "backend", command = "node --test test/a.test.mjs") => ({ step, command, expected: "exit 0: i test passano" });
const send = (t, role, verdict, extra = {}) => {
  const a = t.assignments[role];
  const isCtl = a?.kind === "review" || a?.kind === "gate";
  const plan = a?.kind === "work" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip ? { paths: ["src/"] } : {};
  return engine.submit(t, role, { assignmentId: a?.id, verdict, summary: "s", models: [isCtl ? "controllore" : "autore"], ...plan, ...extra });
};

// --- Criterio 1: piano con tests per ogni passo di lavoro -> accettato, ordinato, in deliver ---
check("E1 piano con prove accettato, ordinato, presente in deliver", () => {
  const t = mk([{ id: "frontend", role: "frontend", needs: ["plan"], review: "reviewer", goal: "f" }]);
  const tests = [proof("frontend", "node --test test/f.test.mjs"), proof("backend")];
  const r = send(t, "backend", "done", { tests });
  assert.ok(r.ok, r.error);
  assert.deepEqual(t.steps.plan.tests, [...tests].sort((a, b) => a.step.localeCompare(b.step)), "ordinato per step");
  assert.ok(send(t, "cto", "approved").ok);
  assert.deepEqual(t.deliver.tests, [...tests].sort((a, b) => a.step.localeCompare(b.step)), "presente in deliver");
});

// --- Criterio 2: piano senza tests / tests fuori dal piano -> rifiutato ---
check("E2a piano senza prove rifiutato", () => {
  const t = mk();
  const r = send(t, "backend", "done");
  assert.equal(r.ok, false);
  assert.match(r.error, /manca la prova per il passo backend del piano/);
  assert.equal(t.steps.plan.status, "working");
});
check("E2b tests fuori dal piano (gate) rifiutato", () => {
  const t = mk();
  assert.ok(send(t, "backend", "done", { tests: [proof()] }).ok);
  const r = engine.submit(t, "cto", { assignmentId: t.assignments.cto.id, verdict: "approved", summary: "s", models: ["controllore"], tests: [] });
  assert.equal(r.ok, false);
  assert.match(r.error, /tests vale solo quando consegni il piano/);
});

// --- Criterio 3: step sconosciuto/duplicato/saltato, comando concatenato, expected corto ---
check("E3 voci non valide rifiutate", () => {
  const cases = [
    [proof("nope"), /passo sconosciuto/],
    [proof("plan"), /passo sconosciuto/],
    [{ step: "backend", command: "node --test a.mjs && node --test b.mjs", expected: "exit 0: tutto passa" }, /comando non valido/],
    [{ step: "backend", command: "node --test a.mjs", expected: "ok" }, /expected non valido/],
    [{ step: "backend", command: "node --test a.mjs" }, /servono step, command e expected/],
  ];
  for (const [entry, re] of cases) {
    const t = mk();
    const r = send(t, "backend", "done", { tests: [entry] });
    assert.equal(r.ok, false, JSON.stringify(entry));
    assert.match(r.error, re, JSON.stringify(entry));
  }
  const dup = mk();
  assert.match(send(dup, "backend", "done", { tests: [proof(), proof()] }).error, /duplicato/);
  const skip = mk([{ id: "frontend", role: "frontend", needs: ["plan"], review: "reviewer", optional: true, goal: "f" }]);
  assert.match(send(skip, "backend", "done", { skip: ["frontend"], tests: [proof("frontend")] }).error, /passo saltato/);
  const many = mk();
  assert.match(send(many, "backend", "done", { tests: Array.from({ length: 21 }, (_, i) => proof(`s${i}`)) }).error, /massimo 20 voci/);
});

// --- Criterio 4: runDeclared con run finto -> declared.json corretto, redatto, identico ---
await checkAsync("E4 runDeclared: rapporto su disco, comandi identici, output redatto", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-qa-declared-"));
  const secret = ["sk", "finta", "qa"].join("-");
  const seen = [];
  const run = async ({ command, cwd, env }) => { seen.push({ command, cwd, env }); return { status: 0, stdout: `ok ${secret}\n`, stderr: "" }; };
  const tests = [proof("backend"), proof("frontend", "npm test --silent")];
  const r = await runDeclared(dir, tests, { env: { YANO_TESTS_KEY: secret }, run, sandbox: false });
  assert.equal(r.ok, true);
  assert.deepEqual(r.reports.map((x) => x.command), tests.map((t) => t.command), "comandi identici");
  assert.deepEqual(r.reports.map((x) => x.expected), tests.map((t) => t.expected));
  assert.ok(r.reports.every((x) => x.exitCode === 0 && x.status === "passed"));
  assert.ok(r.reports.every((x) => !x.output.includes(secret)), "nessun segreto nell'output");
  const saved = JSON.parse(fs.readFileSync(declaredReportPath(dir), "utf8"));
  assert.deepEqual(saved, { version: 1, reports: r.reports });
  fs.rmSync(dir, { recursive: true, force: true });
});
await checkAsync("E4b runDeclared rifiuta prove non valide", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-qa-declared2-"));
  const r = await runDeclared(dir, [proof("backend", "node a.mjs; node b.mjs")], { run: async () => ({ status: 0, stdout: "", stderr: "" }), sandbox: false });
  assert.equal(r.ok, false);
  assert.equal(r.error, "prova non valida");
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- Criterio 5: yano_submit da solo -> waiting_proof; solo rapporto del motore chiude ---
check("E5 yano_submit lascia waiting_proof; rapporto dell'agente non conta", () => {
  const t = mk();
  assert.ok(send(t, "backend", "done", { tests: [proof()] }).ok);
  assert.ok(send(t, "cto", "approved").ok);
  engine.admit(t);
  assert.equal(t.steps.backend.status, "working");
  const r = send(t, "backend", "done", { files: ["src/a.mjs"] });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.backend.status, "waiting_proof");
  assert.equal(r.effects.some((e) => e.type === "prove"), true);
  assert.equal(r.effects.some((e) => e.type === "commit"), false, "submit da solo non committa");
  const entry = t.steps.plan.tests[0];
  const rep = { step: entry.step, command: entry.command, expected: entry.expected, status: "passed", exitCode: 0, durationMs: 5, output: "ok\n" };
  const byAgent = engine.proofResult(t, "backend", { report: rep, by: "agent" });
  assert.equal(byAgent.ok, false, "un rapporto scritto dall'agente non conta");
  assert.equal(t.steps.backend.status, "waiting_proof");
  const ok = engine.proofResult(t, "backend", { report: rep });
  assert.ok(ok.ok, ok.error);
  assert.notEqual(t.steps.backend.status, "waiting_proof", "chiuso dal rapporto del motore");
});

// --- Criterio 6: prova fallita/rapporto non valido -> non done, non blocked, torna all'agente ---
check("E6 rapporto non valido non chiude il passo e torna all'agente", () => {
  const t = mk();
  assert.ok(send(t, "backend", "done", { tests: [proof()] }).ok);
  assert.ok(send(t, "cto", "approved").ok);
  engine.admit(t);
  send(t, "backend", "done");
  assert.equal(t.steps.backend.status, "waiting_proof");
  const entry = t.steps.plan.tests[0];
  const base = { step: entry.step, command: entry.command, expected: entry.expected, status: "passed", exitCode: 0, durationMs: 5, output: "ok\n" };
  const bad = [
    { ...base, exitCode: 1, status: "failed" },
    { ...base, command: "node --test altro.mjs" },
    { ...base, expected: "exit 0: altro" },
    { ...base, output: ["sk-finta-vale"] },
    { step: entry.step, command: entry.command },
  ];
  for (const rep of bad) {
    const res = engine.proofResult(t, "backend", { report: rep });
    assert.equal(res.ok, false, JSON.stringify(rep));
    assert.notEqual(t.steps.backend.status, "done", "nessuna scrittura done");
    assert.notEqual(t.steps.backend.status, "blocked", "non bloccato");
    assert.equal(t.steps.backend.status, "working", "rimesso all'agente (schedule promuove subito queued->working)");
    // e torna in attesa della prova con un nuovo submit
    send(t, "backend", "done");
    assert.equal(t.steps.backend.status, "waiting_proof");
  }
});

// --- extra: validProof confini ---
check("E3b validProof confini (node -e, curl file:, npm exec, ..)", () => {
  for (const c of ["curl file:///etc/hostname", "npm exec --yes evil", "node -e x", "node ../a.mjs"]) {
    assert.equal(validProof(proof("backend", c)), false, c);
  }
  for (const c of ["node --test test/a.test.mjs", "npm test --silent", "curl -sf http://127.0.0.1:3100/health"]) {
    assert.equal(validProof(proof("backend", c)), true, c);
  }
});

let fail = 0;
for (const [s, name, msg] of results) {
  if (s === "FAIL") fail++;
  console.log(`${s === "PASS" ? "✔" : "✘"} ${name}${msg ? " — " + msg : ""}`);
}
console.log(`\n${results.length - fail}/${results.length} criteri superati`);
process.exit(fail ? 1 : 0);

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Isolamento dall'ambiente agente: YANO_TEAM/token/topics reali farebbero rifiutare le op.
for (const k of ["YANO_TEAM", "YANO_TEAM_TOKEN", "YANO_TOPICS", "YANO_MQTT_USER", "YANO_MQTT_PASSWORD"]) delete process.env[k];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-pyramid-daemon-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_TESTS_CMD = "node -e 0";
const fixtures = path.join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "scan");
process.env.YANO_SCAN_TOOLS = path.join(fixtures, "tools.json");
process.env.YANO_SCAN_FAKE = path.join(fixtures, "cases", "clean");

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { connect: busConnect, request: busRequest, T: busT } = await import("../src/bus.mjs");
const bus = busConnect();
await new Promise((r) => bus.once("connect", r));
const { startDaemon } = await import("../src/daemon.mjs");
const { reportPath, writeReport } = await import("../src/tests.mjs");
const real = await import("../src/herdr.mjs");
const herdr = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: () => ({ tab: "w:1" }), closeTab: () => {} };
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "" };
const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr, health, log: () => {}, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
// Tetti larghi per la fixture: molti task vivi tra i casi, i default fermerebbero il merge.
const { setParallelLimit } = await import("../src/limits.mjs");
setParallelLimit("maxParallelGlobal", 32);
setParallelLimit("maxParallelSameProject", 32);

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const writeStatus = (task, status) => {
  const commit = git(task.worktree, "rev-parse", "HEAD");
  writeReport(task.root, { commit, status, errors: status === "timeout" ? "ETIMEDOUT" : "suite non eseguita", counts: { pass: 0, fail: 0 }, durationMs: 1, command: "node -e 0" });
  return commit;
};
const project = () => {
  const dir = fs.mkdtempSync(path.join(tmp, "app-"));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", version: "0.0.0", scripts: { dev: "node -e 0" } }));
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "init");
  return dir;
};
const work = (task) => Object.values(task.assignments).find((a) => a.kind === "work")?.step ?? Object.keys(task.steps)[0];
const deps = () => {
  const calls = [];
  return {
    calls,
    staticCheck: async () => { calls.push("static"); return { ok: true, detail: "lint ok" }; },
    unitCheck: async () => { calls.push("unit"); return { ok: true, detail: "unit ok" }; },
    suiteCheck: async () => { calls.push("suite"); return { ok: true, detail: "suite ok" }; },
    visualCheck: async () => { calls.push("visual"); return { ok: true, detail: "visual ok" }; },
    reviewCheck: async () => { calls.push("review"); return { ok: true, detail: "review ok" }; },
  };
};

after(async () => {
  bus.end(true);
  await daemon.stop();
  await new Promise((r) => aedes.close(r));
  await new Promise((r) => server.close(r));
});

test("creazione: preflight prima degli agenti, con quattro sonde e zero LLM", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "piramide", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  assert.ok(task.preflight);
  assert.deepEqual(task.preflight.checks.map((c) => c.id), ["dev-start", "port", "env", "baseline"]);
  assert.equal(task.preflight.baseline.status, "passed");
  assert.equal(fs.existsSync(reportPath(task.root, task.preflight.baseline.commit)), true);
  assert.equal(task.log.filter((l) => /preflight/.test(l.text)).length, 4);
  assert.equal(Object.values(task.assignments).every((a) => !["review", "gate"].includes(a.kind)), true);
});

test("primo rosso (lint) ferma unit, suite, visual e revisore", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "stop lint", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  const d = deps();
  d.staticCheck = async () => { d.calls.push("static"); return { ok: false, detail: "lint rosso" }; };
  const result = await daemon.pyramid(task, "static", d);
  assert.equal(result.ok, false);
  assert.deepEqual(d.calls, ["static"]);
  assert.equal(task.pyramid.stoppedAt, "static");
  assert.equal(task.steps[work(task)].needsCheck, true);
  assert.equal(task.history.some((h) => h.type === "pyramid" && h.stage === "static" && /lint rosso/.test(h.text ?? "")), true);
});

test("ramo vero della suite: attende testsStep, nessun feedback vuoto", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "suite vera", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  const assignment = Object.values(task.assignments).find((a) => a.kind === "work");
  const result = await daemon.pyramid(task, "suite", {}, assignment);
  assert.equal(result.ok, true, JSON.stringify(task.pyramid.checks));
  assert.equal(task.tests?.status, "passed");
  assert.equal(task.pyramid.checks[0].detail, "suite: passed");
  assert.notEqual(task.steps[work(task)].needsCheck, true);
});

test("ramo vero della visuale attende il risultato anche quando non è applicabile", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "visuale vera", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  const assignment = Object.values(task.assignments).find((a) => a.kind === "work");
  const senzaVisuale = { ...task, playbook: { ...task.playbook, steps: task.playbook.steps.filter((s) => s.id !== "visual") } };
  const result = await daemon.pyramid(senzaVisuale, "visual", {}, assignment);
  assert.equal(result.ok, true, JSON.stringify(senzaVisuale.pyramid.checks));
  assert.equal(senzaVisuale.pyramid.checks[0].detail, "visual QA not applicable");
});

test("visuale ancora pending non blocca la consegna del lavoro", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "visuale pending", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  const assignment = Object.values(task.assignments).find((a) => a.kind === "work");
  const conFrontend = {
    ...task,
    development: { ...(task.development ?? {}), backendOnly: false },
    playbook: { ...task.playbook, steps: [...(task.playbook.steps ?? []).filter((s) => s.id !== "visual"), { id: "visual" }] },
    steps: { ...task.steps, frontend: { ...(task.steps.frontend ?? {}), skipped: false }, visual: { ...(task.steps.visual ?? {}), status: "pending" } },
  };
  const result = await daemon.pyramid(conFrontend, "visual", {}, assignment);
  assert.equal(result.ok, true, JSON.stringify(conFrontend.pyramid.checks));
  assert.match(conFrontend.pyramid.checks[0].detail, /visual QA waiting for its own step \(/);
});

test("tappa statica usa lo stage di yano-checks.json, non tutti i controlli", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "statico vero", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  const assignment = Object.values(task.assignments).find((a) => a.kind === "work");
  const checksFile = path.join(task.worktree, "yano-checks.json");
  const commands = { fail: ["node", "-e", "process.exit(1)"], pass: ["node", "-e", "process.exit(0)"] };
  fs.writeFileSync(checksFile, JSON.stringify({ checks: [{ id: "lint-verde", command: commands.pass, stage: "static" }, { id: "suite-rossa", command: commands.fail, stage: "suite" }] }));
  const green = await daemon.pyramid(task, "static", {}, assignment);
  assert.equal(green.ok, true, JSON.stringify(task.pyramid.checks));
  assert.match(task.pyramid.checks[0].detail, /1 controlli statici verdi/);

  fs.writeFileSync(checksFile, JSON.stringify({ checks: [{ id: "lint-rosso", command: commands.fail, stage: "static" }] }));
  const red = await daemon.pyramid(task, "static", {}, assignment);
  assert.equal(red.ok, false);
  assert.match(red.detail, /lint-rosso/);
});

test("dopo la consegna il gate rimanda al passo passato esplicitamente", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "step esplicito", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  const assignment = Object.values(task.assignments).find((a) => a.kind === "work");
  const step = assignment.step;
  task.assignments = {}; // engine.submit l'ha appena cancellato
  const d = deps();
  d.staticCheck = async () => { d.calls.push("static"); return { ok: false, detail: "lint rosso" }; };
  const result = await daemon.pyramid(task, "static", d, assignment);
  assert.equal(result.ok, false);
  assert.equal(task.steps[step].needsCheck, true);
  assert.deepEqual(d.calls, ["static"]);
});

test("la consegna del piano non avvia la piramide", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "solo piano", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  const [role] = Object.entries(task.assignments).find(([, a]) => a.step === "plan");
  const answer = await busRequest(bus, { op: "submit", taskId: created.id, role, result: { assignmentId: task.assignments[role].id, verdict: "done", summary: "ok plan", files: ["src/plan.txt"], frontend: "app", paths: ["src/"], tests: playbookProofs(daemon.tasks.get(created.id).playbook) } }, 5000);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(task.pyramid, undefined);
  assert.notEqual(task.steps.plan.needsCheck, true);
  assert.deepEqual(task.steps.plan.feedback, []);
});

test("suite in timeout ferma la piramide prima di visual e revisore", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "suite timeout", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  task.tests = { commit: writeStatus(task, "timeout"), status: "timeout" };
  const d = deps();
  d.suiteCheck = async () => { d.calls.push("suite"); return { ok: false, detail: "suite: timeout" }; };
  const result = await daemon.pyramid(task, "static", d);
  assert.equal(result.ok, false, JSON.stringify(task.pyramid.checks));
  assert.deepEqual(d.calls, ["static", "unit", "suite"]);
  assert.equal(task.pyramid.stoppedAt, "suite");
  assert.equal(task.steps[work(task)].needsCheck, true);
  assert.equal(task.history.some((h) => h.type === "pyramid" && h.stage === "suite" && /timeout/.test(h.text ?? "")), true);
});

test("suite non configurata non blocca la piramide", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "suite assente", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  fs.rmSync(reportPath(task.root, task.preflight.baseline.commit));
  const saved = process.env.YANO_TESTS_CMD;
  delete process.env.YANO_TESTS_CMD;
  try {
    const d = deps();
    delete d.suiteCheck;
    const result = await daemon.pyramid(task, "static", d);
    assert.equal(result.ok, true, JSON.stringify(task.pyramid.checks));
    assert.equal(task.tests?.status, "not_run");
    assert.equal(task.tests?.command, null);
    assert.deepEqual(d.calls, ["static", "unit", "visual", "review"]);
    assert.notEqual(task.steps[work(task)].needsCheck, true);
  } finally {
    process.env.YANO_TESTS_CMD = saved;
  }
});

test("merge fermo se la suite è in timeout", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "merge timeout", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  for (const s of task.playbook.steps) if (s.id !== "merge") task.steps[s.id].status = "done";
  task.steps.merge.status = "pending";
  task.steps.merge.authorModels = ["a"];
  task.steps.merge.fix = { kind: "clean" };
  const [role, assignment] = Object.entries(task.assignments).find(([, a]) => a.kind === "work");
  assignment.kind = "review";
  assignment.step = "merge";
  writeStatus(task, "timeout");
  const answer = await busRequest(bus, { op: "submit", taskId: created.id, role, result: { assignmentId: assignment.id, verdict: "approved", summary: "ok", files: [], models: ["b"] } }, 5000);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  // Il merge gira come effetto asincrono del submit: attendo che finisca, senza alzare timeout.
  for (let i = 0; i < 400 && task.steps.merge.status === "pending"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(task.steps.merge.status, "blocked");
  assert.equal(task.history.some((h) => /the suite (is )?timed out/.test(h.text ?? "")), true);
});

test("ordine delle tappe e baseline rossa preesistente non bloccante", { timeout: 30_000 }, async () => {
  const dir = project();
  const created = await daemon.external.create({ project: dir, title: "ordine", team: "dev", development: "approfondito" });
  const task = daemon.tasks.get(created.id);
  const d = deps();
  const passed = await daemon.pyramid(task, "static", d);
  assert.equal(passed.ok, true);
  assert.deepEqual(d.calls, ["static", "unit", "suite", "visual", "review"]);

  // Stesso fallimento sulla base e sull'ultimo commit: il merge procede con `preexisting`.
  const sha = git(task.worktree, "rev-parse", "HEAD");
  const errore = "  ✖ caso vecchio (1ms)";
  fs.writeFileSync(reportPath(task.root, task.preflight.baseline.commit), JSON.stringify({ commit: task.preflight.baseline.commit, status: "failed", errors: errore }));
  fs.writeFileSync(reportPath(task.root, sha), JSON.stringify({ commit: sha, status: "failed", errors: errore }));
  const d2 = deps();
  d2.suiteCheck = async () => { d2.calls.push("suite"); return { ok: false, detail: "suite rossa", status: "failed" }; };
  const red = await daemon.pyramid({ ...task, tests: { ...task.tests, commit: sha, status: "failed" } }, "suite", d2);
  assert.equal(red.ok, true);
  assert.equal(task.history.some((h) => h.type === "tests" && h.status === "preexisting"), true);
  assert.equal(d2.calls.includes("review"), true, "la baseline rossa non ferma le tappe dopo");
});

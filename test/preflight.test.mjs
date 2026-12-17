import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const nomeSegreto = ["YANO", "TESTS", "KEY"].join("_");
const segreto = ["valore", "segreto", "di", "prova"].join("-");
process.env[nomeSegreto] = segreto;

const { preflight } = await import("../src/preflight.mjs");

const repo = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yano-preflight-"));
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  return root;
};

test("preflight registra quattro sonde senza LLM e riusa la baseline", async () => {
  const root = repo();
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp);
  const task = { id: "t88", port: 3100, tmp, base: "main", playbook: { steps: [{ id: "visual" }] } };
  const calls = [];
  const ensure = async (opts) => {
    calls.push(opts);
    return { report: { commit: "a".repeat(40), status: "passed" }, file: path.join(root, ".yano", "tests", `${"a".repeat(40)}.json`), cached: true };
  };
  try {
    const one = await preflight({ root, worktree: root, task, base: "a".repeat(40), scripts: { dev: "vite" }, env: { HOME: process.env.HOME, [nomeSegreto]: segreto }, ensure, probePort: async () => false });
    assert.equal(one.checks.length, 4);
    assert.deepEqual(one.checks.map((c) => c.id), ["dev-start", "port", "env", "baseline"]);
    assert.equal(one.ok, true);
    assert.equal(one.baseline.cached, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].env.TMPDIR, tmp);
    assert.equal(JSON.stringify(one).includes(segreto), false);

    // Seconda chiamata: la baseline esiste già, nessuna seconda esecuzione della suite.
    const two = await preflight({ root, worktree: root, task, base: "a".repeat(40), scripts: { dev: "vite" }, ensure, probePort: async () => false });
    assert.equal(two.baseline.cached, true);
    assert.equal(calls.length, 2, "la decisione di riuso spetta a ensureReport, non a preflight");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("senza dev/start l'avviso dice yano app; porta occupata e TMPDIR mancante sono rossi", async () => {
  const root = repo();
  const task = { id: "t88", port: 3100, playbook: { steps: [{ id: "visual" }] } };
  const ensure = async () => ({ report: { commit: "b".repeat(40), status: "passed" }, file: "/tmp/report.json", cached: false });
  const base = "b".repeat(40);
  try {
    const missing = await preflight({ root, worktree: root, task, base, ensure, probePort: async () => false });
    assert.equal(missing.checks[0].ok, false);
    assert.match(missing.checks[0].detail, /yano app t88 -- <comando>/);
    assert.equal(missing.ok, false);

    const declared = await preflight({ root, worktree: root, task: { ...task, appCommand: { argv: ["npm", "run", "serve"] } }, base, ensure, probePort: async () => false });
    assert.equal(declared.checks[0].ok, true);

    const busy = await preflight({ root, worktree: root, task, base, scripts: { start: "node app.mjs" }, ensure, probePort: async () => true });
    assert.equal(busy.checks[1].ok, false);
    assert.match(busy.checks[1].detail, /3100/);

    const free = await preflight({ root, worktree: root, task, base, scripts: { start: "node app.mjs" }, ensure, probePort: async () => false });
    assert.equal(free.checks[1].ok, true);

    const badEnv = await preflight({ root, worktree: root, task: { ...task, tmp: path.join(root, "assente") }, base, scripts: { start: "node app.mjs" }, ensure, probePort: async () => false });
    assert.equal(badEnv.checks[2].ok, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("baseline rossa: newFailures distingue i fallimenti preesistenti", async () => {
  const { newFailures } = await import("../src/tests.mjs");
  const spec = (n) => `  ✖ ${n} (1ms)`;
  const base = { status: "failed", errors: spec("vecchio rotto") };
  const now = { status: "failed", errors: `${spec("vecchio rotto")}\n${spec("nuovo rotto")}` };
  const verdict = newFailures(now, base);
  assert.deepEqual(verdict.preexisting, ["vecchio rotto"]);
  assert.deepEqual(verdict.fresh, ["nuovo rotto"]);
  assert.equal(verdict.blocking, true);
  assert.equal(newFailures(now, { ...now }).blocking, false);
});

test("la baseline passa dal semaforo delle prove pesanti, una sola volta", async () => {
  const root = repo();
  const task = { id: "t90", port: 3101, base: "main", playbook: { steps: [{ id: "visual" }] } };
  const seen = [];
  const ensure = async () => ({ report: { commit: "b".repeat(40), status: "passed" }, file: path.join(root, "r.json"), cached: false });
  const heavy = (info, fn) => {
    seen.push(info);
    return fn();
  };
  const r = await preflight({ root, worktree: root, task, base: "b".repeat(40), scripts: { dev: "vite" }, env: { HOME: process.env.HOME }, ensure, heavy, probePort: async () => false });
  assert.equal(r.baseline.status, "passed");
  assert.deepEqual(seen, [{ taskId: "t90", step: "baseline" }], "baseline dentro il gate, con il task");
});

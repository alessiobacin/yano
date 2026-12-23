// Effetti refactoring del daemon: inventario, approvazioni (decide/unfreeze) con YANO_HOME usa e getta.
// Broker finto su una porta effimera scelta dal sistema. Nessun docker, nessun agente vero.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-daemon-ref-"));
process.env.YANO_HOME = path.join(tmp, "home");
delete process.env.YANO_TESTS_CMD;

// Task già presenti in HOME/tasks, come li troverebbe il motore dopo un riavvio.
const tasksDir = path.join(process.env.YANO_HOME, "tasks");
fs.mkdirSync(tasksDir, { recursive: true });
const base = (id) => ({ id, title: "rifacimento", team: "rifacimento", status: "running", createdAt: new Date().toISOString(), log: [], history: [], assignments: {}, playbook: { name: "refactoring", steps: [], escalateTo: "cto", maxRounds: 3 }, steps: { baseline: { status: "done", round: 0, feedback: [], summary: "", files: [], authorModels: [], advisorModels: [] } } });
const bugTask = { ...base("t70"), pending: { kind: "bugs", bugs: [{ id: "b1", test: "bug-1", observed: "10", expected: "12" }], label: "bug della vecchia app da decidere: b1" } };
const freezeTask = { ...base("t71"), frozen: { at: "x", by: "motore", dir: "d", files: ["e2e/a.spec.js"], repoFiles: [], hash: "h", inventoryHash: "i", blocksHash: "b", tests: ["bug-1"] }, baseline: { at: "x", runs: 2, resultsHash: "r", ok: true, failures: [] } };
for (const t of [bugTask, freezeTask]) fs.writeFileSync(path.join(tasksDir, `${t.id}.json`), JSON.stringify(t));
// Progetto per il gate di parità: radice P (vecchia app) e worktree W (nuova app) distinti.
const rsha = (t) => createHash("sha256").update(t).digest("hex");
const hashDir = (dir) => {
  const list = [];
  const walk = (base, rel = "") => {
    for (const e of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(base, r);
      else list.push([r, rsha(fs.readFileSync(path.join(base, r)))]);
    }
  };
  walk(dir);
  list.sort((a, b) => a[0].localeCompare(b[0]));
  return rsha(JSON.stringify(list));
};
const p72 = path.join(tmp, "p72");
const w72 = path.join(p72, ".yano", "worktrees", "t72");
const snap72 = path.join(p72, ".yano", "refactor", "t72", "suite");
fs.mkdirSync(path.join(snap72, "refactor"), { recursive: true });
fs.mkdirSync(w72, { recursive: true });
const runs72 = path.join(p72, "runs.log");
const dumps72 = path.join(p72, "dumps.log");
fs.writeFileSync(path.join(snap72, "refactor", "suite.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(runs72)}, process.env.APP_ROOT + "\\n");\nconsole.log(JSON.stringify([{test:"a",status:"passed"}]));\n`);
fs.writeFileSync(path.join(snap72, "refactor", "dump.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(dumps72)}, process.env.APP_ROOT + "\\n");\nconsole.log("INSERT INTO orders VALUES (1);");\n`);
fs.writeFileSync(path.join(snap72, "refactor", "parity.config.json"), JSON.stringify({ version: 1, suite: "node refactor/suite.mjs", db: { dump: "node refactor/dump.mjs" }, probes: [{ id: "db:orders", kind: "db", ref: "orders" }] }));
fs.writeFileSync(path.join(snap72, "refactor", "coverage.json"), JSON.stringify({ version: 1, map: {} }));
execFileSync("git", ["init", "-b", "main"], { cwd: p72, stdio: "ignore" });
execFileSync("git", ["config", "user.email", "t@t"], { cwd: p72 });
execFileSync("git", ["config", "user.name", "t"], { cwd: p72 });
fs.writeFileSync(path.join(p72, "a.txt"), "a\n");
execFileSync("git", ["add", "-A"], { cwd: p72 });
execFileSync("git", ["commit", "-m", "init"], { cwd: p72, stdio: "ignore" });
const parityTask = {
  ...base("t72"),
  root: p72, worktree: w72, base: "main",
  frozen: { at: "x", by: "motore", dir: snap72, files: ["refactor/parity.config.json", "refactor/coverage.json", "refactor/suite.mjs", "refactor/dump.mjs"], repoFiles: [], hash: hashDir(snap72), inventoryHash: "i", blocksHash: "b", tests: [] },
  baseline: { at: "x", runs: 2, resultsHash: "r", ok: true, failures: [] },
  playbook: { name: "refactoring", maxRounds: 3, escalateTo: "cto", steps: [{ id: "parity", type: "parity", kind: "gate", needs: [], fixes: [] }] },
  steps: { parity: { status: "blocked", round: 0, feedback: [], summary: "", files: [], authorModels: [], advisorModels: [], blockReason: "attesa" } },
};
fs.writeFileSync(path.join(tasksDir, "t72.json"), JSON.stringify(parityTask));
// Task per i difetti di sicurezza dello snapshot: drop invalida e percorso che esce dal progetto.
const mkStability = (id, { drop = [], files = [] } = {}) => {
  const root = path.join(tmp, id);
  const worktree = path.join(root, ".yano", "worktrees", id);
  fs.mkdirSync(path.join(worktree, "refactor"), { recursive: true });
  fs.writeFileSync(path.join(worktree, "refactor", "parity.config.json"), JSON.stringify({ version: 1, suite: "node refactor/a.mjs", normalize: { drop }, probes: [] }));
  fs.writeFileSync(path.join(worktree, "refactor", "suite.json"), JSON.stringify({ version: 1, tests: files }));
  fs.writeFileSync(path.join(worktree, "refactor", "coverage.json"), JSON.stringify({ version: 1, map: {} }));
  fs.writeFileSync(path.join(worktree, "refactor", "a.mjs"), 'console.log(JSON.stringify([{test:"a",status:"passed"}]));\n');
  const task = {
    ...base(id),
    root, worktree, base: "main",
    inventory: { at: "x", hash: "i", count: 0, complete: true, ids: [] },
    playbook: { name: "refactoring", maxRounds: 3, escalateTo: "cto", steps: [{ id: "stability", type: "stability", needs: [] }] },
    steps: { stability: { status: "blocked", round: 0, feedback: [], summary: "", files: [], authorModels: [], advisorModels: [], blockReason: "attesa" } },
  };
  fs.writeFileSync(path.join(tasksDir, `${id}.json`), JSON.stringify(task));
};
mkStability("t73", { drop: ["("], files: [{ id: "a", file: "refactor/a.mjs" }] });
mkStability("t74", { files: [{ id: "t1", file: "../payload.txt" }] });



// Progetto finto per `yano inventory`: una pagina e una rotta.
const project = path.join(tmp, "app");
fs.mkdirSync(path.join(project, "app", "prezzi"), { recursive: true });
fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "app", dependencies: { stripe: "1.0.0" } }));
fs.writeFileSync(path.join(project, "app", "prezzi", "page.tsx"), "export default function Page() { return null; }\n");
fs.writeFileSync(path.join(project, "routes.mjs"), 'router.get("/dashboard", h);\n');

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");

const fake = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: () => ({ tab: "w:1" }), closeTab: () => {}, alert: () => {} };
const ok = async () => ({ name: "x", ok: true });
const daemon = startDaemon({
  tests: { sandbox: false },
  boxed: () => false,
  boxes: {},
  herdr: fake,
  health: { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} },
  notifier: { raise: () => {}, clear: () => {}, flush: async () => {}, keepOnly: () => {}, pending: () => [] },
  log: () => {},
  graceMs: 0,
  tickMs: 60_000,
  watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 0, maxRestarts: 0 },
});

const client = connect();
await new Promise((r) => client.once("connect", r));
const call = async (msg) => {
  const r = await request(client, msg, 30_000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const waitFor = async (fn, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end;) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 40)); } return null; };
await new Promise((r) => setTimeout(r, 150));

after(async () => {
  client.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("daemon: `yano inventory` su un progetto e su un task", async () => {
  const direct = await call({ op: "inventory", target: project });
  assert.equal(direct.complete, true);
  assert.ok(direct.entries.some((e) => e.id === "page:/app/prezzi/page.tsx"));
  assert.ok(direct.entries.some((e) => e.id === "route:/dashboard"));
});

test("daemon: approve --decide registra la differenza e svuota il pending", async () => {
  const r = await call({ op: "approve", taskId: "t70", decide: [{ id: "b1", decision: "fix" }], by: "ale" });
  assert.deepEqual(r.decided, ["b1"]);
  assert.equal(r.pending, null);
  const saved = JSON.parse(fs.readFileSync(path.join(tasksDir, "t70.json"), "utf8"));
  assert.equal(saved.differences[0].decision, "fix");
  assert.equal(saved.differences[0].by, "ale");
  assert.equal(saved.differences[0].user, true);
  assert.equal(saved.pending, undefined);
});

test("daemon: approve --unfreeze azzera il congelato e rimette baseline in coda", async () => {
  const r = await call({ op: "approve", taskId: "t71", unfreeze: "suite da rifare", by: "ale" });
  assert.deepEqual(r.unfrozen, ["e2e/a.spec.js"]);
  const saved = JSON.parse(fs.readFileSync(path.join(tasksDir, "t71.json"), "utf8"));
  assert.equal(saved.frozen, undefined);
  assert.equal(saved.baseline, undefined);
  assert.equal(saved.unfrozen[0].why, "suite da rifare");
});

test("daemon: parità con vecchia (radice) e nuova (worktree) e dump DB su entrambi i lati", async () => {
  await call({ op: "retry", taskId: "t72", note: "review" });
  const done = await waitFor(() => {
    const t = JSON.parse(fs.readFileSync(path.join(tasksDir, "t72.json"), "utf8"));
    return ["done", "blocked"].includes(t.steps.parity.status) ? t : null;
  });
  assert.ok(done, "parità non conclusa");
  assert.equal(done.steps.parity.status, "done", done.steps.parity.blockReason ?? "");
  // La suite gira dallo snapshot, ma APP_ROOT è la radice per old e il worktree per new.
  assert.deepEqual(fs.readFileSync(runs72, "utf8").trim().split("\n"), [p72, w72]);
  // Il dump DB è davvero eseguito, una volta per lato.
  assert.deepEqual(fs.readFileSync(dumps72, "utf8").trim().split("\n"), [p72, w72]);
  assert.equal(done.parity.coverage.covered, 0);
});

test("daemon: stability blocca una normalize.drop invalida, senza far cadere il tick", async () => {
  await call({ op: "retry", taskId: "t73", note: "review" });
  const t = await waitFor(() => {
    const x = JSON.parse(fs.readFileSync(path.join(tasksDir, "t73.json"), "utf8"));
    return ["done", "blocked"].includes(x.steps.stability.status) ? x : null;
  });
  assert.ok(t, "stability non conclusa");
  assert.equal(t.steps.stability.status, "blocked");
  assert.match(t.steps.stability.blockReason, /invalid normalize.drop/);
});

test("daemon: stability rifiuta un percorso che esce dal progetto", async () => {
  await call({ op: "retry", taskId: "t74", note: "review" });
  const t = await waitFor(() => {
    const x = JSON.parse(fs.readFileSync(path.join(tasksDir, "t74.json"), "utf8"));
    return ["done", "blocked"].includes(x.steps.stability.status) ? x : null;
  });
  assert.ok(t, "stability non conclusa");
  assert.equal(t.steps.stability.status, "blocked");
  assert.match(t.steps.stability.blockReason, /suite: paths outside the project\/snapshot: \.\.\/payload\.txt/);
});

// Risorse per task nel container (contratto v17, E): la cartella temporanea e la porta devono essere
// quelle valide DENTRO il container, non percorsi del Mac. Box finto: nessun docker, nessuna ~/.yano vera.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-box-"));
delete process.env.YANO_TOPICS;
process.env.YANO_HOME = path.join(tmp, "home");

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");
const { HOME } = await import("../src/config.mjs");

// Tutto ciò che il motore chiede al container passa di qui: si registra, non si esegue.
const calls = [];
const owners = []; // [worktree, uid] di ogni passaggio di proprietà
const UIDS = { backend: 2001, cto: 2002, frontend: 2003, qa: 2004, reviewer: 2005, security: 2006 };
const boxes = {
  APP: "/opt/yano",
  AGENT_DIR: "/home/node/yano-agent",
  RUN_DIR: "/home/node/yano-run",
  boxName: (team) => `yano-${team}`,
  tmpDir: (id) => `/work/tmp/${id}`,
  ensureBox: () => {},
  createBoxWorktree: (_team, project, id) => ({ team: "dev", root: project, base: "main", worktree: `/work/tasks/${id}`, branch: `yano/${id}` }),
  writeFile: () => {},
  chownBoxWorktree: (_team, worktree, uid) => { owners.push([worktree, uid]); }, // t171: fake, nessun docker
  agentIdentity: (_team, role) => ({ uid: UIDS[role], home: "/home/node/agents", agentDir: "/home/node/agents/pi", gitConfig: "/home/node/agents/.gitconfig" }),
  copyIn: (_team, files) => files,
  killAgents: () => {},
  removeBoxWorktree: () => {},
  syncBase: () => {},
  publishBranch: () => {},
  worktreeGit: () => (...args) => (calls.push(args), ""),
  exec: (_team, args) => {
    calls.push(args);
    if (!args.includes("--json")) return "";
    return JSON.stringify({ commit: "a".repeat(40), status: "passed", command: "npm test", durationMs: 1, counts: { pass: 1, fail: 0 }, errors: "" });
  },
  execStatus: (_team, command, opts) => {
    calls.push([...command, JSON.stringify(opts)]);
    return { status: 0, stdout: "ok 1\n", stderr: "" };
  },
};

const scripts = [];
const herdr = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: ({ tab, script }) => (scripts.push(script), { tab: `w:${tab}` }),
  closeTab: () => {},
  alert: () => {},
  panes: () => [],
  reportAgent: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };

const mkProject = (name) => {
  const project = fs.mkdtempSync(path.join(tmp, `${name}-`));
  // Un repository vero: il motore legge l'elenco dei file del progetto dal Mac (contratto v37, B).
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-m", "init");
  return project;
};

const clients = [];
const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => true, boxes, herdr, health, log: () => {}, graceMs: 0, tickMs: 0 });
const client = connect();
clients.push(client);
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 150));

const call = async (msg) => {
  const r = await request(client, msg, 20_000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const create = async (project, title = "prova") => daemon.tasks.get((await call({ op: "create", project, title, team: "dev" })).id);

after(async () => {
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("porta e cartella temporanea sono quelle del container, con il suffisso del task", async () => {
  const one = await create(mkProject("box-a"), "prima");
  const two = await create(mkProject("box-b"), "seconda");
  // La porta parte da 3100 e sale di 10: due task vivi non la condividono.
  assert.equal(one.port, 3100);
  assert.equal(two.port, 3110);
  // La cartella temporanea è quella dentro il container, non un percorso del Mac.
  assert.equal(one.tmp, "/work/tmp/t1");
  assert.equal(two.tmp, "/work/tmp/t2");
  assert.deepEqual(calls.find((a) => a[0] === "mkdir" && a[1] === "-p"), ["mkdir", "-p", "/work/tmp/t1"], "la cartella temporanea del task esiste nel container");
  // E l'agente la riceve come tale.
  const script = fs.readFileSync(scripts[0], "utf8");
  assert.ok(script.includes("-e 'YANO_TASK_TMP=/work/tmp/t1'"), script.slice(0, 400));
  assert.ok(!script.includes(HOME), "nessun percorso del Mac nel comando dell'agente");
});

test("la suite nel container gira con TMPDIR della cartella temporanea del task", async () => {
  const task = await create(mkProject("box-suite"), "suite nel box");
  // Un revisore finto si collega: la suite la esegue il motore prima di consegnargli l'incarico.
  const agent = connect();
  clients.push(agent);
  await new Promise((r) => agent.once("connect", r));
  await agent.subscribeAsync(T.inbox(`${task.id}.reviewer`), { qos: 1 });
  await call({ op: "submit", taskId: task.id, role: "cto", result: { assignmentId: task.assignments.cto.id, verdict: "done", summary: "piano", frontend: "nessuna", paths: ["src/"], models: ["a"], tests: playbookProofs(task.playbook) } });
  await agent.send(T.presence(`${task.id}.reviewer`), { online: true }, { retain: true });
  const ran = async () => calls.filter((a) => a.includes("--json"));
  for (const end = Date.now() + 5000; !(await ran()).length && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
  const suite = (await ran())[0];
  assert.ok(suite, "la suite è stata eseguita nel container");
  assert.deepEqual(suite.slice(0, 2), ["env", `TMPDIR=${task.tmp}`], "TMPDIR del task, non quella del Mac");
  assert.equal(task.tmp, `/work/tmp/${task.id}`, "cartella del task, non della macchina");
});

test("le prove dichiarate girano nel container e chiudono l'attesa", async () => {
  const task = await create(mkProject("box-proof"), "prove nel box");
  task.steps.plan.status = "done";
  task.steps.plan.tests = playbookProofs(task.playbook);
  task.paths = ["src/"];
  task.admitted = true;
  task.steps.backend.status = "working";
  task.assignments.backend = { id: `${task.id}-90`, role: "backend", step: "backend", kind: "work" };
  const before = calls.length;
  await call({ op: "submit", taskId: task.id, role: "backend", result: { assignmentId: task.assignments.backend.id, verdict: "done", summary: "lavoro", files: ["src/a.mjs"] } });
  assert.ok(["review_queued", "reviewing"].includes(task.steps.backend.status), "la prova non torna all'autore per un percorso inesistente sul Mac");
  assert.equal(task.steps.backend.proof.exitCode, 0);
  const proof = calls.slice(before).find((a) => a[0] === "node" && a[1] === "--version");
  assert.ok(proof, "la prova dichiarata gira nel container");
  const opts = JSON.parse(proof.at(-1));
  assert.equal(opts.cwd, task.worktree, "nel worktree del task dentro il container");
  assert.deepEqual(opts.env, { TMPDIR: task.tmp }, "TMPDIR del task, non quella del Mac");
  assert.ok(fs.existsSync(path.join(task.root, ".yano", "proofs", task.id, ".yano", "tests", "declared.json")), "il rapporto resta sul Mac")
});

test("il worktree è di chi ha l'incarico: gli agenti senza lavoro non lo prendono, e torna a un autore già acceso", async () => {
  const task = await create(mkProject("box-owner"), "proprietà del worktree");
  const of = () => owners.filter(([w]) => w === task.worktree).map(([, uid]) => uid);
  const assigned = Object.keys(task.assignments).map((role) => UIDS[role]);
  assert.deepEqual([...new Set(of())].filter((uid) => !assigned.includes(uid)), [], "solo chi ha un incarico");

  // l'autore è acceso sul suo passo, poi un altro agente si è preso il worktree
  task.steps.plan.status = "done";
  task.admitted = true;
  task.steps.backend.status = "working";
  task.assignments = { backend: { id: `${task.id}-90`, role: "backend", step: "backend", kind: "work" } };
  task.tabs = { ...task.tabs, backend: { ...(task.tabs?.backend ?? {}), tab: "w:backend", step: "backend" } };
  task.agentUid = UIDS.security;
  const before = of().length;
  const agent = connect();
  clients.push(agent);
  await new Promise((r) => agent.once("connect", r));
  await agent.subscribeAsync(T.inbox(`${task.id}.backend`), { qos: 1 });
  await agent.publishAsync(T.presence(`${task.id}.backend`), JSON.stringify({ online: true }), { retain: true, qos: 1 });
  for (const end = Date.now() + 5000; of().length === before && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
  assert.equal(of().at(-1), UIDS.backend);
  assert.equal(task.agentUid, UIDS.backend);
});

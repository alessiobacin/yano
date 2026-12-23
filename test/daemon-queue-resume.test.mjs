// Coda con motore e MQTT veri, su una porta effimera scelta dal sistema.
// Il fermo per blocco non è definitivo: la voce segue il task quando lo si riprende o lo si unisce.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-queue-resume-"));
process.env.YANO_HOME = path.join(tmp, "home");
// Scansione finta: nessuno strumento reale (gitleaks/semgrep/osv) sui progetti finti.
const FIX = fileURLToPath(new URL("fixtures/scan/", import.meta.url));
process.env.YANO_SCAN_TOOLS = path.join(FIX, "tools.json");
process.env.YANO_SCAN_FAKE = path.join(FIX, "cases", "clean");
// La suite dei progetti finti non è quella di yano: un comando minimo, nessun tempo perso.
process.env.YANO_TESTS_CMD = "node suite.mjs";

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");
const { HOME } = await import("../src/config.mjs");
const queue = await import("../src/queue.mjs");

const tasksDir = path.join(HOME, "tasks");
const taskFiles = () => fs.readdirSync(tasksDir).filter((f) => f.endsWith(".json")).sort();

const fake = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: ({ tab }) => ({ tab: `w:${tab}` }),
  closeTab: () => {},
  alert: () => {},
  panes: () => [],
  reportAgent: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };

const clients = [];
let daemon;
let client;
const open = async () => {
  daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, log: () => {}, graceMs: 0, tickMs: 0 });
  client = connect();
  clients.push(client);
  await new Promise((r) => client.once("connect", r));
  await new Promise((r) => setTimeout(r, 150));
  return client;
};

const call = async (msg) => {
  const r = await request(client, msg, 20_000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const mkProject = (name) => {
  const project = fs.mkdtempSync(path.join(tmp, `${name}-`));
  git(project, "init", "-b", "main");
  git(project, "config", "user.email", "t@t");
  git(project, "config", "user.name", "t");
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name, version: "0.0.0" }));
  fs.writeFileSync(path.join(project, "suite.mjs"), "console.log('# pass 1\\n# fail 0');\n");
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "init");
  return project;
};

const items = () => queue.load().items;
const item = (id) => items().find((i) => i.id === id);
const taskOf = (id) => daemon.tasks.get(item(id).taskId);
const add = (project, title, extra = {}) => call({ op: "queue", action: "add", project, title, description: "brief", ...extra });

// Avvisi che arrivano all'orchestratore: fermo e ripresa.
const stopped = [];
const resumed = [];
const spy = connect();
clients.push(spy);
await new Promise((r) => spy.once("connect", r));
const ORCH_INBOX = T.inbox("orchestrator");
await spy.subscribeAsync(ORCH_INBOX, { qos: 1 });
spy.on("message", (topic, payload) => {
  if (topic !== ORCH_INBOX) return;
  const msg = JSON.parse(payload);
  if (msg.event === "queue_stopped") stopped.push(msg);
  if (msg.event === "queue_resumed") resumed.push(msg);
});

const waitFor = async (list, id) => {
  for (const end = Date.now() + 5000; !list.some((n) => n.queueId === id) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
  return list.filter((n) => n.queueId === id);
};

await open();

after(async () => {
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("blocco, ripresa e unione: la voce e le dipendenti non restano ferme", async () => {
  const first = mkProject("resume-a");
  const second = mkProject("resume-b");
  const q1 = (await add(first, "prima")).item.id;
  const q2 = (await add(second, "dopo", { after: [q1] })).item.id;
  await daemon.promote();
  assert.equal(item(q1).status, "started");
  assert.equal(item(q2).status, "waiting_after");
  const task = taskOf(q1);

  // Passi di correzione esauriti: il task si blocca, le voci si fermano (recuperabili).
  task.steps.plan.status = "blocked";
  task.steps.plan.blockReason = "giri di correzione esauriti";
  await daemon.promote();
  assert.equal(item(q1).status, "stopped");
  assert.equal(item(q1).recoverable, true, "il fermo per blocco non è definitivo");
  assert.match(item(q1).reason, /away after[\s\S]*minutes without keyboard and mouse \(or locked screen\)|Telegram: on \(away after[\s\S]*min or locked screen\)|, screen locked|step[\s\S]*blocked:/);
  assert.equal(item(q2).status, "stopped", "la dipendente segue la voce ferma");
  assert.equal(item(q2).recoverable, true, "anche il suo fermo è temporaneo");
  const stopQ1 = await waitFor(stopped, q1);
  const stopQ2 = await waitFor(stopped, q2);
  assert.equal(stopQ1.length, 1, "un queue_stopped per il fermo");
  assert.equal(stopQ2.length, 1, "un queue_stopped per la dipendente");
  assert.equal(item(q1).notified, true);

  // Senza intervento non si rilancia: stessa voce, stesso task.
  const taskId = item(q1).taskId;
  await daemon.promote();
  await daemon.promote();
  assert.equal(item(q1).status, "stopped");
  assert.equal(item(q1).taskId, taskId, "nessun task nuovo");

  // Il task viene ripreso: la voce torna started e la dipendente in attesa, un avviso di ripresa.
  await call({ op: "retry", taskId, note: "riprova" });
  await daemon.promote();
  assert.equal(item(q1).status, "started");
  assert.equal(item(q1).recoverable, false);
  assert.equal(item(q1).notified, false, "la ripresa azzera notified");
  assert.equal(item(q2).status, "waiting_after", "la dipendente riparte da sola in attesa");
  assert.equal(await waitFor(resumed, q1).then((n) => n.length), 1, "un queue_resumed per la ripresa");
  assert.equal(await waitFor(resumed, q2).then((n) => n.length), 1, "un queue_resumed per la dipendente");

  // Il task viene unito: la voce va done e la dipendente parte.
  for (const step of Object.values(task.steps)) step.status = "done";
  task.status = "done";
  await daemon.promote();
  assert.equal(item(q1).status, "done");
  assert.equal(item(q1).recoverable, false);
  assert.equal(item(q2).status, "started", "la dipendente parte appena la prima è finita");
  assert.ok(taskFiles().length >= 2, "due task creati, nessun doppione");
});

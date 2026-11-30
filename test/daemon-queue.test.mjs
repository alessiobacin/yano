// Coda automatica con motore e MQTT veri, su 127.0.0.1:3340 (porta riservata a questo task).
// Progetti git finti e agenti finti: gli incarichi non partono, conta solo la coda.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";

const PORT = 3340;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-queue-daemon-"));
process.env.YANO_HOME = path.join(tmp, "home");
// La suite dei progetti finti non è quella di yano: un comando minimo, nessun tempo perso.
process.env.YANO_TESTS_CMD = "node suite.mjs";

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${PORT}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");
const { HOME } = await import("../src/config.mjs");
const queue = await import("../src/queue.mjs");

const tasksDir = path.join(HOME, "tasks");
const queueFile = path.join(HOME, "queue.json");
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
  daemon = startDaemon({ boxed: () => false, herdr: fake, health, log: () => {}, graceMs: 0, tickMs: 0 });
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
const op = (msg) => request(client, msg, 20_000);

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
const finish = (id) => {
  const task = taskOf(id);
  for (const step of Object.values(task.steps)) step.status = "done";
  task.status = "done";
};
const add = (project, title, extra = {}) => call({ op: "queue", action: "add", project, title, description: "brief", ...extra });
// Libera tutti i posti: i task dei test precedenti risultano finiti e nessuna voce resta in mezzo.
const drain = async () => {
  for (let n = 0; n < 3; n++) {
    for (const task of daemon.tasks.values()) {
      for (const step of Object.values(task.steps)) step.status = "done";
      task.status = "done";
    }
    await daemon.promote();
  }
};

// Avvisi che arrivano all'orchestratore: fermo/ripresa di una voce e "motore fermo".
const notices = [];
const idleAlerts = [];
const spy = connect();
clients.push(spy);
await new Promise((r) => spy.once("connect", r));
const ORCH_INBOX = T.inbox("orchestrator");
await spy.subscribeAsync(ORCH_INBOX, { qos: 1 });
spy.on("message", (topic, payload) => {
  if (topic !== ORCH_INBOX) return;
  const msg = JSON.parse(payload);
  if (msg.event === "queue_stopped") notices.push(msg);
  if (msg.event === "queue_idle") idleAlerts.push(msg);
});
const waitFor = async (find, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const found = find();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
};
// Coda pulita: task finiti e voci tolte, per contare gli avvisi da zero.
const clearQueue = async () => {
  await drain();
  for (const entry of items()) assert.equal((await call({ op: "queue", action: "remove", id: entry.id })).removed, entry.id);
  await daemon.promote();
};

await open();

after(async () => {
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("add, list, remove: la voce completa; gli input invalidi non scrivono", async () => {
  const project = mkProject("uno");
  const before = fs.existsSync(queueFile) ? fs.readFileSync(queueFile, "utf8") : null;

  for (const bad of [
    { op: "queue", action: "add", project: "-", title: "x" },
    { op: "queue", action: "add", project: "relativo", title: "x" },
    { op: "queue", action: "add", project, title: " " },
    { op: "queue", action: "add", project, title: "x", team: "nope" },
    { op: "queue", action: "add", project, title: "x", playbook: "nope" },
    { op: "queue", action: "add", project, title: "x", after: ["q9"] },
  ]) {
    const r = await op(bad);
    assert.equal(r.ok, false, `${bad.action} ${JSON.stringify(bad)} doveva fallire`);
  }
  assert.equal(fs.existsSync(queueFile) ? fs.readFileSync(queueFile, "utf8") : null, before, "nessuna scrittura con input invalidi");

  const { item: created } = await add(project, "le note non si salvano", { team: "dev", playbook: "feature" });
  assert.equal(created.id, "q1");
  assert.equal(created.status, "pending");
  assert.equal(created.brief, "brief");
  assert.equal(created.project, project);

  const list = await call({ op: "queue", action: "list" });
  assert.equal(list.max, 2);
  assert.deepEqual(list.items.map((i) => i.id), ["q1"]);
  assert.equal(fs.statSync(queueFile).mode & 0o777, 0o600, "queue.json leggibile solo da te");

  const { removed, items: left } = await call({ op: "queue", action: "remove", id: "q1" });
  assert.equal(removed, "q1");
  assert.deepEqual(left, []);
  const unknown = await op({ op: "queue", action: "remove", id: "q9" });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /voce sconosciuta: q9/);
});

test("max 2: due partenze su tre voci, la terza appena si libera un posto", async () => {
  await drain();
  const before = taskFiles().length;
  const projects = ["due-a", "due-b", "due-c"].map(mkProject);
  const ids = [];
  for (const [n, project] of projects.entries()) ids.push((await add(project, `voce ${n}`)).item.id);
  await daemon.promote();
  const status = ids.map((id) => item(id).status);
  assert.deepEqual(status.filter((s) => s === "started").length, 2, `due partenze su tre: ${status}`);
  assert.deepEqual(status.filter((s) => s === "pending").length, 1);
  assert.equal(taskFiles().length, before + 2, "due task.json, non tre");

  // Il task finito libera il posto al giro dopo.
  const done = ids.find((id) => item(id).status === "started");
  finish(done);
  await daemon.promote();
  assert.equal(item(done).status, "done");
  assert.equal(ids.filter((id) => item(id).status === "started").length, 2, "la terza voce è partita");
  assert.equal(taskFiles().length, before + 3);

  // Rilanciare non crea doppioni.
  const launched = ids.map((id) => item(id).taskId);
  await daemon.promote();
  await daemon.promote();
  assert.deepEqual(ids.map((id) => item(id).taskId), launched, "stessi task, nessun doppione");
  assert.equal(taskFiles().length, before + 3);

  // Il massimo si alza e si rifiuta fuori scala.
  assert.equal((await call({ op: "queue", action: "max", value: 3 })).max, 3);
  assert.equal((await call({ op: "queue", action: "max" })).max, 3);
  for (const value of [0, 9, "abc"]) {
    const r = await op({ op: "queue", action: "max", value });
    assert.equal(r.ok, false);
    assert.match(r.error, /massimo non valido: serve un intero tra 1 e 8/);
  }
  await call({ op: "queue", action: "max", value: 2 });
});

test("stesso progetto: una sola voce, salvo --parallel", async () => {
  await drain();
  const project = mkProject("stesso");
  const first = (await add(project, "prima")).item.id;
  const second = (await add(project, "seconda")).item.id;
  await daemon.promote();
  assert.equal(item(first).status, "started");
  assert.equal(item(second).status, "pending", "un task per progetto");
  await call({ op: "queue", action: "remove", id: second });

  const parallel = (await add(project, "in parallelo", { parallel: true })).item.id;
  await daemon.promote();
  assert.equal(item(parallel).status, "started", "parallel convive con il task dello stesso progetto");
});

test("needsUser e after non partono da sole", async () => {
  await drain();
  const a = mkProject("attesa-a");
  const b = mkProject("attesa-b");
  const waiting = (await add(a, "aspetta te", { needsUser: true })).item.id;
  const dependent = (await add(b, "dopo", { after: [waiting] })).item.id;
  await daemon.promote();
  assert.equal(item(waiting).status, "waiting_user");
  assert.equal(item(dependent).status, "waiting_after");
  assert.equal(item(waiting).taskId, null, "nessun task creato");

  assert.equal((await call({ op: "queue", action: "start", id: waiting })).item.status, "pending");
  await daemon.promote();
  assert.equal(item(waiting).status, "started");
  assert.equal(item(dependent).status, "waiting_after", "aspetta che il primo sia finito");
  finish(waiting);
  await daemon.promote();
  assert.equal(item(dependent).status, "started");
});

test("task bloccato: la voce si ferma, avvisa una volta e non ferma le altre", async () => {
  await drain();
  const projects = ["blocco-a", "blocco-b", "blocco-c"].map(mkProject);
  const ids = [];
  for (const [n, project] of projects.entries()) ids.push((await add(project, `blocco ${n}`)).item.id);
  await daemon.promote();
  const stopped = ids.find((id) => item(id).status === "started");
  const waiting = ids.find((id) => item(id).status === "pending");
  assert.ok(stopped && waiting, "due avviate, una in attesa");

  const task = taskOf(stopped);
  task.steps.plan.status = "blocked";
  task.steps.plan.blockReason = "serve il tuo ok";
  await daemon.promote();
  assert.equal(item(stopped).status, "stopped");
  assert.match(item(stopped).reason, /bloccato/);
  assert.equal(item(waiting).status, "started", "il posto si è liberato subito");
  for (const end = Date.now() + 5000; !notices.some((n) => n.queueId === stopped) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
  const notice = notices.find((n) => n.queueId === stopped);
  assert.ok(notice, "avviso queue_stopped all'orchestratore");
  assert.equal(notice.title, item(stopped).title);
  assert.equal(item(stopped).notified, true);

  const count = notices.filter((n) => n.queueId === stopped).length;
  await daemon.promote();
  await daemon.promote();
  assert.equal(notices.filter((n) => n.queueId === stopped).length, count, "un avviso solo per voce");
  assert.equal(item(stopped).status, "stopped", "un task fermo non viene rilanciato");
});

test("chiuso il task, la voce si toglie dalla coda", async () => {
  await drain();
  const project = mkProject("chiuso");
  const id = (await add(project, "da chiudere")).item.id;
  await daemon.promote();
  assert.equal(item(id).status, "started");
  const taskId = item(id).taskId;
  const refused = await op({ op: "queue", action: "remove", id });
  assert.equal(refused.ok, false, "finché il task è vivo la voce resta");
  assert.match(refused.error, /ha già un task/);

  await call({ op: "close", taskId });
  await daemon.promote();
  assert.equal(item(id).status, "stopped");
  assert.equal((await call({ op: "queue", action: "remove", id })).removed, id, "il task chiuso non tiene più la voce");
});

test("l'orchestratore legge la coda: la voce di un progetto occupato dice perché aspetta", async () => {
  await clearQueue();
  const project = mkProject("occupato");
  const live = (await add(project, "il task in corso")).item.id;
  await daemon.promote();
  assert.equal(item(live).status, "started");
  const queued = (await add(project, "la seconda richiesta")).item.id;

  const list = await call({ op: "queue", action: "list" });
  assert.equal(list.max, 2);
  const entry = list.items.find((i) => i.id === queued);
  assert.equal(entry.status, "pending");
  assert.equal(entry.taskId, null);
  assert.equal(entry.waiting.reason, "progetto occupato");
  assert.equal(entry.waiting.by, item(live).taskId, "dice da chi è occupato");
  await clearQueue();
});

test("motore fermo con voci che aspettano te: un avviso solo, aggiornato quando la coda cambia", async () => {
  await clearQueue();
  const a = mkProject("fermo-a");
  const b = mkProject("fermo-b");
  const q1 = (await add(a, "serve una scelta", { needsUser: true })).item.id;
  await daemon.promote();
  assert.equal(item(q1).status, "waiting_user");

  const first = await waitFor(() => idleAlerts.find((m) => (m.queueIds ?? []).includes(q1)));
  assert.ok(first, "avviso queue_idle all'orchestratore");
  assert.deepEqual(first.queueIds, [q1]);
  assert.equal(first.command, `yano queue start ${q1}`, "il comando per sbloccare la coda");
  assert.equal(item(q1).notifiedIdle, true, "l'avviso è segnato su file");

  await daemon.promote();
  await daemon.promote();
  assert.equal(idleAlerts.filter((m) => (m.queueIds ?? []).includes(q1)).length, 1, "un avviso solo, non uno per giro");

  // Una nuova voce in attesa: il messaggio arriva aggiornato con tutte le voci ferme.
  const q2 = (await add(b, "altra scelta", { needsUser: true })).item.id;
  await daemon.promote();
  const second = await waitFor(() => idleAlerts.find((m) => (m.queueIds ?? []).includes(q2)));
  assert.deepEqual([...second.queueIds].sort(), [q1, q2].sort());
  assert.equal(second.command, `yano queue start ${q1}; yano queue start ${q2}`);

  // Rilasciata una voce il motore non è più fermo: la voce riparte e l'avviso non resta acceso.
  assert.equal((await call({ op: "queue", action: "start", id: q1 })).item.status, "pending");
  await daemon.promote();
  assert.equal(item(q1).status, "started");
  assert.equal(item(q1).notifiedIdle, false, "la voce non aspetta più: avviso azzerato");
  await clearQueue();
});

test("riavvio: voci tutte presenti, nessuna avviata due volte", async () => {
  await daemon.stop();
  const state = queue.load();
  // Una voce rimasta a metà creazione con il task scritto su disco: si sorveglia, non se ne crea un altro.
  const diskTask = JSON.parse(fs.readFileSync(path.join(tasksDir, taskFiles()[0]), "utf8"));
  const crashedWithTask = queue.add(state, { project: diskTask.root, title: "creazione finita prima del riavvio" });
  Object.assign(crashedWithTask, { status: "starting", taskId: diskTask.id });
  // Una voce interrotta dopo aver creato il branch: non si crea un secondo task.
  const branchProject = mkProject("riavvio-branch");
  const withBranch = queue.add(state, { project: branchProject, title: "avvio interrotto" });
  Object.assign(withBranch, { status: "starting", taskId: "t97" });
  git(branchProject, "branch", "yano/t97");
  // Una voce interrotta prima di tutto: si ritenta con lo stesso id.
  const plain = mkProject("riavvio-nuovo");
  const retry = queue.add(state, { project: plain, title: "da ritentare" });
  Object.assign(retry, { status: "starting", taskId: "t98" });
  queue.save(state);
  const ids = state.items.map((i) => i.id);
  const files = taskFiles();

  await open();
  await daemon.promote();

  const after = items();
  assert.deepEqual(after.map((i) => i.id), ids, "nessuna voce persa");
  assert.equal(after.find((i) => i.id === crashedWithTask.id).status, "started", "task su disco: creazione finita");
  assert.equal(after.find((i) => i.id === withBranch.id).status, "stopped");
  assert.match(after.find((i) => i.id === withBranch.id).reason, /branch yano\/t97 resta nel progetto/);
  assert.match(git(branchProject, "branch", "--list", "yano/t97"), /yano\/t97/, "branch intatto");
  assert.equal(after.find((i) => i.id === retry.id).status, "started");
  assert.equal(after.find((i) => i.id === retry.id).taskId, "t98", "stesso taskId, mai un secondo task");
  assert.equal(daemon.tasks.has("t98"), true);
  const expected = [...files, "t98.json"].sort();
  assert.deepEqual(taskFiles(), expected, "un solo task.json nuovo, quello ritentato");
  assert.equal(daemon.tasks.get("t98").queueId, retry.id, "il task sa da quale voce viene");

  // Un altro giro non crea niente.
  await daemon.promote();
  assert.deepEqual(taskFiles(), expected);
});

test("la coda non è raggiungibile dai team", async () => {
  const reqId = `team-${Date.now()}`;
  const topic = T.reply(reqId, "yano/teams/dev");
  await client.subscribeAsync(topic, { qos: 1 });
  const got = new Promise((res) => client.on("message", (t, p) => t === topic && res(JSON.parse(p))));
  await client.send("yano/teams/dev/engine/inbox", { op: "queue", action: "list", reqId });
  const r = await got;
  assert.equal(r.ok, false);
  assert.match(r.error, /il team dev non può eseguire queue/);
});

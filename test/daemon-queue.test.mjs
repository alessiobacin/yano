// Coda automatica con motore e MQTT veri, su una porta effimera scelta dal sistema.
// Progetti git finti e agenti finti: gli incarichi non partono, conta solo la coda.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Isolamento dall'ambiente agente: YANO_TEAM/token/topics reali farebbero rifiutare le op.
for (const k of ["YANO_TEAM", "YANO_TEAM_TOKEN", "YANO_TOPICS", "YANO_MQTT_USER", "YANO_MQTT_PASSWORD"]) delete process.env[k];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-queue-daemon-"));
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
// Guasto d'ambiente iniettabile: quando è acceso i controlli prima del lancio sono rossi.
let envFault = false;
let brokerFault = null;
let teamChecks = 0;
const health = {
  checkBroker: async () => ({ name: "mqtt", ok: true }),
  checkLlm: async () => ({ name: "llmproxy", ok: !envFault, detail: envFault ? "HTTP 503" : "" }),
  checkTeam: async () => {
    teamChecks++;
    return envFault ? [{ name: "modello opencode-go:muse-spark", ok: false, detail: "nessuna risposta" }] : [];
  },
  checkAll: async () => [],
  report: (checks) => checks.map((c) => `${c.ok ? "ok    " : "GUASTO"} ${c.name}${c.detail ? `  (${c.detail})` : ""}`).join("\n"),
  startBroker: async () => { if (brokerFault) throw new Error(brokerFault); },
};
// Team in container e container non preparato, senza riavviare il motore (un riavvio rilegge i
// task da disco e i posti restano occupati).
let boxedMode = false;
let boxFault = null;
const boxes = { ensureBox: () => { if (boxFault) throw new Error(boxFault); } };
// Avvisi di coda: Telegram (notifier) e orchestratore (MQTT).
const raises = [];
const clears = [];
const notifier = { flush: async () => {}, raise: (key, text) => raises.push({ key, text }), clear: (key) => clears.push(key), keepOnly: () => {}, pending: () => [] };

const clients = [];
let daemon;
let client;
const open = async (extra = {}) => {
  // envRetryMs 0: nei test il ritentativo è al giro dopo, senza aspettare un minuto.
  daemon = startDaemon({ tests: { sandbox: false }, boxed: () => boxedMode, boxes, herdr: fake, health, log: () => {}, graceMs: 0, tickMs: 0, notifier, envRetryMs: 0, ...extra });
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
const blockedAlerts = [];
const unblockedAlerts = [];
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
  if (msg.event === "queue_blocked") blockedAlerts.push(msg);
  if (msg.event === "queue_unblocked") unblockedAlerts.push(msg);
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
  assert.match(unknown.error, /unknown entry: q9/);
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

  // Il massimo si alza (stessa scala di limits set: 1..32) e si rifiuta fuori scala.
  assert.equal((await call({ op: "queue", action: "max", value: 9 })).max, 9, "9 è dentro la scala limits 1-32");
  assert.equal((await call({ op: "queue", action: "max", value: 16 })).max, 16);
  assert.equal((await call({ op: "queue", action: "max" })).max, 16);
  assert.equal((await call({ op: "queue", action: "list" })).max, 16, "la lista mostra il massimo effettivo da limits.json");
  for (const value of [0, 33, "abc", 2.5]) {
    const r = await op({ op: "queue", action: "max", value });
    assert.equal(r.ok, false);
    assert.match(r.error, /^invalid maximum: an integer between 1 and 32 is required$/);
  }
  assert.equal((await call({ op: "queue", action: "max" })).max, 16, "i rifiuti non scrivono");
  // Fonte unica (t146): chi scrive maxParallelGlobal via limits si legge anche con la scorciatoia,
  // anche se state.max in queue.json dice altro (specchio storico, mai fonte divergente).
  const { setParallelLimit, limitsShow } = await import("../src/limits.mjs");
  setParallelLimit("maxParallelGlobal", 16);
  queue.load(); // ricarica lo stato: lo specchio storico può divergere senza effetto
  const diverged = JSON.parse(fs.readFileSync(queueFile, "utf8"));
  diverged.max = 3;
  fs.writeFileSync(queueFile, JSON.stringify(diverged));
  assert.equal(limitsShow().parallel.maxParallelGlobal.value, 16, "limits show dice 16");
  assert.equal((await call({ op: "queue", action: "max" })).max, 16, "op max legge limits.json, non lo specchio divergente");
  assert.equal((await call({ op: "queue", action: "list" })).max, 16, "queue list.max dice 16");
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
  assert.match(item(stopped).reason, /blocked/);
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
  assert.match(refused.error, /already has a task/);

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
  assert.match(after.find((i) => i.id === withBranch.id).reason, /branch yano\/t97 stays in the project/);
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
  assert.match(r.error, /team dev cannot run queue/);
});

// --- Contratto v27: un guasto d'ambiente non ferma le voci ---
const resetNotices = () => { notices.length = 0; raises.length = 0; clears.length = 0; blockedAlerts.length = 0; unblockedAlerts.length = 0; };

test("guasto d'ambiente: le voci restano in attesa, la coda si ferma e avvisa una volta sola", async () => {
  envFault = false;
  await clearQueue();
  resetNotices();
  const projects = ["env-a", "env-b", "env-c"].map(mkProject);
  const ids = [];
  for (const [n, project] of projects.entries()) ids.push((await add(project, `guasto ${n}`)).item.id);

  envFault = true;
  const before = taskFiles().length;
  const checks = teamChecks;
  await daemon.promote();

  // La coda prova un solo lancio (non una fermata per voce) e le voci restano in attesa.
  assert.equal(teamChecks - checks, 1, "una sola prova di lancio per giro");
  for (const id of ids) {
    assert.equal(item(id).status, "pending", "un guasto d'ambiente non ferma la voce");
    assert.equal(item(id).taskId, null, "niente riservato: i controlli stanno prima del worktree");
    assert.equal(item(id).reason, null);
  }
  assert.equal(taskFiles().length, before, "nessun task creato");

  const blocked = queue.load().blocked;
  assert.ok(blocked, "la coda è ferma su file");
  assert.match(blocked.reason, /services not ready, task not created:/);
  assert.match(blocked.reason, /GUASTO llmproxy/);
  assert.match(blocked.reason, /GUASTO modello opencode-go:muse-spark/, "il motivo non si tronca alla prima riga");
  assert.ok(Date.parse(blocked.at));

  // Un avviso solo, con il testo intero; nessun fermo per voce.
  const raised = raises.filter((r) => r.key === "queue:blocked");
  assert.equal(raised.length, 1, "avviso Telegram una volta sola");
  assert.ok(raised[0].text.includes(blocked.reason), raised[0].text);
  const alert = await waitFor(() => blockedAlerts[0]);
  assert.deepEqual([...alert.queueIds].sort(), [...ids].sort());
  assert.equal(alert.reason, blocked.reason, "all'orchestratore il motivo intero");
  assert.equal(notices.filter((n) => ids.includes(n.queueId)).length, 0, "nessun queue_stopped per un guasto d'ambiente");

  // `queue list` porta lo stesso motivo, intero (contratto v27, E).
  const list = await call({ op: "queue", action: "list" });
  assert.equal(list.blocked.reason, blocked.reason);
  const cli = await new Promise((res) => execFile(process.execPath, [fileURLToPath(new URL("../bin/yano.mjs", import.meta.url)), "queue", "list"], { encoding: "utf8", env: process.env, timeout: 20_000 }, (_e, stdout) => res(stdout)));
  assert.ok(cli.includes(`queue stopped: ${blocked.reason}`), cli);
  assert.match(cli, /entries stay waiting; the queue retries by itself when the check passes/);

  // Giri successivi: la coda non riavvisa e l'istante del guasto resta quello.
  await daemon.promote();
  await daemon.promote();
  assert.equal(raises.filter((r) => r.key === "queue:blocked").length, 1);
  assert.equal(blockedAlerts.length, 1);
  assert.equal(queue.load().blocked.at, blocked.at);

  // Controlli di nuovo ok: parte da sola, si sblocca e lo dice una volta.
  envFault = false;
  await daemon.promote();
  assert.equal(item(ids[0]).status, "started", "la voce parte senza comandi");
  assert.equal(queue.load().blocked, null, "coda sbloccata");
  assert.ok(clears.includes("queue:blocked"), "l'avviso di coda ferma si spegne");
  const unblocked = await waitFor(() => unblockedAlerts[0]);
  assert.deepEqual(unblocked.launched, [ids[0], ids[1]], "dice quali voci sono partite (due posti)");
  await daemon.promote();
  await daemon.promote();
  assert.equal(unblockedAlerts.length, 1, "un solo queue_unblocked");
  assert.equal(raises.filter((r) => r.key === "queue:blocked").length, 1);

  await clearQueue();
});

test("container non preparato: stesso esito, la voce resta in attesa", async () => {
  envFault = false;
  await clearQueue();
  resetNotices();
  const project = mkProject("container-non-pronto");
  const id = (await add(project, "senza container")).item.id;

  boxFault = "container non preparato: docker non risponde";
  boxedMode = true;
  await daemon.promote();
  assert.equal(item(id).status, "pending", "l'ambiente non è pronto, non la voce");
  assert.equal(item(id).taskId, null);
  assert.match(queue.load().blocked.reason, /docker non risponde/);

  // Sistemato il container, la voce parte da sola.
  boxFault = null;
  boxedMode = false;
  await daemon.promote();
  assert.equal(item(id).status, "started");
  assert.equal(queue.load().blocked, null);
  await clearQueue();
});

test("errore della voce: quella si ferma, le altre partono, la coda non si ferma", async () => {
  envFault = false;
  await clearQueue();
  resetNotices();
  const plain = fs.mkdtempSync(path.join(tmp, "non-git-")); // una cartella, non un repository
  const good = mkProject("voce-buona");
  const bad = (await add(plain, "progetto non git")).item.id;
  const fine = (await add(good, "progetto sano")).item.id;

  await daemon.promote();
  assert.equal(item(bad).status, "stopped", "la voce è scritta male: fermarla è giusto (v12)");
  assert.match(item(bad).reason, /git/);
  assert.equal(item(bad).reason.includes("\n"), false, "il fermo di una voce resta la prima riga");
  assert.equal(item(fine).status, "started", "le altre voci partono lo stesso");
  assert.equal(queue.load().blocked, null, "la coda non si ferma per una voce");
  await clearQueue();
});

test("broker non avviabile: è un guasto d'ambiente, la voce resta in attesa", async () => {
  envFault = false;
  boxFault = null;
  brokerFault = null;
  await clearQueue();
  resetNotices();
  const project = mkProject("broker-guasto");
  const id = (await add(project, "senza broker")).item.id;

  // Un team in container: prima del lancio si avvia il broker del team, e non ci riesce.
  boxedMode = true;
  brokerFault = "broker non avviato: docker non risponde";
  await daemon.promote();
  assert.equal(item(id).status, "pending", "il broker non parte, la voce non è colpa sua");
  assert.equal(item(id).taskId, null);
  assert.match(queue.load().blocked.reason, /broker non avviato: docker non risponde/);
  assert.equal(raises.filter((r) => r.key === "queue:blocked").length, 1);

  // Broker avviato: la voce parte da sola.
  brokerFault = null;
  boxedMode = false;
  await daemon.promote();
  assert.equal(item(id).status, "started");
  assert.equal(queue.load().blocked, null);
  await clearQueue();
});

test("riavvio con la coda già ferma: il primo lancio buono manda queue_unblocked", async () => {
  envFault = false;
  boxFault = null;
  boxedMode = false;
  brokerFault = null;
  await clearQueue();
  resetNotices();
  const project = mkProject("riavvio-blocco");
  const id = (await add(project, "coda già ferma")).item.id;

  // Come dopo un riavvio: `blocked` è su file e questo processo non ha ancora avvisato niente.
  const state = queue.load();
  queue.block(state, "servizi non pronti, task non creato:\nGUASTO llmproxy  (HTTP 503)");
  queue.save(state);

  await daemon.promote();
  assert.equal(item(id).status, "started", "i controlli sono ok: parte subito");
  assert.equal(queue.load().blocked, null);
  assert.equal(blockedAlerts.length, 0, "mai annunciata ferma in questo processo: niente avviso di fermo");
  const unblocked = await waitFor(() => unblockedAlerts[0]);
  assert.ok(unblocked, "la coda è uscita dal fermo: va detto una volta");
  assert.deepEqual(unblocked.launched, [id]);
  await clearQueue();
});

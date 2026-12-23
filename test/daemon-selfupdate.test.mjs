// Il motore vero con l'aggiornamento automatico: merge sul proprio repo, coda ferma durante l'attesa,
// suite prima di ogni avvio, tests_failed con avviso, retry (contratto v14, C/D/H).
// Broker finto su una porta effimera scelta dal sistema, radice del motore e suite/riavvio/
// health iniettati: nessuna build, nessun riavvio reale, nessun host esterno.
import "./scrub-env.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const FIX = fileURLToPath(new URL("fixtures/scan/", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-update-daemon-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_TESTS_CMD = "node suite.mjs";
process.env.YANO_SCAN_TOOLS = path.join(FIX, "tools.json");
process.env.YANO_SCAN_FAKE = path.join(FIX, "cases", "clean");
delete process.env.YANO_UPDATE;

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");
const boxApi = await import("../src/box.mjs");
const selfUpdate = await import("../src/selfupdate.mjs");
const queue = await import("../src/queue.mjs");

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const VERDICT = { work: "done", review: "approved", gate: "passed", cleanup: "done", conflict: "done", judgment: "done" };

// Un repository finto per progetto: package.json e suite minimi, così la suite del motore è rapida.
const mkRepo = (name, files = { "a.txt": "a\n" }) => {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0" }));
  fs.writeFileSync(path.join(dir, "suite.mjs"), "console.log('# pass 1\\n# fail 0');\n");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "engine.mjs"), "export const x = 1;\n");
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "init");
  return dir;
};
// La radice del motore: il repo che il task modifica quando il lavoro è "su yano stesso".
const engineRepo = mkRepo("motore");
const otherRepo = mkRepo("altro-progetto");
const queueRepo = mkRepo("coda");

// Suite, riavvio, immagini e health: tutto iniettato, contato dai test.
let suiteStatus = "passed";
let suiteCalls = 0;
let restarts = 0;
let images = 0;
let healthOk = true;
let servicesCalls = 0;
let servicesFail = false;
let suiteEdit = null;
const steps = []; // ordine osservato: suite, services, restart
const suite = async () => {
  suiteCalls++;
  steps.push("suite");
  suiteEdit?.();
  return { status: suiteStatus, commit: git(engineRepo, "rev-parse", "HEAD"), errors: "" };
};
// Gestore segreti e broker: riavviati prima del motore (contratto v24, E).
const services = async () => {
  servicesCalls++;
  steps.push("services");
  if (servicesFail) throw new Error("il gestore segreti non ha risposto su http://127.0.0.1:3200");
};
const health = async () => [
  { name: "herdr", ok: healthOk, detail: healthOk ? "" : "non risponde" },
  { name: "mqtt", ok: true },
  { name: "cli pi-bolt", ok: true },
  { name: "llmproxy", ok: true },
];
const restart = async () => {
  restarts++;
  steps.push("restart");
};

// Herdr finto: le tab si contano, il collegamento dell'agente si finge subito online.
const roles = new Map();
const live = new Map();
const clients = [];
let openTabs = 0;
const rejoin = (label) => {
  const [role, taskId] = label.split(" ");
  setTimeout(() => live.get(`${taskId}.${role}`)?.send(T.presence(`${taskId}.${role}`), { online: true }, { retain: true }).catch(() => {}), 30);
};
const fake = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: ({ tab }) => {
    const [role, taskId] = tab.split(" ");
    roles.set(taskId, [...(roles.get(taskId) ?? []), role]);
    rejoin(tab);
    return { tab: `w:${++openTabs}` };
  },
  closeTab: () => {},
  alert: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const engineHealth = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
const visual = async () => ({ status: "ok", checks: [], findings: [], probes: [], models: ["m"], calls: 0, errors: [] });
// Avvisi: la consegna arriva dopo un attimo, come Telegram. Se il motore non aspetta, l'avviso si perde.
const raised = [];
const notifier = {
  raise: (key, text) => new Promise((resolve) => setTimeout(() => { raised.push({ key, text }); resolve(); }, 50)),
  clear: () => {},
  flush: async () => {},
  keepOnly: () => {},
  pending: () => [],
};

const daemon = startDaemon({ tests: { sandbox: false },
  boxed: () => false,
  boxes: { ...boxApi, boxTeams: () => [] },
  herdr: fake,
  health: engineHealth,
  visual,
  notifier,
  log: () => {},
  graceMs: 0,
  tickMs: 0,
  watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 },
  update: { root: engineRepo, suite, restart, services, health, waitMs: 0, images: async () => void images++ },
});
const client = connect();
clients.push(client);
const call = async (msg) => {
  const r = await request(client, msg, 20_000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const op = (msg) => request(client, msg, 20_000);
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 200));

const waitFor = async (fn, ms = 40_000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condizione non raggiunta in tempo");
};

// Avvisi `self_update` all'orchestratore.
const notices = [];
const spy = connect();
clients.push(spy);
await new Promise((r) => spy.once("connect", r));
const ORCH_INBOX = T.inbox("orchestrator");
await spy.subscribeAsync(ORCH_INBOX, { qos: 1 });
spy.on("message", (topic, payload) => {
  if (topic !== ORCH_INBOX) return;
  const msg = JSON.parse(payload);
  if (msg.event === "self_update") notices.push(msg);
});

const resetUpdate = () => {
  fs.rmSync(selfUpdate.UPDATE_FILE, { force: true });
  suiteStatus = "passed";
  suiteCalls = 0;
  restarts = 0;
  images = 0;
  healthOk = true;
  servicesCalls = 0;
  servicesFail = false;
  suiteEdit = null;
  steps.length = 0;
  notices.length = 0;
  raised.length = 0;
};
const pendingState = (patch = {}) => selfUpdate.save({ ...selfUpdate.idle(), phase: "pending", taskId: "t2", from: git(engineRepo, "rev-parse", "HEAD"), commit: "abc1234", files: ["src/engine.mjs"], images: false, attempts: 0, at: new Date().toISOString(), ...patch });

// Un task che gira fino in fondo con agenti finti: ogni incarico riceve il verdetto del suo tipo.
const runTask = async (project, { onlyDocs = false } = {}) => {
  const task = await call({ op: "create", project, title: `prova ${path.basename(project)}`, team: "dev" });
  const live0 = daemon.tasks.get(task.id);
  live0.advisor = null;
  for (const name of new Set(roles.get(task.id) ?? [])) {
    const id = `${task.id}.${name}`;
    const agent = connect();
    clients.push(agent);
    agent.on("message", async (_t, payload) => {
      const m = JSON.parse(payload);
      if (m.type !== "assign") return;
      const [, step, type] = /passo "(\w+)" \((\w+)\)/.exec(m.text);
      const files = type === "work" ? [onlyDocs ? "README.md" : `src/${step}.txt`] : [];
      for (const f of files) fs.writeFileSync(path.join(task.worktree, f), `${step}\n`);
      const result = { assignmentId: m.assignmentId, verdict: VERDICT[type], summary: `ok ${step}`, files, models: [type === "review" || type === "gate" ? "b" : "a"] };
      if (step === "plan" && type === "work") Object.assign(result, { frontend: "app", paths: ["src/"], tests: playbookProofs(live0.playbook, result.skip) });
      await request(agent, { op: "submit", taskId: task.id, role: name, result }, 2000).catch(() => {});
    });
    await agent.subscribeAsync(T.inbox(id), { qos: 1 });
    live.set(id, agent);
    await agent.send(T.presence(id), { online: true }, { retain: true });
  }
  assert.ok(roles.get(task.id)?.length, "nessun agente collegato");
  // Il flusso completo ora si ferma alla verifica dell'utente (contratto v29).
  await waitFor(() => live0.status === "review_pending");
  return live0;
};
// Nessun incarico aperto: i task dei test precedenti non trattengono l'aggiornamento.
const settleTasks = () => {
  for (const task of daemon.tasks.values()) {
    task.status = "done";
    task.assignments = {};
  }
};
const items = () => queue.load().items;

after(async () => {
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("merge sul repo del motore: aggiornamento in attesa, coda ferma", { timeout: 90_000 }, async () => {
  resetUpdate();
  assert.equal(selfUpdate.load().phase, "idle");
  await runTask(engineRepo);
  const state = selfUpdate.load();
  assert.equal(state.phase, "pending", "il motore ha marcato l'aggiornamento");
  assert.equal(state.taskId, "t1");
  assert.equal(state.images, false);
  assert.ok(state.files.some((f) => f.startsWith("src/")), `file toccati: ${state.files}`);
  assert.equal(state.from, git(engineRepo, "rev-parse", "HEAD~1"), "from è il main prima del merge");
  assert.equal(state.commit, git(engineRepo, "rev-parse", "HEAD"));

  // La lista della coda dice che c'è un aggiornamento in sospeso.
  const listed = await call({ op: "queue", action: "list" });
  assert.equal(listed.update.phase, "pending");
  const status = await call({ op: "selfUpdate", action: "status" });
  assert.equal(status.phase, "pending");
  assert.equal(status.head, state.commit);
  assert.equal(status.root, engineRepo);
  assert.equal(status.pid, process.pid);
});

test("merge su un altro progetto o solo documentazione: nessun aggiornamento", { timeout: 120_000 }, async () => {
  resetUpdate();
  await runTask(otherRepo);
  assert.equal(selfUpdate.load().phase, "idle");
  assert.equal(fs.existsSync(selfUpdate.UPDATE_FILE), false, "nessun update.json per un altro progetto");
  assert.equal((await call({ op: "queue", action: "list" })).update, null);

  await runTask(engineRepo, { onlyDocs: true });
  assert.equal(selfUpdate.load().phase, "idle");
  assert.equal(fs.existsSync(selfUpdate.UPDATE_FILE), false, "solo README: la coda non si ferma");
});

test("incarico aperto: la coda non parte, la suite non gira e il task non viene toccato", { timeout: 90_000 }, async () => {
  resetUpdate();
  settleTasks();
  // Task finto con un incarico aperto: nessuna chain di release di altri test lo tocca.
  const task = { id: "tzz", status: "running", assignments: { backend: { id: "tzz-1", role: "backend", step: "backend", kind: "work" } }, tabs: { backend: { tab: "w:99", step: "backend" } }, steps: {}, log: [] };
  daemon.tasks.set(task.id, task);

  pendingState();
  const { item } = await call({ op: "queue", action: "add", project: queueRepo, title: "aspetta l'aggiornamento" });

  await daemon.promote();
  assert.equal(suiteCalls, 0, "con un incarico aperto la suite non parte");
  assert.equal(items().find((i) => i.id === item.id).status, "pending", "nessuna voce avviata");
  assert.equal(task.assignments.backend.id, "tzz-1", "l'incarico è intatto");
  assert.equal(task.status, "running");
  assert.deepEqual(task.tabs, { backend: { tab: "w:99", step: "backend" } }, "nessuna tab chiusa");

  // Chiuso l'incarico, l'aggiornamento parte: suite prima di qualunque avvio.
  task.status = "done";
  task.assignments = {};
  await daemon.promote();
  assert.equal(suiteCalls, 1);
  assert.equal(selfUpdate.load().phase, "restarting");
  assert.equal(restarts, 1);
  assert.equal(items().find((i) => i.id === item.id).status, "pending", "la voce non parte nel giro dell'aggiornamento");

  // Processo nuovo: health vitale ok → idle; la voce parte al giro successivo.
  healthOk = true;
  await daemon.settleUpdate();
  assert.equal(selfUpdate.load().phase, "idle");
  assert.equal(selfUpdate.load().lastGood.commit, git(engineRepo, "rev-parse", "HEAD"));
  await waitFor(() => notices.some((n) => n.phase === "idle"));
  await daemon.promote();
  assert.equal(items().find((i) => i.id === item.id).status, "started", "the queue restarts by itself");
  daemon.tasks.delete(task.id);
  settleTasks();
});

test("suite rossa: tests_failed, nessun riavvio, evento self_update e retry", { timeout: 90_000 }, async () => {
  resetUpdate();
  settleTasks();
  suiteStatus = "failed";
  pendingState();
  await daemon.promote();
  assert.equal(selfUpdate.load().phase, "tests_failed");
  assert.equal(restarts, 0, "senza suite verde non si riavvia");
  assert.match(selfUpdate.load().reason, /the suite on main does not pass \(failed\) on commit abc1234/);
  await waitFor(() => notices.some((n) => n.phase === "tests_failed"));
  const event = notices.find((n) => n.phase === "tests_failed");
  assert.match(event.reason, /yano update retry/);
  assert.equal(event.commit, "abc1234");
  assert.equal(event.taskId, "t2");
  // L'avviso finisce anche nel diario del task che l'ha innescato.
  const trigger = daemon.tasks.get("t2");
  assert.ok(trigger?.history.some((h) => h.type === "self_update"), "riga nel diario");

  const listed = await call({ op: "queue", action: "list" });
  assert.equal(listed.update.phase, "tests_failed");

  // Retry: torna pending e la coda resta ferma finché l'aggiornamento non riesce.
  const retried = await call({ op: "selfUpdate", action: "retry" });
  assert.equal(retried.phase, "pending");
  suiteStatus = "passed";
  await daemon.promote();
  assert.equal(selfUpdate.load().phase, "restarting");
  await daemon.settleUpdate();
  assert.equal(selfUpdate.load().phase, "idle");
});

test("l'avviso all'utente è consegnato prima di uscire: niente si perde con il riavvio", { timeout: 90_000 }, async () => {
  resetUpdate();
  settleTasks();
  suiteStatus = "failed";
  pendingState();
  await daemon.promote();   // se notifyUpdate non aspetta, qui non c'è ancora nessun avviso
  assert.equal(selfUpdate.load().phase, "tests_failed");
  assert.ok(raised.some((r) => r.key === "self-update" && /updat/.test(r.text)), `avvisi consegnati: ${JSON.stringify(raised)}`);

  // E anche l'esito buono: avviso consegnato prima che la fase torni idle.
  suiteStatus = "passed";
  selfUpdate.save({ ...selfUpdate.load(), phase: "pending" });
  await daemon.promote();
  await daemon.settleUpdate();
  assert.equal(selfUpdate.load().phase, "idle");
  assert.ok(raised.some((r) => /aggiornato/.test(r.text)), "avviso di aggiornamento riuscito consegnato");
});

test("health rosso dopo il riavvio: rollback guardato, poi broken", { timeout: 60_000 }, async () => {
  resetUpdate();
  settleTasks();
  const from = git(engineRepo, "rev-parse", "HEAD");
  // Un commit nuovo in main, come dopo un merge del motore.
  fs.writeFileSync(path.join(engineRepo, "src", "nuovo.mjs"), "export const y = 2;\n");
  git(engineRepo, "add", "-A");
  git(engineRepo, "commit", "-m", "motore nuovo");
  const commit = git(engineRepo, "rev-parse", "HEAD");
  pendingState({ from, commit, files: ["src/nuovo.mjs"], lastGood: { commit: from, at: new Date().toISOString() } });

  healthOk = false;
  await daemon.promote();
  assert.equal(selfUpdate.load().phase, "restarting");
  // Il processo nuovo: health vitale guasto, guardie rispettate → un solo rollback.
  await daemon.settleUpdate();
  const rolled = selfUpdate.load();
  assert.equal(rolled.phase, "restarting");
  assert.equal(rolled.attempts, 1);
  assert.equal(git(engineRepo, "rev-parse", "HEAD"), from, "tornato al commit che funzionava");
  assert.equal(restarts, 2, "un secondo tentativo");
  await waitFor(() => notices.some((n) => /rollback/.test(n.reason)));

  // Anche il secondo tentativo fallisce: broken, nessun altro comando git.
  await daemon.settleUpdate();
  assert.equal(selfUpdate.load().phase, "broken");
  assert.equal(restarts, 2);
  assert.equal(git(engineRepo, "rev-parse", "HEAD"), from);
  assert.equal((await call({ op: "queue", action: "list" })).update.phase, "broken");
  // retry in broken torna pending; in idle invece è un errore.
  assert.equal((await call({ op: "selfUpdate", action: "retry" })).phase, "pending");
  selfUpdate.save(selfUpdate.idle());
  const refused = await op({ op: "selfUpdate", action: "retry" });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /no update to retry/);
  const unknown = await op({ op: "selfUpdate", action: "boh" });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown action: boh/);
});

test("selfUpdate negata a un team in container", async () => {
  const reqId = `team-${Date.now()}`;
  const topic = T.reply(reqId, "yano/teams/dev");
  await client.subscribeAsync(topic, { qos: 1 });
  const got = new Promise((res) => client.on("message", (t, p) => t === topic && res(JSON.parse(p))));
  await client.send("yano/teams/dev/engine/inbox", { op: "selfUpdate", action: "status", reqId });
  const r = await got;
  assert.equal(r.ok, false);
  assert.match(r.error, /team dev cannot run selfUpdate/);
});

test("l'aggiornamento riavvia i servizi prima del motore (gestore segreti e broker)", { timeout: 90_000 }, async () => {
  resetUpdate();
  settleTasks();
  pendingState();
  await daemon.promote();
  assert.equal(selfUpdate.load().phase, "restarting");
  assert.equal(servicesCalls, 1, "i servizi si riavviano una volta");
  assert.deepEqual(steps, ["suite", "services", "restart"], "dipendenze/suite, servizi, solo dopo il motore");
  await daemon.settleUpdate();
  assert.equal(selfUpdate.load().phase, "idle");
  settleTasks();
});

test("servizi non riavviati: coda ferma in tests_failed, il motore non riparte", { timeout: 90_000 }, async () => {
  resetUpdate();
  settleTasks();
  servicesFail = true;
  pendingState();
  await daemon.promote();
  const state = selfUpdate.load();
  assert.equal(state.phase, "tests_failed", "non si attiva niente e si dice perché");
  assert.match(state.reason, /services not restarted: il gestore segreti non ha risposto su http:\/\/127\.0\.0\.1:3200/);
  assert.equal(restarts, 0, "il motore resta sul codice che funziona");
  assert.equal(servicesCalls, 1);
  assert.deepEqual(steps, ["suite", "services"]);
  assert.equal(selfUpdate.blocks(selfUpdate.load()), true);
  await waitFor(() => notices.some((n) => n.phase === "tests_failed"));
  settleTasks();
});

test("commit del drift rifiutato: tests_failed, evento self_update e avviso consegnato, nessun riavvio", { timeout: 90_000 }, async () => {
  resetUpdate();
  settleTasks();
  const hook = path.join(engineRepo, ".git", "hooks", "pre-commit");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\necho 'hook rifiuta' >&2\nexit 1\n");
  fs.chmodSync(hook, 0o755);
  const before = git(engineRepo, "rev-parse", "HEAD");
  suiteEdit = () => fs.appendFileSync(path.join(engineRepo, "src", "engine.mjs"), "// drift della suite\n");
  try {
    pendingState();
    await daemon.promote();
    const state = selfUpdate.load();
    assert.equal(state.phase, "tests_failed");
    assert.match(state.reason, /commit/);
    assert.equal(restarts, 0, "nessun riavvio con il commit rifiutato");
    await waitFor(() => notices.some((n) => n.phase === "tests_failed"));
    const event = notices.find((n) => n.phase === "tests_failed");
    assert.match(event.reason, /yano update retry/);
    assert.ok(raised.some((r) => r.key === "self-update" && /updat/.test(r.text)), "avviso all'utente consegnato");
    assert.ok(daemon.tasks.get("t2")?.history.some((h) => h.type === "self_update"), "riga nel diario del task");
    assert.equal(git(engineRepo, "rev-parse", "HEAD"), before, "nessun commit creato");
    assert.match(fs.readFileSync(path.join(engineRepo, "src", "engine.mjs"), "utf8"), /drift della suite/);
  } finally {
    suiteEdit = null;
    fs.rmSync(hook, { force: true });
    git(engineRepo, "reset", "--hard", before);
  }
});

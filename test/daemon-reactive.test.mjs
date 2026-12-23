// Il motore resta reattivo mentre lancia docker e test: `queue add`/`list` rispondono anche durante
// una suite lenta, un aggiornamento e la creazione di un task. Motore e MQTT veri, docker mai:
// suite locali lente (`tests: { sandbox: false }`) e dipendenze lunghe iniettate.
// Broker finto su 127.0.0.1:3100 (la porta riservata a questo task).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SLOW_MS = 2500;
// Il tempo massimo perché una richiesta di coda sia considerata reattiva durante un passo lungo.
const LIMIT_MS = 4000; // la coda non aspetta la suite (che dura molto di più); con la macchina carica 900 ms dava rosso finto

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-reactive-"));
process.env.YANO_HOME = path.join(tmp, "home");
// Scansione finta: nessuno strumento reale (gitleaks/semgrep/osv) sui progetti finti.
const FIX = fileURLToPath(new URL("fixtures/scan/", import.meta.url));
process.env.YANO_SCAN_TOOLS = path.join(FIX, "tools.json");
process.env.YANO_SCAN_FAKE = path.join(FIX, "cases", "clean");
process.env.YANO_TESTS_CMD = "node suite.mjs";
delete process.env.YANO_UPDATE;

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");
const selfUpdate = await import("../src/selfupdate.mjs");
const queue = await import("../src/queue.mjs");

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const VERDICT = { work: "done", review: "approved", gate: "passed", cleanup: "done", conflict: "done", judgment: "done" };

// Progetto finto con una suite lenta: scrive un marcatore all'avvio e uno alla fine, così il test
// sa quando la suite sta davvero girando (niente attese a indovinare).
const mkProject = (name) => {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0" }));
  fs.writeFileSync(
    path.join(dir, "suite.mjs"),
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(path.join(dir, "suite-started"))}, String(Date.now()));
setTimeout(() => {
  fs.writeFileSync(${JSON.stringify(path.join(dir, "suite-done"))}, String(Date.now()));
  console.log("# pass 1\\n# fail 0");
}, ${SLOW_MS});
`,
  );
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "init");
  return dir;
};

// Coda della suite e della creazione: lente quanto basta per misurare la reattività.
let suiteDelayMs = SLOW_MS;
let suiteCalls = 0;
let createDelayMs = 0;
const logs = [];
const slowSuite = async () => {
  suiteCalls++;
  await new Promise((r) => setTimeout(r, suiteDelayMs));
  return { status: "passed", commit: git(engineRoot, "rev-parse", "HEAD"), errors: "" };
};
const engineRoot = mkProject("motore");

// Herdr finto: le tab si aprono, gli agenti risultano online subito.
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
let teamChecks = 0;
const health = {
  checkBroker: ok,
  checkLlm: ok,
  checkTeam: async () => {
    teamChecks++;
    // La creazione da coda è lenta qui: è il passo lungo del caso (c).
    if (createDelayMs) await new Promise((r) => setTimeout(r, createDelayMs));
    return [];
  },
  checkAll: async () => [],
  report: () => "",
  startBroker: async () => {},
};
const notifier = { raise: () => {}, clear: () => {}, flush: async () => {}, keepOnly: () => {}, pending: () => [] };

const daemon = startDaemon({
  tests: { sandbox: false },
  boxed: () => false,
  boxes: {},
  herdr: fake,
  health,
  notifier,
  log: (m) => logs.push(String(m)),
  graceMs: 0,
  tickMs: 0,
  watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 },
  // L'aggiornamento: suite e immagini lente, riavvio e health finti (nessun processo vero).
  update: {
    root: engineRoot,
    deps: async () => {},
    suite: () => slowSuite(),
    images: async () => { await new Promise((r) => setTimeout(r, suiteDelayMs)); },
    health: async () => [],
    restart: async () => {},
    services: async () => {},
    waitMs: 0,
  },
});

const client = connect();
clients.push(client);
await new Promise((r) => client.once("connect", r));
const call = async (msg) => {
  const r = await request(client, msg, 30_000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
await new Promise((r) => setTimeout(r, 200));

const waitFor = async (fn, ms = 40_000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const found = fn();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("condizione non raggiunta in tempo");
};

// Misura una richiesta di coda: non basta che riesca, deve rispondere mentre il passo lungo lavora.
const timed = async (msg) => {
  const started = Date.now();
  const data = await call(msg);
  return { data, ms: Date.now() - started };
};
const items = () => queue.load().items;

after(async () => {
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("(d) la sezione critica della coda rifiuta una funzione asincrona", async () => {
  await assert.rejects(daemon.withQueue(() => Promise.resolve({ changed: false })), /critical section of the queue is asynchronous: no await inside/);
  // Una transazione sincrona passa e salva solo quando lo dice.
  const before = items().length;
  await daemon.withQueue((state) => ({ changed: false, value: state.items.length }));
  assert.equal(items().length, before);
});

test("(b) durante un aggiornamento la coda risponde e la voce resta", { timeout: 60_000 }, async () => {
  const project = mkProject("update");
  const add = await call({ op: "queue", action: "add", project, title: "voce durante update", description: "brief" });
  // Un aggiornamento in attesa: nessun incarico aperto, quindi parte subito.
  selfUpdate.save({ ...selfUpdate.idle(), phase: "pending", from: git(engineRoot, "rev-parse", "HEAD"), commit: "abc1234", files: ["src/engine.mjs"], images: true, attempts: 0, at: new Date().toISOString() });
  // `promote` non atteso: le sue attese (suite e immagini) sono fuori dalla sezione critica.
  const update = daemon.promote();
  await waitFor(() => suiteCalls > 0);
  // La suite dell'aggiornamento sta girando: la coda deve rispondere lo stesso.
  const listed = await timed({ op: "queue", action: "list" });
  const added = await timed({ op: "queue", action: "add", project: mkProject("update2"), title: "seconda durante update", description: "brief" });
  assert.ok(listed.ms < LIMIT_MS, `queue list durante l'aggiornamento: ${listed.ms} ms`);
  assert.ok(added.ms < LIMIT_MS, `queue add durante l'aggiornamento: ${added.ms} ms`);
  assert.ok(listed.data.items.some((i) => i.id === add.item.id), "la voce aggiunta prima resta in elenco");
  assert.ok(added.data.item?.id, "la voce aggiunta durante l'aggiornamento è registrata");
  // L'aggiornamento finisce (suite e immagini lente) e la voce aggiunta resta su file.
  await update;
  assert.ok(items().some((i) => i.id === added.data.item.id), "la voce aggiunta durante l'aggiornamento resta su file");
  fs.rmSync(selfUpdate.UPDATE_FILE, { force: true });
  await drain();
});

// Coda pulita: task chiusi, voci tolte. Le voci rimaste non trattengono i casi dopo.
const drain = async () => {
  for (let n = 0; n < 3; n++) {
    for (const task of daemon.tasks.values()) task.status = "done";
    await daemon.promote();
    for (const item of items()) {
      if (["starting", "started"].includes(item.status)) continue;
      await call({ op: "queue", action: "remove", id: item.id }).catch(() => {});
    }
  }
};

test("(c) durante la creazione da coda la coda risponde e la voce diventa started", { timeout: 60_000 }, async () => {
  const project = mkProject("create");
  const add = await call({ op: "queue", action: "add", project, title: "voce da avviare", description: "brief" });
  createDelayMs = SLOW_MS;
  const teamChecksBefore = teamChecks;
  const promoting = daemon.promote();
  // La creazione è ferma dentro il controllo dei servizi: la coda risponde lo stesso.
  await waitFor(() => teamChecks > teamChecksBefore);
  const listed = await timed({ op: "queue", action: "list" });
  const added = await timed({ op: "queue", action: "add", project: mkProject("create2"), title: "seconda durante create", description: "brief" });
  assert.ok(listed.ms < LIMIT_MS, `queue list durante la creazione: ${listed.ms} ms`);
  assert.ok(added.ms < LIMIT_MS, `queue add durante la creazione: ${added.ms} ms`);
  assert.ok(added.data.item?.id, "la voce nuova è registrata durante la creazione");
  await waitFor(() => items().find((i) => i.id === add.item.id)?.status === "started");
  await promoting;
  createDelayMs = 0;
  const started = items().find((i) => i.id === add.item.id);
  assert.equal(started.status, "started", "la voce avviata è started");
  assert.ok(started.taskId, "la voce avviata ha il suo taskId");
  assert.ok(items().some((i) => i.id === added.data.item.id), "la voce aggiunta durante la creazione resta");
  await drain();
});

test("(a) durante la suite di un controllo la coda risponde, e la review arriva dopo la suite", { timeout: 120_000 }, async () => {
  const project = mkProject("review");
  const task = await call({ op: "create", project, title: "prova reattività", team: "dev" });
  const live0 = daemon.tasks.get(task.id);
  live0.advisor = null;
  const reviewAt = { value: 0 };
  for (const name of new Set(roles.get(task.id) ?? [])) {
    const id = `${task.id}.${name}`;
    const agent = connect();
    clients.push(agent);
    agent.on("message", async (_t, payload) => {
      const m = JSON.parse(payload);
      if (m.type !== "assign") return;
      const [, step, type] = /passo "(\w+)" \((\w+)\)/.exec(m.text);
      // Il primo controllo (review del piano) parte solo dopo la suite: qui si registra quando arriva.
      if (step === "plan" && type === "review") reviewAt.value = Date.now();
      const result = { assignmentId: m.assignmentId, verdict: VERDICT[type], summary: `ok ${step}`, models: [type === "review" || type === "gate" ? "b" : "a"] };
      if (step === "plan" && type === "work") Object.assign(result, { frontend: "app", paths: ["src/"], tests: playbookProofs(live0.playbook, result.skip) });
      await request(agent, { op: "submit", taskId: task.id, role: name, result }, 3000).catch(() => {});
    });
    await agent.subscribeAsync(T.inbox(id), { qos: 1 });
    live.set(id, agent);
    await agent.send(T.presence(id), { online: true }, { retain: true });
  }
  assert.ok(roles.get(task.id)?.length, "nessun agente collegato");

  // La suite gira: la coda risponde lo stesso.
  await waitFor(() => fs.existsSync(path.join(project, "suite-started")));
  const listed = await timed({ op: "queue", action: "list" });
  const added = await timed({ op: "queue", action: "add", project: mkProject("review2"), title: "voce durante la suite", description: "brief" });
  assert.ok(listed.ms < LIMIT_MS, `queue list durante la suite: ${listed.ms} ms`);
  assert.ok(added.ms < LIMIT_MS, `queue add durante la suite: ${added.ms} ms`);
  assert.ok(added.data.item?.id, "la voce aggiunta durante la suite è registrata");

  // La suite finisce passed sul commit giusto, e la review arriva dopo.
  await waitFor(() => fs.existsSync(path.join(project, "suite-done")));
  const done = Number(fs.readFileSync(path.join(project, "suite-done"), "utf8"));
  await waitFor(() => reviewAt.value);
  assert.ok(reviewAt.value >= done, "la review arriva dopo la fine della suite");
  const sha = git(project, "rev-parse", "HEAD");
  const report = JSON.parse(fs.readFileSync(path.join(project, ".yano", "tests", `${sha}.json`), "utf8"));
  assert.equal(report.status, "passed");
  assert.equal(report.commit, sha);
  // Il passo dei test salva il rapporto del commit che ha davvero eseguito: file e cache sono i suoi,
  // non la promessa di `ensureReport`.
  const live1 = daemon.tasks.get(task.id);
  assert.equal(fs.realpathSync(live1.tests?.file), fs.realpathSync(path.join(project, ".yano", "tests", `${sha}.json`)), "testsStep salva il percorso del rapporto");
  assert.equal(live1.tests?.commit, sha);
  assert.ok(items().some((i) => i.id === added.data.item.id), "la voce aggiunta durante la suite resta");
});

test("(e) nessun errore mqtt nel log del motore", () => {
  const broken = logs.filter((l) => /^mqtt:/.test(l));
  assert.deepEqual(broken, [], `righe mqtt di errore: ${broken.join(" | ")}`);
});

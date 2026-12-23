// Il motore non lancia agenti con una configurazione che non capisce: durante un aggiornamento in
// attesa il lancio (agente e orchestratore) viene rimandato, e nessun agente parte senza un modello
// esplicito per il suo ruolo (team.json nuovo con `level` e senza `model`).
// Broker vero su porta effimera, YANO_HOME in tmp, herdr finto con agentCommand/launchScript veri.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";

const MODEL = "group:kimi-k3.1-pro";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-launch-guard-"));
process.env.YANO_HOME = path.join(tmp, "home");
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
const { HOME } = await import("../src/config.mjs");
const selfUpdate = await import("../src/selfupdate.mjs");

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
// Il repository del motore: serve un HEAD leggibile all'aggiornamento iniettato.
const engineRepo = fs.mkdtempSync(path.join(tmp, "motore-"));
git(engineRepo, "init", "-b", "main");
git(engineRepo, "config", "user.email", "t@t");
git(engineRepo, "config", "user.name", "t");
fs.writeFileSync(path.join(engineRepo, "a.txt"), "a\n");
git(engineRepo, "add", "-A");
git(engineRepo, "commit", "-m", "init");

// Il rifiuto per modello mancante scatta prima di tutto: herdr non viene nemmeno interrogato.
const logs = [];
const alerts = [];
const tabs = [];
const fake = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: (args) => { tabs.push(args); return { tab: `w:${tabs.length}` }; },
  closeTab: () => {},
  alert: (title, body) => alerts.push({ title, body }),
  panes: () => [],
  reportAgent: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const engineHealth = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
const notifier = { raise: async () => {}, clear: () => {}, flush: async () => {}, keepOnly: () => {}, pending: () => [] };
// Suite, servizi e riavvio iniettati: nessun npm, nessun processo vero, tutto contato.
let suiteCalls = 0;
let restarts = 0;
let servicesCalls = 0;
const update = {
  root: engineRepo,
  deps: async () => {},
  suite: async () => { suiteCalls++; return { status: "passed", commit: git(engineRepo, "rev-parse", "HEAD"), errors: "" }; },
  images: async () => {},
  services: async () => { servicesCalls++; },
  restart: async () => { restarts++; },
  health: async () => [{ name: "herdr", ok: true }, { name: "mqtt", ok: true }],
  waitMs: 0,
};

const daemon = startDaemon({
  tests: { sandbox: false },
  boxed: () => false,
  boxes: { boxTeams: () => [], ensureBox: () => {}, killAgents: () => {} , boxName: (n) => `yano-${n}`, RUN_DIR: "/x", APP: "/app", AGENT_DIR: "/agent", writeFile: () => {}},
  herdr: fake,
  health: engineHealth,
  notifier,
  log: (text) => logs.push(String(text)),
  graceMs: 0,
  tickMs: 0,
  watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 0, maxRestarts: 0 },
  update,
});

const clients = [];
const boss = connect();
clients.push(boss);
await new Promise((r) => boss.once("connect", r));
await new Promise((r) => setTimeout(r, 100));
// Presenza vera sul broker (ritenuta): l'agente è vivo, oppure no.
const presence = async (id, on) => {
  await boss.send(T.presence(id), { online: on }, { retain: true });
  await new Promise((r) => setTimeout(r, 100));
};
const ORCH = "orchestrator";
const pending = () => selfUpdate.save({ ...selfUpdate.idle(), phase: "pending", taskId: "tzz", from: git(engineRepo, "rev-parse", "HEAD"), commit: git(engineRepo, "rev-parse", "HEAD"), files: ["src/daemon.mjs"], images: false });
const idle = () => { fs.rmSync(selfUpdate.UPDATE_FILE, { force: true }); };

// Un task vivo con un incarico aperto: la tab non risponde più (nessun agente collegato).
let seq = 0;
const openTask = (patch = {}) => {
  const id = `tz${++seq}`;
  const task = {
    id, status: "running", team: "dev", port: 3900 + seq,
    playbook: { steps: [{ id: "backend", kind: "work", role: "backend" }], maxRounds: 3 },
    steps: { backend: {} },
    assignments: { backend: { id: `${id}-1`, role: "backend", step: "backend", kind: "work" } },
    tabs: { backend: { tab: "w:vecchia", step: "backend" } },
    history: [], log: [], models: { agents: { backend: MODEL } },
    ...patch,
  };
  daemon.tasks.set(id, task);
  return task;
};

after(async () => {
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("agentCommand: senza modello non parte, con un modello esplicito sì", () => {
  const base = { id: "t1.backend", role: "backend", step: "backend", cwd: "/w", team: "dev", promptFile: "/w/p.md" };
  assert.throws(() => real.agentCommand({ ...base, spec: {} }), (err) => /backend/.test(err.message) && /t1\.backend/.test(err.message));
  assert.throws(() => real.agentCommand({ ...base, spec: { model: "llmproxy" } }), /modello/i);
  const cmd = real.agentCommand({ ...base, spec: { model: MODEL } });
  assert.equal(cmd.args[cmd.args.indexOf("--model") + 1], MODEL);
  assert.equal(cmd.args[cmd.args.indexOf("--provider") + 1], "llmproxy");
});

test("aggiornamento in attesa: il rilancio di un agente è rinviato e non conta come riavvio", async () => {
  idle();
  await presence(ORCH, true);
  const task = openTask();
  pending();
  const before = tabs.length;
  const scripts = () => fs.existsSync(path.join(HOME, "run")) ? fs.readdirSync(path.join(HOME, "run")).filter((f) => f.endsWith(".sh")) : [];
  const scriptsBefore = scripts().length;
  for (let i = 0; i < 4; i++) await daemon.supervise();
  assert.equal(tabs.length, before, "nessuna tab aperta");
  assert.equal(scripts().length, scriptsBefore, "nessuno script scritto");
  const refused = logs.filter((l) => l.startsWith(`${task.id}.backend not started`)).at(-1) ?? "";
  assert.match(refused, /engine update waiting/, `log del rifiuto: ${logs.join(" | ")}`);
  // Quattro giri non sono "3 riavvii": l'incarico resta aperto e nessuno lo blocca.
  assert.ok(task.assignments.backend, "incarico ancora aperto");
  assert.notEqual(task.steps.backend.status, "blocked");
  daemon.tasks.delete(task.id);
  idle();
});

test("aggiornamento in attesa: orchestratore rifiutato con motivo, nessuno script", async () => {
  idle();
  pending();
  const before = tabs.length;
  const refused = await request(boss, { op: "service", action: "restart", name: "orchestrator" }, 10_000);
  assert.equal(refused.ok, false, "il riavvio è rifiutato");
  assert.match(refused.error, /engine update waiting for a restart: launch of orchestrator postponed/);
  assert.match(refused.error, /postponed/i);
  assert.equal(tabs.length, before, "nessuna tab, nessuno script");
  assert.equal(fs.existsSync(path.join(HOME, "run", "orchestrator.sh")), false);
  idle();
});

test("ruolo senza modello nello snapshot: lancio rifiutato e passo bloccato col motivo", async () => {
  idle();
  await presence(ORCH, true);
  const task = openTask({ models: { agents: { review: MODEL } } });
  const before = tabs.length;
  await daemon.supervise();
  assert.equal(tabs.length, before, "nessuna tab");
  assert.equal(task.steps.backend.status, "blocked", "il passo è bloccato, non riprovato in ciclo");
  assert.ok(!task.assignments.backend, "l'incarico è chiuso");
  const blocked = task.history.filter((h) => h.type === "blocked").at(-1);
  assert.match(blocked.text, /no model for role backend/);
  assert.ok(alerts.some((a) => /bloccato/.test(a.title)));
  daemon.tasks.delete(task.id);
});

test("aggiornamento in attesa: un agente rinviato non blocca l'aggiornamento (C1)", async () => {
  idle();
  await presence(ORCH, true);
  const task = openTask();
  pending();
  await daemon.supervise();  // il rilancio dell'agente viene rinviato
  assert.ok(task.assignments.backend);
  suiteCalls = 0; restarts = 0; servicesCalls = 0;
  await daemon.promote();
  assert.equal(suiteCalls, 1, "la suite gira una volta");
  assert.equal(restarts, 1, "il motore riparte");
  assert.equal(selfUpdate.load().phase, "restarting");
  daemon.tasks.delete(task.id);
  idle();
});

test("aggiornamento in attesa: il solo orchestratore rinviato non sblocca l'update (C2)", async () => {
  idle();
  const task = openTask();
  await presence(`${task.id}.backend`, true);  // l'agente dell'incarico è vivo
  await presence(ORCH, false);
  pending();
  suiteCalls = 0; restarts = 0;
  await daemon.supervise();  // solo l'orchestratore viene rinviato
  assert.equal(restarts, 0);
  await daemon.promote();
  assert.equal(suiteCalls, 0, "con un incarico vivo la suite non parte");
  assert.equal(restarts, 0);
  assert.equal(selfUpdate.load().phase, "pending", "l'aggiornamento aspetta");
  await presence(`${task.id}.backend`, false);
  daemon.tasks.delete(task.id);
  idle();
});

test("fase idle: lo spawn normale mette --model nello script", async () => {
  idle();
  await presence(ORCH, true);
  const task = openTask();
  const before = tabs.length;
  await daemon.supervise();
  assert.equal(tabs.length, before + 1, "la tab viene aperta");
  const opened = tabs.at(-1);
  const text = fs.readFileSync(opened.script, "utf8");
  assert.match(text, new RegExp(`--model'? '?${MODEL.replaceAll(".", "\\.")}`));
  daemon.tasks.delete(task.id);
});

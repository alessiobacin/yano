// Due task veri che arrivano insieme al semaforo: le due suite non si sovrappongono, l'attesa
// finisce nel diario/nel log del motore e non entra nella durata della prova.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { playbookProofs } from "./fixtures/proofs.mjs";

const VERDICT = { work: "done", review: "approved", gate: "passed", cleanup: "done", conflict: "done", judgment: "done" };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-heavy-suite-"));
process.env.YANO_HOME = path.join(tmp, "home");
// L'agente che lancia i test ha il root di un team: qui serve il root standard.
delete process.env.YANO_TOPICS;
process.env.YANO_TESTS_CMD = "node suite.mjs";
const FIX = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "scan");
process.env.YANO_SCAN_TOOLS = path.join(FIX, "tools.json");
process.env.YANO_SCAN_FAKE = path.join(FIX, "cases", "clean");
// La suite del progetto finto: il contatore dice quante girano insieme.
const CONC = path.join(tmp, "concorrenza");
const COUNTER = path.join(tmp, "runs");
fs.writeFileSync(CONC, "0");

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");

const live = new Map();
const clients = [];
const roles = new Map();
const rejoin = (label) => {
  const [role, taskId] = label.split(" ");
  setTimeout(() => live.get(`${taskId}.${role}`)?.send(T.presence(`${taskId}.${role}`), { online: true }, { retain: true }).catch(() => {}), 30);
  return taskId;
};
const fake = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: ({ tab }) => {
    const [role, taskId] = tab.split(" ");
    roles.set(taskId, [...(roles.get(taskId) ?? []), role]);
    rejoin(tab);
    return { tab: `w:${roles.size}` };
  },
  closeTab: () => {},
  alert: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
// La QA visuale passa dallo stesso lock: mentre gira il lock dice "visual" ed è suo.
const visualKinds = [];
const visual = async () => {
  visualCalls += 1;
  try { visualKinds.push(JSON.parse(fs.readFileSync(lockFile, "utf8")).kind); } catch { visualKinds.push(null); }
  fs.appendFileSync(COUNTER, String(1 + Number(fs.readFileSync(CONC, "utf8"))));
  fs.writeFileSync(CONC, String(Number(fs.readFileSync(CONC, "utf8")) + 1));
  await new Promise((r) => setTimeout(r, 800));
  fs.writeFileSync(CONC, String(Number(fs.readFileSync(CONC, "utf8")) - 1));
  return { status: "unavailable", findings: [], probes: [], models: [], calls: 1, errors: ["nessun browser"] };
};
const logs = [];
let visualCalls = 0;
const lockFile = path.join(process.env.YANO_HOME, "run", "heavy.lock");
const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, visual, log: (m) => logs.push(String(m)), graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
const client = connect();
clients.push(client);
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 200));

const call = async (msg, ms = 5000) => {
  const r = await request(client, msg, ms);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const waitFor = async (fn, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condizione non raggiunta in tempo");
};
const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();

const newProject = ({ ui = false } = {}) => {
  const project = fs.mkdtempSync(path.join(tmp, "app-"));
  git(project, "init", "-b", "main");
  if (ui) {
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.writeFileSync(path.join(project, "src", "app.css"), "body { margin: 0 }\n");
  }
  git(project, "config", "user.email", "t@t");
  git(project, "config", "user.name", "t");
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "app", version: "0.0.0", scripts: { dev: "node -e 0" } }));
  fs.writeFileSync(
    path.join(project, "suite.mjs"),
    `import fs from "node:fs";
const f = ${JSON.stringify(CONC)};
const n = Number(fs.readFileSync(f, "utf8")) + 1;
fs.writeFileSync(f, String(n));
fs.appendFileSync(${JSON.stringify(COUNTER)}, String(n));
await new Promise((r) => setTimeout(r, 1200));
fs.writeFileSync(f, String(Number(fs.readFileSync(f, "utf8")) - 1));
console.log("# pass 1\\n# fail 0");
`,
  );
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "init");
  return project;
};

// Un foglio di stile nel progetto rende il task "con interfaccia": la QA visuale prende il turno.
const newTask = async ({ ui = false } = {}) => {
  const project = newProject({ ui });
  const uiFiles = ui;
  const task = await call({ op: "create", project, title: "prova pesante", team: "dev", development: "approfondito" }, 120_000);
  const t = daemon.tasks.get(task.id);
  t.advisor = null;
  const briefs = [];
  const agents = [];
  for (const name of new Set(roles.get(task.id))) {
    const agent = connect();
    clients.push(agent);
    agents.push(agent);
    agent.on("message", async (_topic, payload) => {
      const m = JSON.parse(payload);
      if (m.type !== "assign") return;
      briefs.push({ role: name, text: m.text });
      const [, step, type] = /passo "(\w+)" \((\w+)\)/.exec(m.text);
      const result = { assignmentId: m.assignmentId, verdict: VERDICT[type], summary: `ok ${step}`, models: [type === "review" || type === "gate" ? "b" : "a"] };
      if (step === "plan" && type === "work") { const sk = t.steps.frontend ? ["frontend"] : []; Object.assign(result, { ...(sk.length ? { skip: sk } : { frontend: "app" }), paths: ["src/"], tests: playbookProofs(t.playbook, sk) }); }
      // Il foglio di stile dichiarato rende il task "con interfaccia": la QA visuale è applicabile.
      if (uiFiles && type === "work") result.files = ["src/app.css"];
      await request(agent, { op: "submit", taskId: task.id, role: name, result }, 30_000).catch(() => {});
    });
    await agent.subscribeAsync(T.inbox(`${task.id}.${name}`), { qos: 1 });
    live.set(`${task.id}.${name}`, agent);
    await agent.send(T.presence(`${task.id}.${name}`), { online: true }, { retain: true });
  }
  return { project, task, t, briefs };
};

after(async () => {
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("due task sulla suite: mai due prove insieme, attesa nel log e fuori dalla durata", { timeout: 180_000 }, async () => {
  // Le due baseline sono lo stesso semaforo: senza turno libero aspettano entrambe.
  // Lock di un processo vivo (noi) tenuto prima delle due create: entrambe le baseline aspettano,
  // così l'attesa è certa e non dipende dai tempi di avvio.
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const owner = { version: 1, pid: process.pid, token: "esterno", taskId: "esterno", step: null, kind: "suite", at: new Date().toISOString() };
  fs.writeFileSync(lockFile, JSON.stringify(owner) + "\n", { mode: 0o600 });
  // Le due create si fermano alla baseline, in coda sul semaforo.
  const creating = Promise.all([newTask(), newTask()]);
  await waitFor(() => logs.filter((l) => /in attesa del turno: baseline/.test(l)).length >= 1);
  assert.equal(runs(), 0, "col turno occupato nessuna suite parte");
  assert.equal(fs.readFileSync(lockFile, "utf8"), JSON.stringify(owner) + "\n", "lock del proprietario vivo non rubato");
  fs.unlinkSync(lockFile);
  const [one, two] = await creating;
  // Le suite dei task vengono dopo i controlli (una per commit): si aspettano entrambe.
  await waitFor(() => [one, two].every(({ t }) => t.tests?.commit), 120_000);
  const marks = fs.readFileSync(COUNTER, "utf8").split("").map(Number);
  assert.equal(Math.max(...marks), 1, `mai due suite insieme: ${marks.join(",")}`);
  // L'attesa è dichiarata: nel log del motore e nella history del task (diario).
  const waits = [...daemon.tasks.values()].flatMap((t) => (t.history ?? []).filter((h) => h.type === "heavy_wait"));
  assert.ok(waits.length >= 1, "attesa registrata nella history");
  for (const w of waits) {
    assert.match(w.text, /^in attesa del turno: (suite|baseline|stability|parità|QA visuale)$/);
  }
  assert.ok(logs.some((l) => /in attesa del turno: baseline/.test(l)), "attesa scritta nel log del motore");
  assert.equal(visualCalls, 0, "task senza interfaccia: la QA visuale non prende il turno");
  for (const { project, t } of [one, two]) {
    assert.ok(t.tests?.durationMs >= 0);
    assert.ok(t.tests.durationMs < 5_000, `durata ${t.tests.durationMs} ms: l'attesa non entra nel conteggio`);
    assert.equal(t.tests.status, "passed");
    // Dopo la suite il task riprende a lavorare: il turno è stato restituito, non trattenuto.
    assert.ok(t.history.filter((h) => h.type === "assign").length >= 2, "il task è andato avanti dopo la suite");
    assert.ok(fs.existsSync(path.join(project, ".yano", "tests", `${t.tests.commit}.json`)));
  }
});

const runs = () => (fs.existsSync(COUNTER) ? fs.readFileSync(COUNTER, "utf8").length : 0);

test("QA visuale: prende lo stesso turno della suite, mai insieme", { timeout: 180_000 }, async () => {
  const holder = JSON.stringify({ version: 1, pid: process.pid, token: "esterno", taskId: "esterno", step: null, kind: "suite", at: new Date().toISOString() }) + "\n";
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, holder, { mode: 0o600 });
  // Task con foglio di stile: la QA visuale è applicabile e deve passare dal semaforo.
  const creating = newTask({ ui: true });
  await waitFor(() => logs.some((l) => /\[t\d+\] in attesa del turno: baseline/.test(l)));
  fs.unlinkSync(lockFile);
  const one = await creating;
  await waitFor(() => visualCalls >= 1, 120_000);
  assert.ok(visualKinds.includes("visual"), `la QA gira col lock in mano: ${visualKinds}`);
  const marks = fs.readFileSync(COUNTER, "utf8").split("").map(Number);
  assert.equal(Math.max(...marks), 1, `suite e QA mai insieme: ${marks.join(",")}`);
  await waitFor(() => (one.t.history ?? []).some((h) => h.kind === "visual"), 120_000);
  assert.equal(fs.existsSync(lockFile), false, "turno restituito dopo la QA");
});

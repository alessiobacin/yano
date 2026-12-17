// L'operazione `modelTask` nel motore vero (MQTT su una porta effimera scelta dal sistema, così più task possono girare insieme).
// La lista dei modelli e la sonda sono finte: qui conta che il cambio tocchi solo lo snapshot del
// task, che il rilancio sia differito al dispatch e che il marker si consumi una volta sola.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { freePort } from "./ports.mjs";

const PORT = await freePort();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-model-task-"));
// Il motore parla sulla radice "yano": qui non siamo in un container di team.
delete process.env.YANO_TOPICS;
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
// Scansione finta: nessuno strumento reale (gitleaks/semgrep/osv) sui progetti finti.
const FIX = fileURLToPath(new URL("fixtures/scan/", import.meta.url));
process.env.YANO_SCAN_TOOLS = path.join(FIX, "tools.json");
process.env.YANO_SCAN_FAKE = path.join(FIX, "cases", "clean");

const KIMI = "group:kimi-k3.1-pro";
const MUSE = "opencode-go:muse-spark-1.3-contributor";
const DEEP = "opencode-go:deepseek-v4.1-flash";
const SERVED = [KIMI, MUSE, DEEP, "group:altro-controllore"];

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${PORT}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const { loadPlaybook, HOME, teamDir } = await import("../src/config.mjs");
const engine = await import("../src/engine.mjs");
const real = await import("../src/herdr.mjs");

after(() => new Promise((r) => aedes.close(r)));

const spawned = [];
const closed = [];
const opened = [];
const fail = new Set();
const down = new Set(["group:altro-controllore"]);
let listDown = false;
const herdr = {
  agentCommand: (spec) => {
    if (fail.has(spec.id)) throw new Error("herdr non risponde");
    spawned.push({ id: spec.id, role: spec.role, step: spec.step, model: spec.spec?.model });
    return real.agentCommand(spec);
  },
  launchScript: real.launchScript,
  openTab: ({ tab, script }) => {
    opened.push(script);
    return { tab, workspace: "w" };
  },
  closeTab: (tab) => closed.push(tab),
  alert: () => {},
  panes: () => [],
  reportAgent: () => {},
};
const ok = async () => ({ ok: true });
const health = {
  checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {},
  listModels: async () => {
    if (listDown) throw new Error("modelli non rispondono");
    return SERVED;
  },
  probeModel: async (model) => ({ ok: !down.has(model) }),
};

const project = fs.mkdtempSync(path.join(tmp, "progetto-"));
const tasksDir = path.join(HOME, "tasks");
fs.mkdirSync(tasksDir, { recursive: true });
fs.mkdirSync(path.join(HOME, "run"), { recursive: true });

// Il caso t59: storia con muse e deepseek, controlli congelati su muse.
const t59 = engine.createTask(loadPlaybook("feature"), { id: "t59", title: "x", description: "y", team: "dev", worktree: project, port: 3100 }).task;
t59.assignments = { reviewer: { id: "t59-7", role: "reviewer", step: "backend", kind: "review" } };
t59.tabs = { reviewer: { step: "backend", tab: "w:t59 reviewer" } };
t59.models = { agents: { cto: KIMI, reviewer: MUSE, qa: MUSE, security: MUSE, backend: DEEP, frontend: DEEP }, advisor: null, manager: KIMI, levels: { manager: KIMI, workers: [MUSE, DEEP], advisor: KIMI } };
for (const id of Object.keys(t59.steps)) {
  t59.steps[id].status = "pending";
  t59.steps[id].authorModels = [];
  t59.steps[id].advisorModels = [];
}
t59.steps.plan.status = "done";
t59.steps.plan.authorModels = [DEEP];
t59.steps.backend.status = "blocked";
t59.steps.backend.authorModels = [MUSE, DEEP];
t59.steps.backend.summary = "consegnato";
t59.steps.backend.files = ["src/a.mjs"];
t59.steps.backend.blockReason = `controllo non indipendente: chi controlla ha usato [${MUSE}], chi ha lavorato [${MUSE}, ${DEEP}]. Cambia modello con "yano model set" e poi riprendi il task.`;
t59.steps.frontend.status = "done";
t59.steps.frontend.authorModels = [DEEP];
t59.steps.merge.authorModels = [MUSE];

// Un ruolo occupato su un altro passo: il marker non si consuma e l'incarico sano resta.
const t60 = structuredClone(t59);
t60.id = "t60";
t60.assignments = { reviewer: { id: "t60-1", role: "reviewer", step: "frontend", kind: "review" } };
t60.tabs = { reviewer: { step: "frontend", tab: "w:t60 reviewer", assignment: "t60-1" } };
t60.pendingModels = { reviewer: { model: KIMI, step: "backend", at: new Date().toISOString(), by: "coordinatore" } };

// Rilancio che fallisce: snapshot e marker restano su file.
const t61 = structuredClone(t59);
t61.id = "t61";
t61.assignments = { reviewer: { id: "t61-1", role: "reviewer", step: "backend", kind: "review" } };
t61.tabs = { reviewer: { step: "backend", tab: "w:t61 reviewer" } };
// Lo snapshot è già cambiato: è il rilancio a non riuscire.
t61.models.agents.reviewer = KIMI;
t61.pendingModels = { reviewer: { model: KIMI, step: "backend", at: new Date().toISOString(), by: "coordinatore" } };

// Review automatica: t62 ha un'alternativa sana, t63 ricade sul configurato quando non ce n'è.
const t62 = structuredClone(t59);
t62.id = "t62";
t62.assignments = { reviewer: { id: "t62-1", role: "reviewer", step: "backend", kind: "review" } };
t62.tabs = {};
const t63 = structuredClone(t62);
t63.id = "t63";
t63.assignments = { reviewer: { id: "t63-1", role: "reviewer", step: "backend", kind: "review" } };
t63.steps.backend.authorModels = [MUSE, DEEP, KIMI, "group:altro-controllore"];
// Anche chi parte su richiesta deve scegliere il modello prima di aprire il processo.
const t64 = structuredClone(t59);
t64.id = "t64";
t64.onDemand = true;
t64.assignments = {};
t64.tabs = {};
t64.models.agents.reviewer = KIMI;
t64.steps.backend.authorModels = [KIMI, MUSE];
t64.steps.backend.blockedPhase = "review";
t64.steps.backend.blockReason = "review da ripetere";
// Il modello dell'advisor non può diventare quello del revisore.
const t65 = structuredClone(t62);
t65.id = "t65";
t65.assignments = { reviewer: { id: "t65-1", role: "reviewer", step: "backend", kind: "review" } };
t65.models.agents.reviewer = MUSE;
t65.steps.backend.authorModels = [MUSE];
t65.steps.backend.advisorModels = [KIMI];
// Lista modelli giù: niente fallback sulla stessa famiglia.
const t66 = structuredClone(t62);
t66.id = "t66";
t66.assignments = { reviewer: { id: "t66-1", role: "reviewer", step: "backend", kind: "review" } };
t66.models.agents.reviewer = MUSE;
t66.steps.backend.authorModels = [MUSE];

for (const task of [t59, t60, t61, t62, t63, t64, t65, t66]) fs.writeFileSync(path.join(tasksDir, `${task.id}.json`), JSON.stringify(task, null, 2) + "\n");
const levelsFile = path.join(HOME, "levels.json");
fs.writeFileSync(levelsFile, JSON.stringify({ version: 1, orchestrator: KIMI, manager: KIMI, workers: [MUSE, DEEP], advisor: KIMI }, null, 2) + "\n");
const teamFile = path.join(teamDir("dev"), "team.json");
const teamBytes = fs.readFileSync(teamFile, "utf8");
const levelsBytes = fs.readFileSync(levelsFile, "utf8");

const daemon = startDaemon({ boxed: () => false, herdr, health, log: () => {}, graceMs: 0, tickMs: 0, tests: { sandbox: false } });
const client = connect();
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 150));
after(() => { client.end(true); server.close(); });
const call = async (msg) => {
  const r = await request(client, msg, 20_000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const saved = (id) => JSON.parse(fs.readFileSync(path.join(tasksDir, `${id}.json`), "utf8"));
const present = async (id) => {
  await client.publish(T.presence(id), JSON.stringify({ online: true }), { retain: true, qos: 1 });
  await new Promise((r) => setTimeout(r, 300));
};

after(() => daemon.stop());

test("rapporto: autori storici, controlli congelati e conflitto, senza toccare processi", async () => {
  const before = spawned.length;
  const r = await call({ op: "modelTask", taskId: "t59" });
  assert.equal(r.taskId, "t59");
  assert.equal(r.frozen, true);
  assert.deepEqual(r.authors.map((a) => a.model).sort(), [MUSE, DEEP].sort());
  const qa = r.controls.find((c) => c.role === "qa");
  assert.equal(qa.kind, "gate");
  assert.deepEqual(qa.checks, ["backend", "frontend"]);
  assert.deepEqual(qa.conflicts, [MUSE]);
  assert.deepEqual(r.candidates.map((c) => c.model), [KIMI, "group:altro-controllore"]);
  assert.equal(r.independent, false);
  assert.equal(spawned.length, before, "il rapporto non rilancia niente");
});

test("cambio: solo lo snapshot del task, un marker e il diario; levels e team identici", async () => {
  const before = spawned.length;
  const r = await call({ op: "modelTask", taskId: "t59", role: "reviewer", model: KIMI, by: "coordinatore" });
  assert.deepEqual(r.changed, ["reviewer"]);
  assert.deepEqual(r.restart, [{ role: "reviewer", step: "backend" }]);
  assert.equal(spawned.length, before, "nessun rilancio nell'operazione");
  const t = saved("t59");
  assert.equal(t.models.agents.reviewer, KIMI);
  assert.equal(t.models.agents.qa, MUSE, "gli altri controlli restano");
  assert.equal(t.models.agents.backend, DEEP);
  assert.deepEqual(t.pendingModels.reviewer, { model: KIMI, step: "backend", at: t.pendingModels.reviewer.at, by: "coordinatore" });
  assert.ok(t.history.some((h) => h.type === "models" && h.role === "reviewer"));
  assert.equal(fs.readFileSync(levelsFile, "utf8"), levelsBytes, "levels.json non si tocca");
  assert.equal(fs.readFileSync(teamFile, "utf8"), teamBytes, "team.json non si tocca");
  assert.equal(t.steps.backend.authorModels.length, 2, "la storia degli autori non si riscrive");

  // Modello non disponibile e config non valida: nessun file scritto.
  await assert.rejects(() => call({ op: "modelTask", taskId: "t59", role: "qa", model: "non-esiste" }), /modello non disponibile: non-esiste/);
  await assert.rejects(() => call({ op: "modelTask", taskId: "t59", role: "frontend", model: KIMI }), /ruolo non di controllo: frontend/);
  assert.equal(saved("t59").models.agents.qa, MUSE);
});

test("retry: riparte dal controllo e il dispatch consuma il marker con una sola riapertura", async () => {
  const before = spawned.length;
  await call({ op: "retry", taskId: "t59" });
  const t = saved("t59");
  assert.ok(["review_queued", "reviewing"].includes(t.steps.backend.status));
  assert.equal(t.steps.backend.summary, "consegnato");
  assert.equal(t.steps.backend.blockReason, undefined);
  assert.deepEqual(t.steps.backend.authorModels, [MUSE, DEEP]);
  assert.equal(t.pendingModels, undefined, "il marker si consuma al primo dispatch");
  assert.equal(spawned.length, before + 1, "una sola riapertura");
  const spawn = spawned.at(-1);
  assert.equal(spawn.id, "t59.reviewer");
  assert.equal(spawn.step, "backend", "la sessione resta quella del passo");
  assert.equal(spawn.model, KIMI);
  const script = fs.readFileSync(opened.at(-1), "utf8");
  assert.match(script, /'--model' 'group:kimi-k3\.1-pro'/);
  assert.match(script, new RegExp(`'--session-id' 'yano-t59-reviewer-${t.assignments.reviewer.id}'`));
  assert.match(script, /'--no-context-files'/, "il revisore non carica file di contesto dalla worktree");
  assert.match(script, /'--no-skills'/);
  assert.doesNotMatch(script, /-idle/);

  // Presenza successiva: nessun marker, quindi nessun nuovo rilancio forzato dal marker.
  await present("t59.reviewer");
  assert.equal(saved("t59").pendingModels, undefined);
});

test("ruolo occupato su un altro passo: marker conservato e nessun incarico interrotto", async () => {
  await present("t60.reviewer");
  const t = saved("t60");
  assert.equal(t.pendingModels.reviewer.step, "backend", "il marker resta pendente");
  assert.equal(t.assignments.reviewer.step, "frontend", "l'incarico sano non si tocca");
  assert.ok(!spawned.some((s) => s.id === "t60.reviewer"), "la tab del passo in corso non si riapre");
});

test("rilancio fallito: snapshot e marker restano su file", async () => {
  fail.add("t61.reviewer");
  await present("t61.reviewer");
  const t = saved("t61");
  assert.equal(t.pendingModels.reviewer.step, "backend");
  assert.equal(t.models.agents.reviewer, KIMI);
  assert.equal(t.assignments.reviewer.step, "backend");
});

test("review: sceglie un worker sano di famiglia diversa e registra la scelta", async () => {
  await present("t62.reviewer");
  const t = saved("t62");
  assert.equal(t.assignments.reviewer.reviewer.model, KIMI);
  assert.equal(t.assignments.reviewer.reviewer.family, "moonshot");
  assert.equal(t.assignments.reviewer.reviewer.fallback, false);
  assert.equal(spawned.filter((s) => s.id === "t62.reviewer").at(-1).model, KIMI);
});

test("review onDemand: selezione prima del primo avvio", async () => {
  const before = spawned.length;
  await call({ op: "retry", taskId: "t64" });
  const t = saved("t64");
  assert.equal(t.models.agents.reviewer, DEEP);
  assert.equal(spawned.slice(before).find((s) => s.id === "t64.reviewer")?.model, DEEP);
});

test("review: senza famiglie diverse sane conserva il configurato e dichiara il fallback", async () => {
  await present("t63.reviewer");
  const t = saved("t63");
  assert.equal(t.assignments.reviewer.reviewer.model, MUSE);
  assert.equal(t.assignments.reviewer.reviewer.fallback, true);
  assert.equal(t.assignments.reviewer.reviewer.reason, "no-healthy-different-family");
  assert.equal(spawned.filter((s) => s.id === "t63.reviewer").at(-1).model, MUSE);
});

test("review: il modello dell'advisor del passo non viene scelto come revisore", async () => {
  await present("t65.reviewer");
  const t = saved("t65");
  assert.equal(t.assignments.reviewer.reviewer.model, DEEP);
  assert.equal(t.assignments.reviewer.reviewer.reason, "selected-different-family");
  assert.equal(spawned.filter((s) => s.id === "t65.reviewer").at(-1).model, DEEP);
});

test("review: lista modelli non disponibile non apre il fallback sulla stessa famiglia", async () => {
  listDown = true;
  try {
    await present("t66.reviewer");
  } finally {
    listDown = false;
  }
  const t = saved("t66");
  assert.equal(t.assignments.reviewer.reviewer.model, MUSE);
  assert.equal(t.assignments.reviewer.reviewer.fallback, false);
  assert.equal(t.assignments.reviewer.reviewer.reason, "model-list-unavailable");
});

// Sonda QA end-to-end (t95): motore vero, MQTT vero su porta effimera, Herdr/LLM finti.
// Verifica dal di fuori i criteri: scelta del revisore, contesto per assignment, brief pulito.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { spawnSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-qa-t95-"));
delete process.env.YANO_TOPICS;
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
process.env.YANO_SCAN_TOOLS = "../../test/fixtures/scan/tools.json";
process.env.YANO_SCAN_FAKE = "../../test/fixtures/scan/cases/clean";

const KIMI = "group:kimi-k3.1-pro";
const MUSE = "opencode-go:muse-spark-1.3-contributor";
const DEEP = "opencode-go:deepseek-v4.1-flash";
const SERVED = [KIMI, MUSE, DEEP, "group:altro-controllore"];

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../../src/daemon.mjs");
const { connect, request, T } = await import("../../src/bus.mjs");
const { loadPlaybook, HOME, teamDir } = await import("../../src/config.mjs");
const engine = await import("../../src/engine.mjs");
const real = await import("../../src/herdr.mjs");

const spawned = [];
const down = new Set(["group:altro-controllore"]);
const herdr = {
  agentCommand: (spec) => { spawned.push({ id: spec.id, role: spec.role, step: spec.step, model: spec.spec?.model }); return real.agentCommand(spec); },
  launchScript: real.launchScript,
  openTab: (o) => { if (o?.script) { const f = o.script.startsWith("/") ? o.script : path.join(HOME, "run", o.script); fs.writeFileSync(path.join(tmp, "script-" + path.basename(f)), fs.existsSync(f) ? fs.readFileSync(f, "utf8") : o.script); } return { tab: `w:${spawned.length}`, workspace: "w" }; },
  closeTab: () => {}, alert: () => {}, panes: () => [], reportAgent: () => {},
};
const ok = async () => ({ ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {}, listModels: async () => SERVED, probeModel: async (m) => ({ ok: !down.has(m) }) };

const project = fs.mkdtempSync(path.join(tmp, "progetto-"));
// Il pacchetto di revisione si legge da git: senza un repo vero il diff non esiste e il criterio 3
// non si potrebbe provare. Base + una modifica non committata, come un passo appena consegnato.
const sh = (args) => { const r = spawnSync("git", args, { cwd: project, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`); return r.stdout; };
sh(["init", "-q", "-b", "main"]);
sh(["config", "user.email", "qa@example.com"]);
sh(["config", "user.name", "qa"]);
fs.writeFileSync(path.join(project, "app.js"), "export const a = 1;\n");
sh(["add", "-A"]); sh(["commit", "-qm", "base"]);
fs.writeFileSync(path.join(project, "app.js"), "export const a = 2;\n");
fs.writeFileSync(path.join(project, "nuovo.js"), "export const b = 3;\n");
const tasksDir = path.join(HOME, "tasks");
fs.mkdirSync(tasksDir, { recursive: true });
fs.mkdirSync(path.join(HOME, "run"), { recursive: true });

const mk = (id, reviewerModel, authors) => {
  const t = engine.createTask(loadPlaybook("feature"), { id, title: "x", description: "y", team: "dev", worktree: project, root: project, base: "main", port: 3100 }).task;
  t.assignments = { reviewer: { id: `${id}-1`, role: "reviewer", step: "backend", kind: "review" } };
  t.tabs = {};
  t.models = { agents: { cto: KIMI, reviewer: reviewerModel, qa: MUSE, security: MUSE, backend: DEEP, frontend: DEEP }, advisor: null, manager: KIMI, levels: { manager: KIMI, workers: [MUSE, DEEP], advisor: KIMI } };
  for (const k of Object.keys(t.steps)) { t.steps[k].status = "pending"; t.steps[k].authorModels = []; }
  t.paths = [];  // dichiarazione presente: altrimenti il gate dei percorsi ferma il task
  t.steps.plan.status = "done";
  t.steps.plan.authorModels = [DEEP];
  t.steps.backend.status = "blocked";
  t.steps.backend.authorModels = authors;
  t.steps.backend.blockedPhase = "review";
  t.steps.backend.blockReason = "review da ripetere";
  return t;
};
// t1: autori della stessa famiglia del configurato => deve ruotare. t2: nessuna alternativa => fallback.
const t1 = mk("tq1", MUSE, [MUSE, DEEP]);
const t2 = mk("tq2", MUSE, [MUSE, DEEP, KIMI, "group:altro-controllore"]);
for (const t of [t1, t2]) fs.writeFileSync(path.join(tasksDir, `${t.id}.json`), JSON.stringify(t, null, 2) + "\n");
fs.writeFileSync(path.join(HOME, "levels.json"), JSON.stringify({ version: 1, orchestrator: KIMI, manager: KIMI, workers: [MUSE, DEEP], advisor: KIMI }, null, 2) + "\n");
// Il team dev vero (agenti e prompt servono al lancio): si legge, non si scrive.
// Il primo dovere della sonda: lasciare team.json esattamente come l'ha trovato, anche se muore prima.
const teamFile = path.join(teamDir("dev"), "team.json");
const teamBytes = fs.readFileSync(teamFile, "utf8");
const restoreTeam = () => { try { fs.writeFileSync(teamFile, teamBytes); } catch { /* niente da fare */ } };
process.on("exit", restoreTeam);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { restoreTeam(); process.exit(1); });

const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr, health, log: (m) => process.env.QA_DEBUG ? console.error("[d]", m) : {}, graceMs: 0, tickMs: 0 });
const client = connect();
const call = async (msg) => { const r = await request(client, msg, 20_000); if (!r.ok) { console.error("RISPOSTA", JSON.stringify(r)); throw new Error(String(r.error)); } return r.data; };
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 150));

const saved = (id) => JSON.parse(fs.readFileSync(path.join(tasksDir, `${id}.json`), "utf8"));
const out = [];
const check = (name, fn) => { try { fn(); out.push(`ok   ${name}`); } catch (e) { out.push(`FAIL ${name}: ${e.message}`); process.exitCode = 1; } };

// L'incarico al revisore arriva solo con la presenza online: si ascolta la sua inbox.
const inbox = [];
client.on("message", (topic, payload) => { if (process.env.QA_DEBUG) console.error("[msg]", topic, String(payload).slice(0, 80)); if (/\/inbox$/.test(topic)) { try { inbox.push({ topic, msg: JSON.parse(payload) }); } catch {} } });
// L'incarico al revisore viaggia sulla sua inbox: la sonda ascolta come farebbe la sessione pi.
const present = async (id) => {
  client.subscribe(T.inbox(id), { qos: 1 });
  client.subscribe(T.inbox(id, "yano/teams/dev"), { qos: 1 });
  // La sessione pi si registra sul broker prima dell'incarico: senza questo la consegna non parte.
  // Il primo battito riapre la tab, i successivi consegnano: si batte finché l'incarico non arriva.
  for (let i = 0; i < 6 && !inbox.some((m) => m.topic.includes(id)); i++) {
    await client.publish(T.presence(id), JSON.stringify({ online: true }), { retain: true, qos: 1 });
    await new Promise((r) => setTimeout(r, 600));
  }
};

try {
  await call({ op: "retry", taskId: "tq1" });
  const s1 = saved("tq1");
  check("criterio 1 e2e: il revisore effettivo è di famiglia diversa dagli autori", () => {
    // Configurato muse = famiglia di un autore, quindi ruota; deepseek e kimi sono entrambi autori o
    // no: l'unico sano con famiglia libera è kimi (moonshot).
    assert.equal(s1.assignments.reviewer.reviewer.family, "moonshot");
    assert.equal(s1.assignments.reviewer.reviewer.fallback, false);
    assert.equal(s1.assignments.reviewer.reviewer.reason, "selected-different-family");
    assert.equal(s1.models.agents.reviewer, KIMI);
    assert.equal(spawned.find((s) => s.id === "tq1.reviewer")?.model, KIMI, "il processo parte col modello scelto");
  });
  check("criterio 1 e2e: la scelta è registrata con motivo, non solo applicata", () => {
    assert.deepEqual(s1.assignments.reviewer.reviewer.authorFamilies, ["deepseek", "muse"]);
    assert.equal(s1.assignments.reviewer.reviewer.assignmentId, s1.assignments.reviewer.id);
  });

  // Criterio 2 e 3 e2e: l'incarico vero consegnato al processo.
  await present("tq1.reviewer");
  check("criterio 2 e2e: la sessione del processo è quella dell'assignment, non del passo", () => {
    const script = fs.readFileSync(path.join(tmp, "script-tq1.reviewer.sh"), "utf8");
    assert.match(script, new RegExp(`--session-id' 'yano-tq1-reviewer-${s1.assignments.reviewer.id}'`));
    assert.doesNotMatch(script, /yano-tq1-reviewer-backend/);
  });
  check("criterio 3 e2e: al revisore arriva brief, diff e prove senza memoria né summary dell'autore", () => {
    const text = inbox.find((m) => m.msg.assignmentId === s1.assignments.reviewer.id)?.msg.text ?? "";
    if (process.env.QA_DEBUG) console.error("BRIEF>> inbox=" + JSON.stringify(inbox.map((m) => [m.topic, m.msg.type, m.msg.assignmentId])) + "\n" + text.slice(0, 2000));
    assert.ok(text.includes("Diff:"), "manca il diff");
    assert.ok(text.includes("File toccati"), "mancano i file toccati");
    assert.ok(!/^## Memoria/m.test(text), "contiene la memoria");
    assert.ok(!text.includes('Risultato di "'), "contiene il risultato del passo autore");
  });

  await call({ op: "retry", taskId: "tq2" });
  await present("tq2.reviewer");
  const s2 = saved("tq2");
  check("criterio 4 e2e: senza alternativa sana resta il configurato, flusso non bloccato", () => {
    assert.equal(s2.assignments.reviewer.reviewer.model, MUSE);
    assert.equal(s2.assignments.reviewer.reviewer.fallback, true);
    assert.equal(s2.assignments.reviewer.reviewer.reason, "no-healthy-different-family");
    assert.equal(spawned.find((s) => s.id === "tq2.reviewer")?.model, MUSE, "il processo parte col configurato, non si ferma");
    assert.ok(["review_queued", "reviewing"].includes(s2.steps.backend.status), `il passo avanza, non si blocca (${s2.steps.backend.status})`);
  });
} finally {
  client.end(true);
  check("nessuna scrittura su team.json", () => assert.equal(fs.readFileSync(teamFile, "utf8"), teamBytes));
  await daemon.stop();
  await new Promise((r) => aedes.close(r));
  server.close();
}
console.log(out.join("\n"));
console.log(process.exitCode ? "ESITO: FAIL" : "ESITO: PASS");

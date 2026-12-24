// Daemon limits (t140-B): tick blocca su tetto e notifica una volta per livello;
// limitsGrant/limitsAnswer sono host-only (fuori TEAM_OPS), `by` viene sempre
// sovrascritto dal daemon, e gli errori engine non mutano il task su disco.
// MQTT e daemon veri; broker, herdr e health finti; HOME temporaneo.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-daemon-limits-"));
// Repo tmp per i task seedati: createWorktree scrive branch nel bare comune;
// sul worktree vero del task (bare in /work/repos, refs/heads/yano 2755 di node)
// l'agente non può creare yano/* -> split/postpone falliscono per permessi.
const { execFileSync: _exec } = await import("node:child_process");
const projectRoot = path.join(tmp, "proj");
fs.mkdirSync(projectRoot);
const _g = (...a) => _exec("git", a, { cwd: projectRoot, encoding: "utf8" });
_g("init", "-b", "main"); _g("config", "user.email", "t@t"); _g("config", "user.name", "t");
fs.writeFileSync(path.join(projectRoot, "a.txt"), "a\n"); _g("add", "-A"); _g("commit", "-m", "init");
process.env.YANO_HOME = path.join(tmp, "home");
delete process.env.YANO_TOPICS;
process.env.YANO_WORK = path.join(tmp, "work");
fs.mkdirSync(process.env.YANO_HOME, { recursive: true });
const config = JSON.parse(fs.readFileSync(path.join(root, "config", "limits.json"), "utf8"));
fs.writeFileSync(path.join(process.env.YANO_HOME, "limits.json"), JSON.stringify(config));

// Repo git tmp dedicato per split/postpone (t208): createWorktree scrive refs nel
// bare del progetto; sul bare reale /work/repos (2755 node:agents) è negato e i
// test split/postpone tornerebbero rossi per permessi bare, non per codice.
// Il fixture sta dentro `tmp`, quindi after() lo ripulisce come il resto.
const repoTmp = fs.mkdtempSync(path.join(tmp, "repo-"));
{
  const gitTmp = (...a) => execFileSync("git", a, { cwd: repoTmp, stdio: "ignore" });
  gitTmp("init", "-q", "-b", "main");
  gitTmp("config", "user.name", "yano-test");
  gitTmp("config", "user.email", "yano-test@localhost");
  fs.writeFileSync(path.join(repoTmp, "README"), "fixture daemon-limits\n");
  gitTmp("add", "README");
  gitTmp("commit", "-q", "-m", "init");
}

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T, teamTopics } = await import("../src/bus.mjs");
const engine = await import("../src/engine.mjs");
const real = await import("../src/herdr.mjs");
const envApi = await import("../src/env.mjs");

const raises = [];
const notifier = { raise: async (key, text) => { raises.push({ key, text }); }, clear: () => {}, keepOnly: () => {}, flush: () => {} };
const fakeHerdr = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: () => ({ tab: "w:1" }), closeTab: () => {}, alert: () => {}, ensureWorkspaces: () => {}, panes: () => [] };
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
const daemon = startDaemon({
  tests: { sandbox: false }, boxed: () => false, herdr: fakeHerdr, health,
  deliver: async () => {}, log: () => {}, graceMs: 0, tickMs: 0, notifier,
  watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 0, maxRestarts: 0 },
});

const clients = [];
const newClient = async () => {
  const c = connect({ reconnectPeriod: 0 });
  clients.push(c);
  await new Promise((r) => c.once("connect", r));
  return c;
};
const client = await newClient();
await new Promise((r) => setTimeout(r, 100));

const call = async (msg) => request(client, { ...msg }, 10_000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Task seedato nella mappa viva del daemon (come lo creerebbe engine al boot).
const playbook = {
  id: "limits-prova", title: "Prova daemon limits",
  steps: [{ id: "backend", role: "backend", needs: [] }],
};
function seedTask(id) {
  const { task } = engine.createTask(structuredClone(playbook), { id, project: projectRoot, team: "dev", title: "Prova" });
  task.title = "Prova daemon limits";
  daemon.tasks.set(id, task);
  return task;
}
const readDisk = (id) => JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, "tasks", `${id}.json`), "utf8"));
const blockedWithUsage = (task, input, grants = 0) => {
  const a = task.assignments.backend;
  assert.ok(a, "serve un incarico backend attivo");
  // t193-B: level viene da stepExtra (primitiva). La fixture storica derivava
  // il livello dall'usage sopratetto; qui grants = giri già concessi.
  if (grants > 0) { task.stepExtra ??= {}; task.stepExtra.backend = grants; }
  const r = engine.submit(task, "backend", { assignmentId: a.id, verdict: "stalled", summary: "ancora al lavoro", usage: { input }, blockedKind: "cap" });
  assert.equal(r.ok, true, JSON.stringify(r));
};

// Successori di prova (yano/t90NN-followup-*): un run interrotto (timeout, kill) non
// esegue after() e il rerun fallirebbe con "branch già esistente". Si puliscono anche
// prima di partire, per pattern e non per elenco di id. Repo: il fixture tmp
// dedicato (repoTmp), mai il bare reale del worktree di progetto.
async function cleanFollowups() {
  const git = (...a) => { try { return execFileSync("git", a, { cwd: repoTmp, stdio: ["ignore", "pipe", "ignore"] }).toString(); } catch { return ""; } };
  for (const b of git("branch", "--list", "yano/t90*-followup-*", "--format=%(refname:short)").split("\n").map((x) => x.trim()).filter(Boolean)) {
    git("worktree", "remove", "--force", path.join(repoTmp, ".yano", "worktrees", b.replace(/^yano\//, "")));
  }
  git("worktree", "prune");
  for (const b of git("branch", "--list", "yano/t90*-followup-*", "--format=%(refname:short)").split("\n").map((x) => x.trim()).filter(Boolean)) git("branch", "-D", b);
}
await cleanFollowups();

after(async () => {
  await daemon.stop();
  for (const c of clients) c.end(true);
  await new Promise((r) => server.close(r));
  aedes.close();
  // I successori split/postpone creano worktree veri nel repo di questo worktree
  // di progetto: senza pulizia il rerun fallisce per branch già esistente.
  await cleanFollowups();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("consumptionTick oltre il tetto L0: blocco limits L1, una notifica, tick idempotente", async () => {
  const task = seedTask("t9001");
  blockedWithUsage(task, 8_500_000); // oltre L0 stepTokens (8M), sotto L1 (12M)
  raises.length = 0;
  daemon.consumptionTick();
  const step = task.steps.backend;
  assert.equal(step.blockedBy?.kind, "limits");
  assert.equal(task.pending?.kind, "limits");
  assert.equal(task.pending?.level, 1);
  assert.equal(task.status, "waiting_decision");
  const mine = raises.filter((r) => r.key.includes("limits:"));
  assert.equal(mine.length, 1, JSON.stringify(raises));
  assert.match(mine[0].text, /L1|livello 1/i);
  daemon.consumptionTick();
  assert.equal(raises.filter((r) => r.key.includes("limits:")).length, 1, "secondo tick: nessuna notifica nuova per lo stesso livello");
});

test("openLimits: primitiva rifiuta (step fuori playbook) -> blockedBy cap intatto, nessun pending, nessuna notifica", async () => {
  const task = seedTask("t9030");
  // Step orfano: presente in task.steps ma assente dal playbook -> def=null,
  // la primitiva risponde LIMIT_HOLD_INVALID. Il daemon prima cancellava il
  // cap e su !ok non lo ripristinava: in memoria il passo usciva da HOLD.
  task.steps.orfano = { status: "blocked", usage: { input: 9_000_000 }, blockedBy: { kind: "cap" } };
  raises.length = 0;
  daemon.consumptionTick();
  assert.equal(task.steps.orfano.blockedBy?.kind, "cap", "cap preservato dopo rifiuto primitiva");
  assert.equal((task.limitsPending ?? []).length, 0, "nessun pending limits aperto");
  assert.equal(raises.filter((r) => r.key.includes("limits:")).length, 0, "nessuna notifica limits");
});

test("openLimits: blockedBy limits senza pending -> intatto su gate chiuso e su probe rifiutata", async () => {
  // Regressione review t193-16: per kind=limits lo snapshot era null e il
  // restore assegnava null, distruggendo il blocco in memoria.
  const task = seedTask("t9031");
  const bb = { kind: "limits", level: 1, role: "backend", field: "stepTokens", pending: "lim-fantasma" };
  task.steps.backend = { status: "blocked", usage: { input: 1_000_000 }, blockedBy: structuredClone(bb) };
  raises.length = 0;
  daemon.consumptionTick();
  assert.deepEqual(task.steps.backend.blockedBy, bb, "gate chiuso (usage sotto L0): blockedBy limits intatto");
  assert.equal(raises.filter((r) => r.key.includes("limits:")).length, 0, "gate chiuso: nessuna notifica");
  // Probe rifiutata: step orfano (fuori playbook) gia' blockedBy limits.
  task.steps.orfano = { status: "blocked", usage: { input: 9_000_000 }, blockedBy: structuredClone(bb) };
  daemon.consumptionTick();
  assert.deepEqual(task.steps.orfano.blockedBy, bb, "probe !ok: blockedBy limits intatto");
  assert.equal((task.limitsPending ?? []).length, 0, "nessun pending aperto dai rifiuti");
});

test("limitsGrant a L2: by sempre orchestrator, payload ignorato, ledger su disco", async () => {
  const task = seedTask("t9020");
  blockedWithUsage(task, 13_000_000, 1); // oltre L1 12M, sotto L2 16M: il tick apre L2
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 2);
  const r = await call({ op: "limitsGrant", taskId: "t9020", level: 2, field: "stepTokens", why: "chiude il task", by: "falso" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.grant.by, "orchestrator", "L2: by = orchestrator, payload ignorato");
  assert.equal(r.data.grant.level, 2);
  assert.equal(task.grants.length, 1);
  assert.equal(readDisk("t9020").grants.length, 1, "ledger salvato su disco dopo il successo");
});

test("limitsAnswer grant a L2 rifiutato con LIMIT_ROLE_MISMATCH, senza save", async () => {
  const task = seedTask("t9002");
  blockedWithUsage(task, 13_000_000, 1); // oltre L1 (12M): tick apre L2
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 2);
  const before = readDisk("t9002");
  const r = await call({ op: "limitsAnswer", taskId: "t9002", action: "grant", field: "stepTokens", why: "chiude", by: "falso" });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(r.error, /LIMIT_ROLE_MISMATCH/);
  assert.equal(task.grants, undefined);
  assert.deepEqual(readDisk("t9002"), before, "errore: nessuna scrittura su disco");
});

test("taskId ignoto: TASK_NOT_FOUND per limitsGrant e limitsAnswer", async () => {
  const g = await call({ op: "limitsGrant", taskId: "tinesistente", level: 2, field: "stepTokens", why: "chiude" });
  assert.equal(g.ok, false);
  assert.match(g.error, /TASK_NOT_FOUND/);
  const a = await call({ op: "limitsAnswer", taskId: "tinesistente", action: "grant", field: "stepTokens", why: "chiude" });
  assert.equal(a.ok, false);
  assert.match(a.error, /TASK_NOT_FOUND/);
});

test("un team in container non può eseguire limitsGrant/limitsAnswer", async () => {
  const teamClient = await newClient();
  const ask = async (msg) => {
    const reqId = `team-limits-${Math.random().toString(36).slice(2)}`;
    await teamClient.subscribeAsync(`${teamTopics("dev")}/replies/${reqId}`);
    const answer = new Promise((r) => teamClient.on("message", (t, p) => t.endsWith(`/${reqId}`) && r(JSON.parse(p))));
    await teamClient.send(`${teamTopics("dev")}/engine/inbox`, { ...msg, reqId });
    return answer;
  };
  for (const msg of [
    { op: "limitsGrant", taskId: "t9001", level: 2, field: "stepTokens", why: "chiude" },
    { op: "limitsAnswer", taskId: "t9001", action: "grant", field: "stepTokens", why: "chiude" },
  ]) {
    const r = await ask(msg);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.match(r.error, /cannot run/, JSON.stringify(r));
  }
  await sleep(50);
});

test("limitsAnswer risume a L3 solo utente: by = owner, sblocca il passo", async () => {
  const task = seedTask("t9003");
  blockedWithUsage(task, 17_000_000, 2); // oltre L2 (16M), sotto L3 (20M): tick apre L3
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 3);
  assert.equal(task.status, "waiting_user");
  const r = await call({ op: "limitsAnswer", taskId: "t9003", action: "grant", field: "stepTokens", why: "finisci tu", by: "falso" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.grant.by, envOwner(), "L3: by = identità del canale host, payload ignorato");
  assert.equal(r.data.grant.level, 3);
  assert.notEqual(task.steps.backend.status, "blocked");
  assert.equal(readDisk("t9003").grants.length, 1);
});

function envOwner() {
  return envApi.owner();
}

// --- Difetti review t160-11: coperture che fallivano prima della correzione ---

const playbookLead = {
  id: "limits-prova", title: "Prova daemon limits",
  escalateTo: "cto",
  steps: [
    { id: "backend", role: "backend", needs: [] },
    { id: "arch", role: "architect", needs: ["backend"] },
  ],
};
function seedLead(id) {
  const { task } = engine.createTask(structuredClone(playbookLead), { id, project: projectRoot, team: "dev", title: "Prova" });
  task.title = "Prova daemon limits";
  daemon.tasks.set(id, task);
  return task;
}
const blockedStepWithUsage = (task, stepId, role, input) => {
  const a = task.assignments[role];
  assert.ok(a, `serve un incarico ${role} attivo`);
  const r = engine.submit(task, role, { assignmentId: a.id, verdict: "stalled", summary: "ancora al lavoro", usage: { input }, blockedKind: "cap" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.steps[stepId].status, "blocked");
};

test("tick: passo architect a 13M è sotto il suo tetto 16M (override ruolo) — nessun pending ne' blocco", async () => {
  const task = seedLead("t9010");
  // backend finisce: solo allora nasce l'incarico architect
  {
    const a = task.assignments.backend;
    assert.ok(a);
    const r = engine.submit(task, "backend", { assignmentId: a.id, verdict: "done", summary: "fatto", usage: { input: 100 } });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  blockedStepWithUsage(task, "arch", "architect", 13_000_000);
  const before = structuredClone(task);
  raises.length = 0;
  daemon.consumptionTick();
  assert.equal(task.steps.arch.blockedBy?.kind, "cap", "il blocco resta cap: il tick non lo promuove a limits");
  assert.equal((task.limitsPending ?? []).some((p) => p.field === "stepTokens"), false, "nessun pending stepTokens sotto tetto effettivo");
  assert.equal((raises ?? []).filter((r) => r.key.startsWith(`limits:${task.id}:`)).length, 0, JSON.stringify(raises));
  assert.deepEqual(structuredClone(task), before, "tick non deve mutare il task");
});

test("tick: consumo task oltre L0 taskTokens apre pending taskTokens al livello giusto", async () => {
  const task = seedLead("t9011");
  // backend bloccato da cap con 15.5M (sopra L0 step 8M: il tick apre il pending del passo);
  // poi arch chiuso con 15.5M: la somma task è 31M > L0 taskTokens 30M.
  {
    const a = task.assignments.backend;
    assert.ok(a);
    const r = engine.submit(task, "backend", { assignmentId: a.id, verdict: "done", summary: "fatto", usage: { input: 100 } });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  blockedStepWithUsage(task, "arch", "architect", 15_500_000);
  task.steps.backend.usage = { input: 15_500_000, output: 0, inferences: 1 };
  raises.length = 0;
  daemon.consumptionTick();
  const pending = (task.limitsPending ?? []).find((p) => p.field === "taskTokens") ?? (task.pending?.field === "taskTokens" ? task.pending : null);
  assert.ok(pending, `atteso pending taskTokens: ${JSON.stringify({ pending: task.pending, limitsPending: task.limitsPending })}`);
  assert.equal(pending.level, 1, "somma 31M > L0 30M → livello atteso 1");
  assert.match((raises ?? []).map((r) => r.key + r.text).join(" "), /taskTokens|task tokens|tetto|limiti/i);
});

test("limitsGrant dall'op pubblica rigetta level 1 e 3 prima di engine; level 2 resta l'unica via", async () => {
  const task = seedTask("t9012");
  blockedWithUsage(task, 17_000_000, 2);
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 3);
  const before = readDisk("t9012");
  for (const level of [1, 3]) {
    const r = await call({ op: "limitsGrant", taskId: "t9012", level, field: "stepTokens", why: "chiude" });
    assert.equal(r.ok, false, `level ${level}: ${JSON.stringify(r)}`);
    assert.match(r.error, /LIMIT_ROLE_MISMATCH/, `level ${level}: ${r.error}`);
  }
  assert.deepEqual(readDisk("t9012"), before, "rifiuti a livello fuori contratto: nessuna save");
  assert.equal(task.grants, undefined);
});

test("limitsAnswer: proposalId inesistente → LIMIT_PROPOSAL_INVALID senza save; sola proposalId grant ok", async () => {
  const task = seedTask("t9013");
  blockedWithUsage(task, 17_000_000, 2);
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 3);
  const before = readDisk("t9013");
  const bad = await call({ op: "limitsAnswer", taskId: "t9013", action: "grant", proposalId: "inesistente" });
  assert.equal(bad.ok, false, JSON.stringify(bad));
  assert.match(bad.error, /LIMIT_PROPOSAL_INVALID/, bad.error);
  assert.deepEqual(readDisk("t9013"), before, "proposal invalida: nessuna save");
  const good = await call({ op: "limitsAnswer", taskId: "t9013", action: "grant", proposalId: "grant" });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.data.grant.by, envOwner());
  assert.equal(readDisk("t9013").grants.length, 1);
  // (t162 c) grant L3 via primitiva unica: attesa consumata e ripresa reale.
  assert.equal(task.pending, null);
  assert.equal(task.status, "running");
});

// Seed su repoTmp: solo split/postpone creano worktree veri (createWorktree sul
// project del task); gli altri seed restano su root (nessuna scrittura git).
function seedSplit(id, lead = false) {
  const { task } = engine.createTask(structuredClone(lead ? playbookLead : playbook), { id, project: repoTmp, team: "dev", title: "Prova" });
  task.title = "Prova daemon limits";
  daemon.tasks.set(id, task);
  return task;
}

test("limitsAnswer split L3: successori in mappa e su disco, origine cancelled\n", async () => {
  const task = seedSplit("t9014");
  blockedWithUsage(task, 17_000_000, 2);
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 3);
  const r = await call({ op: "limitsAnswer", taskId: "t9014", action: "split", tasks: [{ title: "Prima metà" }, { title: "Seconda metà" }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.status, "cancelled");
  assert.deepEqual(task.followupIds, ["t9014-followup-1", "t9014-followup-2"]);
  for (const id of task.followupIds) {
    const succ = daemon.tasks.get(id);
    assert.ok(succ, `successore ${id} in mappa`);
    assert.equal(fs.existsSync(path.join(process.env.YANO_HOME, "tasks", `${id}.json`)), true, `successore ${id} su disco`);
    assert.notEqual(succ.port, task.port, "porta del successore diversa dall'origine");
    assert.notEqual(succ.status, "cancelled");
  }
});

test("orchExtend su pending L2: una voce ledger via primitiva, extraTokens intatto, status running", async () => {
  const task = seedTask("t9021");
  blockedWithUsage(task, 13_000_000, 1);
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 2);
  const r = await call({ op: "orchExtend", taskId: "t9021", tokens: 2_000_000, reason: "chiude e consegna il task" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.grant.level, 2); assert.equal(r.data.grant.by, "orchestrator");
  assert.equal(task.grants.length, 1); assert.ok(!task.extraTokens, "nessun extraTokens sulla via limits");
  assert.equal(task.status, "running"); assert.equal(readDisk("t9021").grants.length, 1);
});

test("extend su pending L3: by owner, una voce; secondo extend senza pending rifiutato senza mutazioni", async () => {
  const task = seedTask("t9022");
  blockedWithUsage(task, 17_000_000, 2);
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 3);
  const r = await call({ op: "extend", taskId: "t9022", tokens: 3_000_000, reason: "servono per finire" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.grant.level, 3); assert.equal(task.grants.length, 1); assert.ok(!task.extraTokens);
  const before = readDisk("t9022");
  const again = await call({ op: "extend", taskId: "t9022", tokens: 1_000_000, reason: "ancora" });
  assert.equal(again.ok, false, JSON.stringify(again));
  assert.match(again.error, /LIMIT_PENDING_MISSING/);
  assert.equal(task.grants.length, 1, "nessun doppio grant");
  assert.deepEqual(readDisk("t9022"), before);
});

// t162 (d): il suffisso Telegram NON esiste per limitsAnswer: nessun
// percorso Telegram->limitsAnswer nel daemon, quindi by/channel dal
// payload sono sempre ignorati e il ledger porta owner() pulito.
test("limitsAnswer L3: by/channel Telegram dal payload ignorati, by = owner() pulito", async () => {
  const task = seedTask("t9028");
  blockedWithUsage(task, 17_000_000, 2);
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 3);
  const r = await call({ op: "limitsAnswer", taskId: "t9028", action: "grant", level: 3, amount: 4_000_000, why: "chiude il task", by: "falso-attore", channel: "Telegram.123" });
  assert.equal(r.ok, true, JSON.stringify(r));
  const g = task.grants.at(-1);
  assert.equal(g.by, "l'utente");
  assert.ok(!JSON.stringify(task.grants).includes("falso-attore"));
});

test("limitsAnswer split: la seconda create fallisce -> origine intatta, nessun successore", async () => {
  const task = seedSplit("t9024");
  blockedWithUsage(task, 17_000_000, 2);
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 3);
  const before = readDisk("t9024");
  // Precrea il branch del secondo successore: git worktree add -b fallisce davvero.
  execFileSync("git", ["branch", "yano/t9024-followup-2", "HEAD"], { cwd: repoTmp, stdio: "ignore" });
  const r = await call({ op: "limitsAnswer", taskId: "t9024", action: "split", tasks: [{ title: "Ok" }, { title: "Boom" }] });
  try { execFileSync("git", ["branch", "-D", "yano/t9024-followup-2"], { cwd: repoTmp, stdio: "ignore" }); } catch { /* già via */ }
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(r.error, /LIMIT_INPUT_INVALID|successor creation failed|creazione successori fallita/);
  assert.equal(task.status, before.status);
  assert.equal(task.pending?.id, before.pending?.id);
  assert.ok(!daemon.tasks.has("t9024-followup-1"), "primo successore compensato: niente mappa");
  assert.ok(!fs.existsSync(path.join(process.env.YANO_HOME, "tasks", "t9024-followup-1.json")), "niente disco");
  assert.equal(fs.existsSync(path.join(repoTmp, ".yano", "worktrees", "t9024-followup-1")), false, "worktree rimosso");
  assert.deepEqual(readDisk("t9024"), before);
});

test("due attese limits: grant sulla prima promuove la seconda (status op lo conferma)", async () => {
  const task = seedTask("t9025");
  blockedWithUsage(task, 17_000_000, 2);
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 3);
  // Seconda attesa L2 su altro passo, come la produrrebbe il tick su più passi fermi.
  const second = { ...task.pending, id: "lim-second", level: 2, step: "other", proposals: [] };
  task.limitsPending = [task.pending, second];
  task.steps.other = { status: "blocked", blockedBy: { kind: "limits", level: 2, role: "backend", field: "stepTokens", pending: "lim-second" } };
  const before = readDisk("t9025");
  const r = await call({ op: "limitsAnswer", taskId: "t9025", action: "grant", to: 20_000_000, why: "motivo pieno per chiudere" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.grants.length, 1);
  assert.equal(task.steps.other.status, "blocked", "l'altra attesa resta bloccata");
  const st = await call({ op: "status", taskId: "t9025" });
  assert.equal(st.ok, true, JSON.stringify(st));
  assert.equal(st.data.status, "waiting_decision");
  assert.equal(st.data.pending?.id, "lim-second");
  assert.equal(readDisk("t9025").grants.length, 1);
  assert.ok(before, "disco precedente presente");
});

test("limitsAnswer postpone L3: un successore in mappa e su disco", async () => {
  const task = seedSplit("t9015");
  blockedWithUsage(task, 17_000_000, 2);
  daemon.consumptionTick();
  assert.equal(task.pending?.level, 3);
  const r = await call({ op: "limitsAnswer", taskId: "t9015", action: "postpone", task: { title: "Lo rimando" } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.status, "cancelled");
  assert.deepEqual(task.followupIds, ["t9015-followup-1"]);
  assert.ok(daemon.tasks.get("t9015-followup-1"), "successore in mappa");
  assert.equal(fs.existsSync(path.join(process.env.YANO_HOME, "tasks", "t9015-followup-1.json")), true);
});

// t162 (c2): split reale via daemon: create->cancel, successori registrati e su
// disco con worktree, origine cancelled con followupIds. Niente fake.
test("limitsAnswer split reale: successori su disco, origine cancelled", async () => {
  const task = seedSplit("t9027", true);
  task.pending = { kind: "limits", id: "p-l3-split", field: "taskTokens", level: 3, step: "backend", from: 30_000_000, observed: 31_000_000, question: "tetto pieno: dividi?" };
  task.limitsPending = [];
  task.status = "waiting_user";
  const r = await call({ op: "limitsAnswer", taskId: "t9027", action: "split", level: 3, channel: "cli", tasks: [{ title: "Parte uno" }, { title: "Parte due" }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(task.status, "cancelled");
  assert.deepEqual(task.followupIds, ["t9027-followup-1", "t9027-followup-2"]);
  for (const id of task.followupIds) {
    assert.ok(daemon.tasks.has(id), `successore ${id} in mappa`);
    assert.equal(readDisk(id).id, id, `successore ${id} su disco`);
    assert.ok(daemon.tasks.get(id).root, `successore ${id} con worktree`);
  }
  assert.equal(readDisk("t9027").status, "cancelled");
  // Pulizia: worktree e branch dei successori fuori dal repo di prova (fixture tmp).
  for (const id of task.followupIds) {
    daemon.tasks.delete(id);
    try { execFileSync("git", ["worktree", "remove", "--force", path.join(repoTmp, ".yano", "worktrees", id)], { cwd: repoTmp, stdio: "ignore" }); } catch { /* gia' via */ }
    try { execFileSync("git", ["branch", "-D", `yano/${id}`], { cwd: repoTmp, stdio: "ignore" }); } catch { /* gia' via */ }
  }
});

// t162 (b): la proroga dell'escalation (PROSEGUI PROROGA) passa per la primitiva unica:
// una voce ledger, mai extraTokens. Giri esauriti -> decide il capo (kind escalation).
test("submit escalation PROSEGUI PROROGA: una voce ledger, extraTokens intatto", async () => {
  const pb = { id: "limits-prova", title: "Prova daemon limits", escalateTo: "cto", steps: [{ id: "backend", role: "backend", needs: [], review: "reviewer" }] };
  const { task } = engine.createTask(structuredClone(pb), { id: "t9026", project: projectRoot, team: "dev", title: "Prova" });
  daemon.tasks.set("t9026", task);
  engine.reschedule(task);
  const sendE = (role, verdict, extra = {}) => {
    const a = task.assignments[role]; assert.ok(a, `incarico ${role}`);
    const r = engine.submit(task, role, { assignmentId: a.id, verdict, summary: "s", models: [role === "reviewer" ? "controllore" : "autore"], ...extra });
    assert.equal(r.ok, true, JSON.stringify(r)); engine.reschedule(task); return r;
  };
  for (let i = 0; i < 4; i++) { sendE("backend", "done"); sendE("reviewer", "changes_requested", {}); assert.equal(task.steps.backend.round, i + 1, `round dopo review ${i}: ${JSON.stringify(task.steps.backend)}`); }
  const a = task.assignments.cto;
  assert.ok(a?.kind === "escalation", `atteso incarico escalation cto: ${JSON.stringify(task.assignments)}`);
  const r = await call({ op: "submit", taskId: "t9026", role: "cto", result: { assignmentId: a.id, verdict: "done", summary: "PROSEGUI: ultimo giro. PROROGA +2M per chiudere il task" } });
  assert.equal(r.ok, true, JSON.stringify(r));
  const grants = task.grants ?? [];
  assert.equal(grants.length, 1, `atteso un grant ledger: extra=${task.extraTokens} grants=${JSON.stringify(grants)}`);
  assert.equal(grants[0].by, "cto"); assert.equal(grants[0].amount, 2_000_000);
  assert.ok(!task.extraTokens, "extraTokens mai toccato: canale rimosso");
  assert.equal(readDisk("t9026").grants.length, 1);
});

// t193-B: il percorso openLimits del daemon delega alla primitiva engine.
// level/blockedBy/limitsPending/array/idempotenza sono del motore: qui si
// confronta il tick del daemon con una chiamata diretta a openLimitsHold su
// una fixture equivalente (stessi playbook, usage, stepExtra e metadati tetto).
test("daemon limits A1: openLimits delega a openLimitsHold, level e blockedBy equivalgono al motore", async () => {
  const src = fs.readFileSync(path.join(root, "src/daemon.mjs"), "utf8");
  assert.match(src, /engine\.openLimitsHold\(/, "il daemon deve chiamare la primitiva engine.openLimitsHold");
  assert.doesNotMatch(src, /pickLevel/, "niente policy locale pickLevel nel daemon");
  const openLimitsSrc = src.slice(src.indexOf("const openLimits ="), src.indexOf("const consumptionTick"));
  // blockedBy lo scrive la primitiva: vietata l'assegnazione limits locale;
  // consentito solo il restore del cap azzerato prima della chiamata (su !ok).
  assert.doesNotMatch(openLimitsSrc, /step\.blockedBy\s*=\s*\{[^}]*kind:\s*["']limits["']/, "il daemon non costruisce blockedBy limits: lo scrive la primitiva");
  assert.match(openLimitsSrc, /step\.blockedBy\s*=\s*prevBlockedBy/, "restore blockedBy originale su gate chiuso/!ok presente");
  assert.doesNotMatch(openLimitsSrc, /capBlockedBy/, "niente snapshot solo-cap: il restore deve coprire anche kind=limits");
  assert.doesNotMatch(openLimitsSrc, /Math\.min\(3,\s*Math\.max\(1,[^)]*stepExtra/, "niente formula locale di level da stepExtra: level solo da r.pending della primitiva");
  assert.match(openLimitsSrc, /\.pending\.level/, "level letto dalla primitiva");
  const lv = (n) => config.fields.stepTokens.levels[`L${n}`];
  const directTask = (id, usage, extra) => {
    const { task } = engine.createTask(structuredClone(playbook), { id, project: projectRoot, team: "dev", title: "Prova" });
    if (extra !== undefined) task.stepExtra = { backend: extra };
    const a = task.assignments.backend;
    assert.ok(a, "serve un incarico backend attivo");
    const r = engine.submit(task, "backend", { assignmentId: a.id, verdict: "stalled", summary: "ancora al lavoro", usage: { input: usage }, blockedKind: "cap" });
    assert.equal(r.ok, true, JSON.stringify(r));
    return task;
  };
  const directPending = (task, level, observed) => {
    delete task.steps.backend.blockedBy; // cap va azzerato prima: la primitiva rifiuta il cap (vedi daemon)
    const r = engine.openLimitsHold(task, "backend", { field: "stepTokens", observed, from: lv(level - 1), ceiling: lv(level), question: "margine?", now: "2026-01-01T00:00:00.000Z" });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.pending;
  };
  const equivalent = (daemonTask, engineTask, level) => {
    const p = daemonTask.pending, q = engineTask.pending;
    assert.ok(p, "il tick del daemon deve aprire il pending");
    assert.ok(q, "la chiamata diretta deve aprire il pending");
    for (const key of ["level", "round", "field", "observed", "from", "ceiling"]) assert.equal(p[key], q[key], `${key}: daemon=${p[key]} motore=${q[key]}`);
    assert.equal(p.level, level, "level atteso dalla primitiva");
    assert.deepEqual({ ...daemonTask.steps.backend.blockedBy, pending: "x" }, { ...engineTask.steps.backend.blockedBy, pending: "x" }, "blockedBy equivalenti modulo id del pending");
    assert.equal(daemonTask.steps.backend.blockedBy.pending, p.id);
    assert.ok(Array.isArray(daemonTask.limitsPending), "limitsPending ARRAY sul daemon");
    assert.ok(Array.isArray(engineTask.limitsPending), "limitsPending ARRAY sul motore");
    assert.equal(daemonTask.limitsPending.length, 1);
  };
  // Gradino L1: usage 8.5M oltre L0 (8M), nessun giro concesso (stepExtra assente -> level 1).
  {
    const task = seedTask("t9A11");
    blockedWithUsage(task, 8_500_000);
    daemon.consumptionTick();
    const twin = directTask("t9A12-motore", 8_500_000);
    directPending(twin, 1, 8_500_000);
    equivalent(task, twin, 1);
  }
  // Clamp L3: due giri concessi (stepExtra 2), usage 17M oltre L2 (16M) -> level 3, mai oltre.
  {
    const task = seedTask("t9A13");
    task.stepExtra = { backend: 2 };
    blockedWithUsage(task, 17_000_000);
    daemon.consumptionTick();
    const twin = directTask("t9A14-motore", 17_000_000, 2);
    directPending(twin, 3, 17_000_000);
    equivalent(task, twin, 3);
    assert.equal(task.status, "waiting_user");
  }
  // Clamp duro: stepExtra 9 -> level resta 3 (clamp della primitiva, non 10).
  {
    const task = seedTask("t9A15");
    task.stepExtra = { backend: 9 };
    blockedWithUsage(task, 25_000_000);
    daemon.consumptionTick();
    const twin = directTask("t9A16-motore", 25_000_000, 9);
    directPending(twin, 3, 25_000_000);
    equivalent(task, twin, 3);
  }
  // Idempotenza: seconda chiamata/tick senza duplicati, limitsPending ARRAY anche su disco.
  {
    const task = seedTask("t9A17");
    task.stepExtra = { backend: 1 };
    blockedWithUsage(task, 13_000_000);
    raises.length = 0;
    daemon.consumptionTick();
    assert.equal(task.pending.level, 2);
    assert.equal(task.limitsPending.length, 1);
    const onDisk = readDisk("t9A17");
    assert.ok(Array.isArray(onDisk.limitsPending), "limitsPending ARRAY su disco");
    assert.equal(onDisk.limitsPending.length, 1);
    assert.equal(onDisk.steps.backend.blockedBy.kind, "limits");
    const before = structuredClone(task);
    const notices = raises.filter((r) => r.key === `limits:t9A17:backend:L2`).length;
    daemon.consumptionTick();
    assert.deepEqual(structuredClone(task), before, "secondo tick: nessuna mutazione");
    assert.equal(task.limitsPending.length, 1, "nessun pending duplicato");
    assert.equal(raises.filter((r) => r.key === `limits:t9A17:backend:L2`).length, notices, "nessuna notifica duplicata");
  }
  // blockedBy non-limits: il tick non lo tocca e non apre pending (la primitiva rifiuta con LIMIT_HOLD_FOREIGN).
  {
    const task = seedTask("t9A18");
    blockedWithUsage(task, 13_000_000, 1);
    task.steps.backend.blockedBy = { kind: "independence", control: "gate" };
    const before = structuredClone(task);
    raises.length = 0;
    daemon.consumptionTick();
    assert.deepEqual(task.steps.backend.blockedBy, { kind: "independence", control: "gate" }, "blockedBy estraneo intatto");
    assert.deepEqual(structuredClone(task), before, "blockedBy non-limits: il tick non muta il task");
    assert.equal(raises.filter((r) => r.key.startsWith("limits:t9A18:")).length, 0, "nessuna notifica limits");
    const twin = directTask("t9A19-motore", 13_000_000);
    twin.steps.backend.blockedBy = { kind: "independence", control: "gate" };
    const r = engine.openLimitsHold(twin, "backend", { field: "stepTokens", observed: 13_000_000 });
    assert.equal(r.ok, false); assert.equal(r.code, "LIMIT_HOLD_FOREIGN");
  }
});

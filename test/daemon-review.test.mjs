// Il task resta aperto fino all'ok dell'utente: motore + MQTT + git veri, agenti/Herdr/Telegram finti.
// Broker su una porta effimera scelta dal sistema. Nessuna ~/.yano vera.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { REVIEW_WAIT_MS } from "./review-wait.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-review-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
process.env.YANO_TESTS_CMD = "node suite.mjs";
process.env.YANO_SCAN_TOOLS = fileURLToPath(new URL("fixtures/scan/tools.json", import.meta.url));
process.env.YANO_SCAN_FAKE = fileURLToPath(new URL("fixtures/scan/cases/clean", import.meta.url));

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");

const clients = [];
const newClient = async () => {
  const c = connect();
  clients.push(c);
  await new Promise((r) => c.once("connect", r));
  return c;
};
const client = await newClient();

// Herdr finto: le tab si registrano, il comando resta quello vero (con il suo --session-id).
const tabs = [];
const closed = [];
const scripts = [];
const roles = new Map();
const closedAtReview = new Map();
const rejoin = (label) => {
  const [role, taskId] = label.split(" ");
  setTimeout(() => {
    live.get(`${taskId}.${role}`)?.send(T.presence(`${taskId}.${role}`), { online: true }, { retain: true }).catch(() => {});
  }, 20);
};
const live = new Map();
const herdr = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: ({ tab, script }) => {
    const [role, taskId] = tab.split(" ");
    tabs.push({ role, taskId });
    scripts.push(script);
    roles.set(taskId, [...new Set([...(roles.get(taskId) ?? []), role])]);
    rejoin(tab);
    return { tab: `w:${tabs.length}` };
  },
  closeTab: (ref) => closed.push(ref.tab),
  alert: () => {},
  panes: () => [],
  reportAgent: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };

// Telegram finto: si registra quel che arriverebbe all'utente.
const sent = [];
const deliver = async (text) => { sent.push(text); };

// Container finto, acceso solo per il test della ripresa in box (mai docker).
const boxCalls = [];
let inBox = false;
const boxes = {
  APP: "/opt/yano",
  AGENT_DIR: "/home/node/yano-agent",
  RUN_DIR: "/home/node/yano-run",
  boxName: (team) => `yano-${team}`,
  tmpDir: (id) => `/work/tmp/${id}`,
  ensureBox: () => {},
  createBoxWorktree: (_team, project, id, base = "main") => (boxCalls.push("createBoxWorktree"), { team: "dev", root: project, base, worktree: `/work/tasks/${id}`, branch: `yano/${id}` }),
  resumeBoxWorktree: () => boxCalls.push("resumeBoxWorktree"),
  removeBoxWorktree: () => {},
  writeFile: () => {},
  copyIn: (_team, files) => files,
  killAgents: () => {},
  syncBase: () => {},
  publishBranch: () => {},
  chownBoxWorktree: () => boxCalls.push("chownBoxWorktree"),
  worktreeGit: () => (...args) => (boxCalls.push(args.join(" ")), ""),
  exec: () => "",
};

// La QA visuale la esegue il motore: qui risponde sempre superata.
const visual = async () => ({ status: "ok", checks: [{ name: "console", status: "ok", found: 0 }, { name: "overflow", status: "ok", found: 0 }, { name: "axe", status: "ok", found: 0 }], findings: [], probes: [], models: ["m"], calls: 0, errors: [] });

const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => inBox, boxes, herdr, health, visual, deliver, log: () => {}, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
await new Promise((r) => setTimeout(r, 150));

const call = async (msg) => {
  const r = await request(client, msg, REVIEW_WAIT_MS);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const fails = async (msg) => {
  const r = await request(client, msg, REVIEW_WAIT_MS);
  assert.equal(r.ok, false, `doveva fallire: ${JSON.stringify(msg)}`);
  return r.error;
};

// L'avviso parte dopo lo stato: si aspetta che arrivi.
const waitUntil = async (fn, ms = 10_000) => {
  for (const end = Date.now() + ms; !fn() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
  return fn();
};
const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const mkProject = (name) => {
  const project = fs.mkdtempSync(path.join(tmp, `${name}-`));
  git(project, "init", "-b", "main");
  git(project, "config", "user.email", "t@t");
  git(project, "config", "user.name", "t");
  fs.writeFileSync(path.join(project, "suite.mjs"), "console.log('# pass 1\\n# fail 0');\n");
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  // Un foglio di stile: il progetto ha un'interfaccia, quindi la ricetta ha frontend e QA visuale.
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(path.join(project, "src", "app.css"), "body { margin: 0 }\n");
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "app", scripts: { dev: "node -e 0" } }));
  git(project, "add", "-A");
  git(project, "commit", "-m", "init");
  return project;
};

const VERDICT = { work: "done", review: "approved", gate: "passed", cleanup: "done", conflict: "done", judgment: "done" };
// Un task che arriva da solo al merge: gli agenti finti consegnano quello che il loro tipo richiede.
async function toReview(project, { title = "prova" } = {}) {
  // La ricetta completa: frontend, backend, QA, scansione e revisione di sicurezza.
  const task = await call({ op: "create", project, title, team: "dev", development: "approfondito" });
  const live0 = daemon.tasks.get(task.id);
  live0.advisor = null;
  for (const role of roles.get(task.id)) {
    const id = `${task.id}.${role}`;
    const agent = await newClient();
    agent.on("message", async (_t, payload) => {
      const m = JSON.parse(payload);
      if (m.type !== "assign") return;
      const [, step, type] = /passo "(\w+)" \((\w+)\)/.exec(m.text);
      const files = type === "work" ? [`src/${step}.txt`] : [];
      for (const f of files) {
        fs.mkdirSync(path.join(live0.worktree, "src"), { recursive: true });
        fs.writeFileSync(path.join(live0.worktree, f), `${step}\n`);
      }
      const result = { assignmentId: m.assignmentId, verdict: VERDICT[type], summary: `ok ${step}`, files, models: [type === "review" || type === "gate" ? "b" : "a"] };
      if (step === "plan" && type === "work") Object.assign(result, { frontend: "app", paths: ["src/"], tests: playbookProofs(live0.playbook, result.skip) });
      await request(agent, { op: "submit", taskId: task.id, role, result }, REVIEW_WAIT_MS).catch(() => {});
    });
    await agent.subscribeAsync(T.inbox(id), { qos: 1 });
    live.set(id, agent);
    await agent.send(T.presence(id), { online: true }, { retain: true });
  }
  assert.ok(roles.get(task.id)?.length, "nessun agente collegato");
  for (const end = Date.now() + REVIEW_WAIT_MS; live0.status !== "review_pending" && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
  assert.equal(live0.status, "review_pending", JSON.stringify({ log: live0.log.slice(-5), steps: live0.steps }));
  // Tab chiuse fino al merge: le riaperture dei passi cambiano tab, il merge non ne chiude nessuna.
  closedAtReview.set(live0.id, closed.length);
  return live0;
}

after(async () => {
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("dopo il merge gli agenti restano aperti, il worktree resta e arriva cosa controllare", { timeout: 60_000 }, async () => {
  const project = mkProject("review-open");
  const task = await toReview(project);
  assert.equal(task.review.suspended, null);
  assert.equal(task.approved, undefined);
  assert.equal(new Date(task.review.dueAt) - new Date(task.review.since), 24 * 3600_000);
  // Niente è stato chiuso: gli agenti sono ancora lì, il lavoro è ancora nel worktree.
  assert.equal(closed.length, closedAtReview.get(task.id), "nessuna tab chiusa dal merge");
  assert.ok(Object.keys(task.tabs).length, "le tab restano aperte");
  assert.equal(fs.existsSync(task.worktree), true);
  assert.ok(fs.existsSync(path.join(project, "src", "backend.txt")), "il lavoro è unito in main");
  // L'avviso Telegram: testo deterministico con id, comandi e cosa è stato controllato.
  assert.ok(await waitUntil(() => sent.some((t) => t.includes(`yano ok ${task.id}`))), "avviso di verifica non consegnato");
  const notice = sent.find((t) => t.includes(`yano ok ${task.id}`));
  assert.ok(notice, "avviso di verifica non consegnato");
  assert.match(notice, new RegExp(`Task ${task.id}`));
  assert.match(notice, /Branch main/);
  assert.match(notice, new RegExp(`yano resume ${task.id} "cosa cambiare"`));
  assert.match(notice, /\.yano\/logs\//);
  // Da verificare non tiene posto né progetto: la coda fa partire un altro task sullo stesso progetto.
  const second = await call({ op: "create", project, title: "secondo", team: "dev" });
  assert.ok(second.id);
  daemon.tasks.get(second.id).status = "cancelled";
});

test("yano ok chiude: tab chiuse, worktree rimosso, branch conservato; un secondo ok è un errore", { timeout: 60_000 }, async () => {
  const project = mkProject("review-ok");
  const task = await toReview(project);
  const approved = await call({ op: "ok", taskId: task.id, by: "Maria da terminale" });
  assert.equal(approved.status, "done");
  assert.equal(approved.approved.by, "Maria da terminale");
  assert.equal(fs.existsSync(task.worktree), false, "a conferma avvenuta il worktree si rimuove");
  assert.deepEqual(Object.keys(task.tabs), [], "tab chiuse");
  assert.equal(git(project, "rev-parse", `refs/heads/yano/${task.id}`).length, 40, "il branch resta");
  const again = await fails({ op: "ok", taskId: task.id });
  assert.match(again, /task t3 is not waiting for your check \(status: done\)/);
});

test("nessuna risposta per 24 ore: processi chiusi, worktree e sessioni intatti, task ancora da verificare", { timeout: 60_000 }, async () => {
  const project = mkProject("review-suspend");
  const task = await toReview(project);
  const closedBefore = closedAtReview.get(task.id);
  // Prima della scadenza non succede niente.
  await daemon.reviewTick({ now: new Date(Date.now() + 3600_000) });
  assert.equal(task.review.suspended, null);
  assert.equal(closed.length, closedBefore);
  // Alla scadenza si sospende, senza approvare.
  await daemon.reviewTick({ now: new Date(new Date(task.review.dueAt).getTime() + 1000) });
  assert.ok(task.review.suspended, "sospensione registrata con la sua data");
  assert.equal(task.status, "review_pending", "sospeso non è approvato");
  assert.equal(task.approved, undefined);
  assert.ok(closed.length > closedBefore, "tab e agenti chiusi");
  assert.deepEqual(Object.keys(task.tabs), []);
  assert.equal(fs.existsSync(task.worktree), true, "il worktree resta");
  // Il task resta in `yano status` e si può ancora confermare o riprendere.
  const list = await call({ op: "status" });
  assert.ok(list.some((t) => t.id === task.id && t.status === "review_pending"));
  const done = await call({ op: "ok", taskId: task.id, by: "Maria" });
  assert.equal(done.status, "done", "dopo la sospensione l'ok funziona ancora");
});

test("yano resume da task chiuso: worktree nuovo dal branch unito con la base aggiornata, stesse sessioni", { timeout: 60_000 }, async () => {
  const project = mkProject("review-resume");
  const task = await toReview(project);
  const sessionOf = (role, step) => real.sessionId(`${task.id}.${role}`, step);
  const before = scripts.filter((f) => fs.readFileSync(f, "utf8").includes(sessionOf("backend", "backend")));
  assert.ok(before.length, "la sessione del backend esisteva già prima della ripresa");
  await call({ op: "ok", taskId: task.id, by: "Maria" });
  // La base va avanti dopo la conferma: la ripresa deve partire dal principale aggiornato.
  fs.writeFileSync(path.join(project, "dopo.txt"), "novità in main\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "la base va avanti");
  const scriptsBefore = scripts.length;

  const resumed = await call({ op: "resume", taskId: task.id, note: "aggiungi il caso B", by: "Maria da terminale" });
  assert.equal(resumed.status, "running");
  assert.equal("review" in resumed, false, "la verifica è finita");
  assert.equal(fs.existsSync(task.worktree), true, "worktree ricreato dal branch");
  assert.equal(fs.readFileSync(path.join(task.worktree, "dopo.txt"), "utf8"), "novità in main\n", "la base aggiornata è entrata");
  assert.equal(fs.readFileSync(path.join(task.worktree, "src", "backend.txt"), "utf8"), "backend\n", "il lavoro del task è ancora lì");
  assert.equal(git(task.worktree, "status", "--porcelain"), "", "worktree pulito: nessun merge a metà");
  for (const id of ["backend", "frontend"]) {
    assert.equal(task.steps[id].status, "working", id);
    assert.equal(task.steps[id].feedback.at(-1), "Indicazioni dell'utente: aggiungi il caso B");
  }
  for (const id of ["qa", "scan", "security"]) assert.notEqual(task.steps[id].status, "done", `${id} da rifare`);
  assert.equal(task.steps.merge.status, "pending", "il merge si rifà");
  // Stesso passo, stessa sessione pi: i comandi della ripresa portano lo stesso --session-id.
  const after = scripts.slice(scriptsBefore).filter((f) => fs.readFileSync(f, "utf8").includes(sessionOf("backend", "backend")));
  assert.ok(after.length, "la tab del backend è stata riaperta con la sessione del passo");
});

test("resume di un solo agente: si riapre solo quello, i controlli si ripetono", { timeout: 60_000 }, async () => {
  const project = mkProject("review-one");
  const task = await toReview(project);
  await call({ op: "ok", taskId: task.id });
  assert.match(await fails({ op: "resume", taskId: task.id, roles: ["qa"], note: "x" }), /unknown role: qa \(allowed: backend, frontend\)/);
  // Gli agenti finti escono: il test guarda quali tab si aprono, non chi risponde.
  for (const [id, agent] of live) if (id.startsWith(`${task.id}.`)) agent.end(true);
  const openedBefore = tabs.length;
  await call({ op: "resume", taskId: task.id, roles: ["backend"], note: "solo il fix" });
  // Un solo agente riesumato: una sola tab. gli altri tornano quando il loro incarico arriva.
  assert.deepEqual(tabs.slice(openedBefore).map((t) => t.role), ["backend"], "nessun altro agente rianimato");
  assert.deepEqual(Object.keys(task.tabs), ["backend"]);
  assert.equal(task.steps.backend.status, "working");
  assert.equal(task.steps.frontend.status, "done", "il frontend non è stato chiesto");
  assert.equal(task.steps.frontend.feedback.length, 0);
  for (const id of ["qa", "scan", "security", "merge"]) assert.notEqual(task.steps[id].status, "done", `${id} si rifà`);
});

test("resume da task ancora da verificare: agenti già aperti, nessun doppione", { timeout: 60_000 }, async () => {
  const project = mkProject("review-open-resume");
  const task = await toReview(project);
  // Agenti finti spenti: qui conta quali tab il motore apre, non chi risponde.
  for (const [id, agent] of live) if (id.startsWith(`${task.id}.`)) agent.end(true);
  const openedBefore = tabs.length;
  await call({ op: "resume", taskId: task.id, roles: ["backend"], note: "solo il fix" });
  assert.deepEqual(tabs.slice(openedBefore), [], "le tab erano aperte: nessuna riaperta, nessun doppione");
  assert.equal(task.steps.backend.status, "working");
  assert.equal(task.steps.frontend.status, "done", "il frontend non è stato chiesto");
  assert.equal(task.status, "running");
});

test("resume di un solo agente: anche review, QA e sicurezza ripartono e si arriva a una nuova verifica", { timeout: 90_000 }, async () => {
  const project = mkProject("review-one-cycle");
  const task = await toReview(project);
  const first = task.review.since;
  await call({ op: "ok", taskId: task.id });
  // `release` ha chiuso tutte le tab: i controllori non esistono più e devono tornare da soli,
  // ognuno quando arriva il suo incarico (avvio pigro), con la sessione del proprio passo.
  const openedBefore = tabs.length;
  await call({ op: "resume", taskId: task.id, roles: ["backend"], note: "solo il fix" });
  for (const end = Date.now() + REVIEW_WAIT_MS; !(task.status === "review_pending" && task.review.since !== first) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
  assert.equal(task.status, "review_pending", JSON.stringify({ log: task.log.slice(-6), steps: Object.fromEntries(Object.entries(task.steps).map(([k, v]) => [k, v.status])) }));
  assert.notEqual(task.review.since, first, "nuova verifica, nuova scadenza");
  for (const id of ["qa", "scan", "security", "merge"]) assert.equal(task.steps[id].status, "done", `${id} rieseguito`);
  const opened = tabs.slice(openedBefore).map((t) => t.role);
  for (const role of ["backend", "reviewer", "qa", "security"]) assert.ok(opened.includes(role), `${role} riaperto quando serviva: ${opened.join(", ")}`);
  assert.equal(opened.includes("frontend"), false, "il frontend non è stato riesumato");
  assert.equal(opened.includes("cto"), false, "il CTO non ha niente da fare");
});

test("rifiuto con nota e ripresa senza nota", { timeout: 60_000 }, async () => {
  const project = mkProject("review-no");
  const task = await toReview(project);
  assert.match(await fails({ op: "resume", taskId: task.id }), /scrivi cosa cambiare/);
  const r = await call({ op: "resume", taskId: task.id, note: "manca il caso B" });
  assert.equal(r.status, "running");
  assert.equal(task.steps.backend.feedback.at(-1), "Indicazioni dell'utente: manca il caso B");
});

test("ripresa rifiutata se un altro task occupa lo stesso progetto", { timeout: 60_000 }, async () => {
  const project = mkProject("review-busy");
  const task = await toReview(project);
  const other = await call({ op: "create", project, title: "altro", team: "dev" });
  assert.equal(daemon.tasks.get(other.id).status, "running");
  const why = await fails({ op: "resume", taskId: task.id, note: "cambia" });
  assert.match(why, new RegExp(`project busy with ${other.id}`));
  assert.equal(task.status, "review_pending", "nessuno stato a metà");
  daemon.tasks.get(other.id).status = "cancelled";
});

test("Telegram: ok e no funzionano senza orchestratore e non ci finiscono", { timeout: 60_000 }, async () => {
  const project = mkProject("review-telegram");
  const task = await toReview(project);
  // Un solo task da verificare: i lasciati aperti dai test precedenti qui non contano.
  for (const other of daemon.tasks.values()) if (other.id !== task.id && other.status === "review_pending") other.status = "done";
  // Un messaggio qualsiasi continua ad andare all'orchestratore (che qui non è collegato).
  await assert.rejects(daemon.external.telegram("ciao yano, come va?"), /the orchestrator is not connected, try again shortly/);
  await daemon.external.telegram(`no ${task.id} manca il caso B`);
  assert.equal(task.status, "running");
  assert.equal(task.steps.backend.feedback.at(-1), "Indicazioni dell'utente: manca il caso B");
  assert.equal(task.approved, undefined);
  // La conferma via Telegram chiude.
  for (const [id, step] of Object.entries(task.steps)) step.status = "done";
  task.status = "review_pending";
  task.review = { since: new Date().toISOString(), dueAt: new Date(Date.now() + 3600_000).toISOString(), suspended: null };
  await daemon.external.telegram("ok");
  assert.equal(task.status, "done", "con un solo task da verificare l'id si può omettere");
  assert.match(task.approved.by, /da Telegram$/);
  // Nessuno strumento esterno (MCP o estensione) espone la conferma.
  assert.equal("ok" in daemon.external, false);
  assert.equal("resume" in daemon.external, false);
});

test("un team in container non può confermare", async () => {
  const reqId = `team-${Date.now()}`;
  const topic = T.reply(reqId, "yano/teams/dev");
  await client.subscribeAsync(topic, { qos: 1 });
  const got = new Promise((res) => client.on("message", (t, p) => t === topic && res(JSON.parse(p))));
  await client.send("yano/teams/dev/engine/inbox", { op: "ok", taskId: "t1", reqId });
  const r = await got;
  assert.equal(r.ok, false);
  assert.match(r.error, /team dev cannot run ok/);
});

test("team in container: la ripresa rifà il worktree dal branch, non lo ricrea", { timeout: 60_000 }, async () => {
  // Un repository vero: la forma del progetto la legge il motore sul Mac (contratto v37, B).
  const project = mkProject("box-proj");
  inBox = true;
  try {
    boxCalls.length = 0;
    const created = await call({ op: "create", project, title: "in container", team: "dev" });
    const task = daemon.tasks.get(created.id);
    assert.equal(task.box, true);
    // Stato di un task unito: è la ripresa che ci interessa, non rifare tutto il flusso nel box.
    for (const step of Object.values(task.steps)) step.status = "done";
    task.status = "done";
    boxCalls.length = 0;
    await call({ op: "resume", taskId: task.id, roles: ["backend"], note: "solo il fix" });
    assert.deepEqual(boxCalls.filter((c) => c === "resumeBoxWorktree")[0], "resumeBoxWorktree", "usa resumeBoxWorktree");
    assert.equal(boxCalls.includes("createBoxWorktree"), false, "createBoxWorktree azzererebbe il branch: mai");
  } finally {
    inBox = false;
  }
});

// La CLI vera, in un processo suo: il motore qui è nello stesso processo del test, quindi `spawn`
// asincrono (uno `spawnSync` bloccherebbe il motore e la richiesta non arriverebbe mai).
const yano = (...args) => new Promise((res) => {
  const p = spawn(process.execPath, [fileURLToPath(new URL("../bin/yano.mjs", import.meta.url)), ...args], { env: process.env });
  let out = "";
  let err = "";
  p.stdout.on("data", (d) => { out += d; });
  p.stderr.on("data", (d) => { err += d; });
  p.on("close", (code) => res({ code, out, err }));
});

test("CLI: yano resume <task> [ruolo] \"cosa cambiare\" — il ruolo lo valida il motore", { timeout: 90_000 }, async () => {
  const project = mkProject("review-cli");
  const task = await toReview(project);
  const head0 = git(project, "rev-parse", "HEAD");
  // Ruolo sconosciuto: errore del motore, niente git toccato e nessuna ripresa del team. Va prima
  // degli altri: se la ripresa valida partisse insieme, il task passerebbe a `running` e il motore
  // risponderebbe "non si riesuma" invece di "ruolo sconosciuto".
  const bad = await yano("resume", task.id, "qa", "fix");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /yano: unknown role: qa \(allowed: backend, frontend\)/);
  assert.equal(task.status, "review_pending", "nessuno stato a metà");
  assert.equal(git(project, "rev-parse", "HEAD"), head0, "git non toccato");

  // I tre comandi validi partono insieme: ognuno è uno spawn del bin reale, che fa un giro
  // MQTT+git. Il guardiano vieta di tornare in sequenza.
  const other = await toReview(mkProject("review-cli-team"));
  const third = await toReview(mkProject("review-cli-no"));
  const oneP = yano("resume", task.id, "backend", "solo il fix");
  const allP = yano("resume", other.id, "fix generale");
  const noP = yano("no", third.id, "manca il caso B");
  const [one, all, no] = await Promise.all([oneP, allP, noP]);
  // Gli agenti finti rispondono subito: conta chi è stato riaperto e con quale nota.
  assert.equal(task.steps.backend.feedback.at(-1), "Indicazioni dell'utente: solo il fix");
  assert.equal(task.steps.frontend.feedback.length, 0, "il frontend non è stato chiesto");
  assert.equal(all.code, 0, all.err);
  for (const id of ["backend", "frontend"]) assert.equal(other.steps[id].feedback.at(-1), "Indicazioni dell'utente: fix generale", id);
  assert.equal(no.code, 0, no.err);
  assert.equal("review" in third, false, "il rifiuto ha riaperto il task");
  assert.equal(third.steps.backend.feedback.at(-1), "Indicazioni dell'utente: manca il caso B");
});

test("Telegram: resume senza nota lo dice all'utente, non all'orchestratore", { timeout: 60_000 }, async () => {
  const project = mkProject("review-telegram-note");
  const task = await toReview(project);
  const before = sent.length;
  await daemon.external.telegram(`resume ${task.id}`);
  const reply = sent.slice(before).join("\n");
  assert.match(reply, /scrivi cosa cambiare/);
  assert.equal(task.status, "review_pending", "nessuno stato toccato");
  assert.equal(task.steps.backend.feedback.length, 0);
});

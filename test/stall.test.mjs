// Un agente collegato che resta fermo, e un comando appeso: richiamo, unstick, poi passo bloccato.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { agentStatus } from "../src/watchdog.mjs";

test("lo stato dell'agente: il battito conta più di Herdr", () => {
  assert.equal(agentStatus({ agent_status: "working" }, { busy: false }, true), "idle");
  assert.equal(agentStatus({ agent_status: "done" }, undefined, true), "idle");
  assert.equal(agentStatus({ agent_status: "idle" }, { busy: true }, true), "working");
  assert.equal(agentStatus({ agent_status: "blocked" }, { busy: true }, true), "blocked");
  assert.equal(agentStatus(undefined, undefined, true), "missing");
  assert.equal(agentStatus(undefined, undefined, false), "unknown");
});

// broker/config leggono l'ambiente all'import: uno solo per file, avviato prima dei moduli di yano.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "yano-"));
process.env.YANO_HOME = path.join(TMP, "home");
let broker = null;
async function startBroker() {
  if (broker) return broker;
  const { Aedes } = await import("aedes");
  const aedes = await Aedes.createBroker();
  const server = createServer(aedes.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;
  return (broker = { aedes, server });
}
test.after(async () => {
  if (!broker) return;
  await new Promise((r) => setTimeout(r, 100));
  broker.aedes.close();
  broker.server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// Broker condiviso, progetto git usa e getta, Herdr e servizi finti: nessun contatto con l'host.
async function harness({ watch = {}, graceMs = 90_000, trace = [] } = {}) {
  await startBroker();
  const tmp = fs.mkdtempSync(path.join(TMP, "caso-"));
  // Ogni caso parte dai suoi task: lo stato su disco del caso precedente non conta.
  fs.rmSync(path.join(process.env.YANO_HOME, "tasks"), { recursive: true, force: true });
  const project = path.join(tmp, "app");
  fs.mkdirSync(project);
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("commit", "--allow-empty", "-m", "init");

  const { startDaemon } = await import("../src/daemon.mjs");
  const { connect, request, T } = await import("../src/bus.mjs");
  const real = await import("../src/herdr.mjs");
  let n = 0;
  const alerts = [];
  const cleaned = [];
  const fake = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: () => ({ tab: `w:${++n}` }), closeTab: () => trace.push("closeTab"), alert: (t, why) => alerts.push(why ? `${t}: ${why}` : t) };
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  // Container finto: qui interessa solo l'ordine delle operazioni.
  const boxes = { RUN_DIR: "/run", APP: "/app", AGENT_DIR: "/agent", boxName: () => "yano-box", ensureBox() {}, writeFile() {}, killAgents: () => trace.push("killAgents") };
  // La pulizia dei processi orfani è iniettata: nei test non si tocca nessun processo vero.
  const procs = { killMarked: async (id) => void (cleaned.push(id), trace.push("killMarked")) };
  const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, boxes, procs, graceMs, log: () => {}, tickMs: 0, watch });
  const client = connect();
  const wait = (ms = 150) => new Promise((r) => setTimeout(r, ms));
  const call = async (msg) => (await request(client, msg, 5000)).data;
  await new Promise((r) => client.once("connect", r));
  await wait(200);
  const task = await call({ op: "create", project, title: "prova", team: "dev" });
  const planner = connect();
  const got = [];
  planner.on("message", (_t, p) => got.push(JSON.parse(p)));
  await planner.subscribeAsync(T.inbox(`${task.id}.backend`), { qos: 1 });
  await planner.send(T.presence(`${task.id}.backend`), { online: true }, { retain: true });
  await wait();
  // Tutto ciò che il motore spedisce, per controllare destinatari e ordine.
  const sent = [];
  const send = daemon.client.send.bind(daemon.client);
  daemon.client.send = (topic, payload, opts) => {
    sent.push({ topic, payload });
    if (payload?.type === "reap") trace.push("reap");
    return send(topic, payload, opts);
  };
  return {
    daemon, client, planner, call, task, got, alerts, cleaned, wait, T, sent, trace, boxes,
    beat: (state) => planner.send(T.activity(`${task.id}.backend`), state, { retain: true }),
    async close() {
      for (const c of [client, planner]) { try { c.end(true); } catch { /* già chiuso */ } }
      await daemon.stop().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test("agente fermo con incarico aperto: richiamato e poi bloccato con la diagnosi", { timeout: 30_000 }, async () => {
  const h = await harness({ watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
  const { task, daemon, got, call, alerts, wait } = h;
  daemon.tasks.get(task.id).advisor = null; // i test non dipendono dal modello scelto in team.json

  await h.beat({ at: Date.now(), busy: false, tool: "bash npm test", error: "timeout" });
  await wait();
  await daemon.guard();
  await wait();
  assert.ok(got.some((m) => m.type === "nudge" && m.brief.includes("INCARICO")), "richiamo con il testo dell'incarico");
  await daemon.guard();
  const status = await call({ op: "status", taskId: task.id });
  assert.deepEqual(status.blocked, ["plan"]);
  assert.match(status.blockReasons.plan, /fermo.*ultimo strumento: bash npm test.*ultimo errore: timeout/);
  assert.equal(alerts.length, 1);

  // Consulenze: concesse a chi esegue, con un tetto per passo, e registrate.
  await call({ op: "retry", taskId: task.id, note: "riprova" });
  const t = daemon.tasks.get(task.id);
  const ask = () => call({ op: "consult", taskId: task.id, role: "backend", assignmentId: t.assignments.backend.id, reason: "prova" });
  assert.equal((await ask()).allowed, false);
  t.advisor = { model: "forte", maxPerStep: 2, maxPerTask: 5 };
  const grant = await ask();
  assert.ok(grant.allowed && grant.brief.includes("INCARICO"));
  await call({ op: "consulted", taskId: task.id, consultId: grant.consultId, ok: true, model: "forte", usage: { input: 1, output: 1 } });
  assert.deepEqual(t.steps.plan.advisorModels, ["forte"]);
  await ask();
  assert.match((await ask()).why, /2 consulenze/);
  // Tempo scaduto: il motore chiede la consulenza da solo.
  got.length = 0;
  t.consults = [];
  t.assignments.backend.since = Date.now() - 11 * 60_000;
  await h.beat({ at: Date.now(), busy: true, tool: "", error: "" });
  await wait();
  await daemon.guard();
  await wait();
  assert.ok(got.some((m) => m.type === "advise" && /limite 10/.test(m.reason)));

  await h.close();
});

test("comando appeso: prima si chiude, l'advisor non si consulta; a passo finito i processi restano chiusi", { timeout: 30_000 }, async (ctx) => {
  const h = await harness({ graceMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 1, toolStuckMs: 1000, unstickGraceMs: 60_000, maxUnsticks: 1 } });
  // Il broker e il demone si chiudono anche se un'asserzione fallisce: niente processi appesi nei test.
  ctx.after(() => h.close());
  const { task, daemon, got, call, cleaned, wait } = h;
  const t = daemon.tasks.get(task.id);
  t.advisor = { model: "forte", maxPerStep: 2, maxPerTask: 5 };
  t.consults = [];
  // Incarico oltre il limite del passo: senza il comando appeso l'advisor sarebbe già stato chiamato.
  t.assignments.backend.since = Date.now() - 11 * 60_000;
  const since = Date.now() - 10 * 60_000;
  // Durante un comando appeso non arriva nessun evento: il battito resta quello dell'avvio.
  await h.beat({ at: since, busy: true, tool: "bash npm test", error: "", toolName: "bash", toolSince: since, toolCallId: "call_1" });
  await wait();
  await daemon.guard();
  await wait();
  const unstick = got.find((m) => m.type === "unstick");
  assert.ok(unstick, "il motore interrompe il comando");
  assert.equal(unstick.toolCallId, "call_1");
  assert.match(unstick.reason, /appeso da 10 min/);
  assert.match(unstick.text, /timeout esplicito|a pezzi/);
  assert.ok(!got.some((m) => m.type === "advise"), "niente consulenza finché il comando è appeso");

  // L'agente riparte: il comando non c'è più, la consulenza torna come in v3.
  got.length = 0;
  await h.beat({ at: Date.now(), busy: true, tool: "bash npm test", error: "" });
  await wait();
  await daemon.guard();
  await wait();
  assert.ok(got.some((m) => m.type === "advise" && /limite 10/.test(m.reason)));

  // Riavvio dell'agente: pulizia prima di riaprire la tab.
  cleaned.length = 0;
  await h.planner.send(h.T.presence(`${task.id}.backend`), { online: false }, { retain: true });
  await wait(300);
  await daemon.supervise();
  assert.ok(cleaned.includes(`${task.id}.backend`), `pulizia prima del riavvio: ${cleaned.join(",")}`);

  // Chiusura del task: stessa pulizia, per quell'id agente e non per nome comando.
  cleaned.length = 0;
  await call({ op: "close", taskId: task.id });
  assert.ok(cleaned.includes(`${task.id}.backend`), `pulizia a task chiuso: ${cleaned.join(",")}`);
});

test("una consulenza fallita non consuma il tetto, non lascia lezioni e si legge con i numeri", { timeout: 30_000 }, async (ctx) => {
  const h = await harness({ graceMs: 0 });
  // La memoria vera resta fuori: il servizio dei test non deve ricevere le lezioni finte.
  const memoryUrl = process.env.YANO_MEMORY_URL;
  process.env.YANO_MEMORY_URL = "http://127.0.0.1:9";
  ctx.after(() => { if (memoryUrl === undefined) delete process.env.YANO_MEMORY_URL; else process.env.YANO_MEMORY_URL = memoryUrl; h.close(); });
  const { task, daemon, call, wait } = h;
  const t = daemon.tasks.get(task.id);
  t.advisor = { model: "forte", maxPerStep: 2, maxPerTask: 5 };
  t.consults = [];
  t.memory = { enabled: true, written: [], queue: [] };
  const ask = () => call({ op: "consult", taskId: task.id, role: "backend", assignmentId: t.assignments.backend.id, reason: "prova" });
  const fail = (id, error = "503 {\"error\":{\"code\":\"OVERLOADED\"\}} (uscita 0, 2 tentativi, 3,0 s)") => call({ op: "consulted", taskId: task.id, consultId: id, ok: false, error });

  // In corso conta: con un solo posto, la seconda richiesta non passa finché la prima è aperta.
  t.advisor.maxPerStep = 1;
  const open = await ask();
  assert.ok(open.allowed);
  assert.match((await ask()).why, /finite le 1 consulenze di questo passo/);
  // Fallita: libera il posto subito, e non aggiunge modelli né lezioni in memoria.
  await fail(open.consultId);
  assert.deepEqual(t.steps.plan.advisorModels, [], "una fallita non aggiunge il modello al passo");
  assert.deepEqual(t.memory.written, []);
  assert.deepEqual(t.memory.queue, [], "una fallita non accoda lezioni");
  assert.match(t.log.at(-1).text, /^advisor non disponibile: 503 .*\(uscita 0, 2 tentativi, 3,0 s\)$/);
  assert.match(h.alerts.at(-1), /advisor non risponde: 503/);
  const again = await ask();
  assert.ok(again.allowed, "una fallita non consuma il tetto del passo");
  await fail(again.consultId);

  // Due fallite sullo stesso passo, con il tetto a 2: la terza è concessa.
  const third = await ask();
  assert.ok(third.allowed, third.why);
  // Riuscita: conta, e lascia il modello sul passo e la lezione in memoria.
  await call({ op: "consulted", taskId: task.id, consultId: third.consultId, ok: true, model: "forte", usage: { input: 1, output: 1 }, advice: "fai così" });
  assert.deepEqual(t.steps.plan.advisorModels, ["forte"]);
  // Progetto e ruolo: le due lezioni della consulenza riuscita. Dal contratto v26 non si scrivono
  // più dirette in `written`: finiscono in `queue` e solo una scrittura riuscita, con l'id del
  // servizio, le sposta fra i salvati. Qui il servizio non risponde (porta morta, di proposito):
  // quindi `written` resta vuoto e la coda tiene le due voci con i tentativi contati.
  // Il flush parte da solo (`void flush` dentro `remember`): si aspetta che il tentativo sia
  // registrato, senza fidarsi di un tempo fisso.
  for (let i = 0; i < 50 && !(t.memory.queue.length === 2 && t.memory.queue.every((q) => (q.attempts ?? 0) >= 1)); i += 1) await wait(100);
  assert.deepEqual(t.memory.written, [], "senza servizio non si dà per scritto niente");
  assert.equal(t.memory.queue.length, 2, "le due lezioni restano in coda");
  assert.deepEqual(t.memory.queue.map((q) => q.kind), ["consulenza", "consulenza"]);
  assert.deepEqual(t.memory.queue.map((q) => q.status), ["pending", "pending"], "sotto il limite si ritenta");
  assert.ok(t.memory.queue.every((q) => (q.attempts ?? 0) >= 1), "i tentativi falliti sono contati");
  // Riuscita, uscita, tetto del task: due fallite non lo consumano.
  t.advisor = { model: "forte", maxPerStep: 5, maxPerTask: 2 };
  t.consults = [];
  await fail((await ask()).consultId);
  await fail((await ask()).consultId);
  assert.ok((await ask()).allowed, "due fallite non consumano le consulenze del task");
});

test("il motore scrive agli agenti solo con inbox(): nei container cambia la radice", () => {
  // T.inbox punta a yano/agents/...: per un team in container l'agente ascolta sotto yano/teams/<team>.
  // L'unico uso lecito è la definizione di inbox(id), che aggiunge la radice giusta.
  const src = fs.readFileSync(new URL("../src/daemon.mjs", import.meta.url), "utf8");
  assert.equal(src.split("T.inbox(").length - 1, 1, "usa inbox(id) per cancel, reap e ogni messaggio a un agente");
});

test("riavvio in container: il reap parte prima di chiudere tab e processi", { timeout: 30_000 }, async (ctx) => {
  const h = await harness({ graceMs: 0 });
  ctx.after(() => h.close());
  const t = h.daemon.tasks.get(h.task.id);
  t.box = true;
  h.trace.length = 0;
  await h.planner.send(h.T.presence(`${t.id}.backend`), { online: false }, { retain: true });
  await h.wait(300);
  await h.daemon.supervise();
  const order = h.trace.slice(h.trace.indexOf("reap"));
  assert.deepEqual(order.slice(0, 4), ["reap", "closeTab", "killAgents", "killMarked"], h.trace.join(","));
  // E il reap va all'inbox giusta: sotto yano/teams/<team> per un task in container.
  assert.equal(h.sent.find((m) => m.payload?.type === "reap")?.topic, `yano/teams/dev/agents/${t.id}.backend/inbox`);
});

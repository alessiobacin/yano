// L'analista nel motore, con motore e MQTT veri su una porta effimera scelta dal sistema.
// `askAnalyst` e `deliver` finti: nessun modello e nessun Telegram vero, solo il giro completo.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-analyst-daemon-"));
process.env.YANO_HOME = path.join(tmp, "home");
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
const analyst = await import("../src/analyst.mjs");
const recurring = await import("../src/recurring.mjs");

const json = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2)); };
const configFile = path.join(HOME, "analyst.json");
const proposalsFile = path.join(HOME, "proposals.json");
const resultFile = path.join(HOME, "experiments", "e1", "result.json");

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const project = path.join(tmp, "progetto");
fs.mkdirSync(project, { recursive: true });
git(project, "init", "-b", "main");
git(project, "config", "user.email", "t@t");
git(project, "config", "user.name", "t");
fs.writeFileSync(path.join(project, "suite.mjs"), "console.log('# pass 1\\n# fail 0');\n");
fs.writeFileSync(path.join(project, "a.txt"), "a\n");
git(project, "add", "-A");
git(project, "commit", "-m", "init");

// La prova misurata che l'analista può citare: senza questo file la proposta va scartata.
json(resultFile, { experiment: "e1", hypothesis: "meno contesto costa meno", metric: "token a pagamento per funzione", baseline: { value: 12000, unit: "token", runs: 3, defects: 0, rounds: 1 }, variant: { value: 5200, unit: "token", runs: 3, defects: 0, rounds: 1 }, threshold: "variant ≤ 50% di baseline", passed: true });

const proposal = {
  title: "Compattazione a 80k invece di 110k", hypothesis: "meno contesto costa meno", metric: "token a pagamento",
  baseline: "soglia attuale 110k", threshold: "token -50%",
  numbers: { baseline: { value: 12000, unit: "token", runs: 3, defects: 0, rounds: 1 }, variant: { value: 5200, unit: "token", runs: 3, defects: 0, rounds: 1 }, measured: [resultFile] },
  saving: "14k token per task", risk: "basso", limits: "campione di 3 run",
};

const answers = [];
const sessions = [];
let nextProposal = proposal;
let nextHypotheses = [];
const askAnalyst = async ({ text }) => {
  sessions.push(text);
  return { text: JSON.stringify({ proposals: nextProposal ? [nextProposal] : [], hypotheses: nextHypotheses, news: [{ title: "un modello nuovo" }] }), usage: { input: 100, output: 50 } };
};
const deliver = async (text) => { answers.push(text); };

const fake = {
  agentCommand: real.agentCommand, launchScript: real.launchScript,
  openTab: ({ tab }) => ({ tab: `w:${tab}` }), closeTab: () => {}, alert: () => {}, panes: () => [], reportAgent: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };

json(configFile, {
  version: 1, enabled: true, at: "00:00", model: "group:kimi-k3.1-pro",
  caps: { tokensPerDay: 120000, proposalsPerRun: 2, newsPerRun: 2, experimentsPerDay: 1, runTimeoutMs: 5000 },
  web: { search: { url: "https://example.invalid/mcp" } }, project,
  spend: { day: null, input: 0, output: 0, runs: 0 }, lastRun: null, lastDay: null,
});

const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, log: () => {}, graceMs: 0, tickMs: 0, analyst: { askAnalyst, deliver } });
const client = connect();
const spy = connect();
await new Promise((r) => client.once("connect", r));
await new Promise((r) => spy.once("connect", r));
await new Promise((r) => setTimeout(r, 150));
const ORCH_INBOX = T.inbox("orchestrator");
await spy.subscribeAsync(ORCH_INBOX, { qos: 1 });
const toOrchestrator = [];
spy.on("message", (topic, payload) => { if (topic === ORCH_INBOX) toOrchestrator.push(JSON.parse(payload)); });

const call = async (msg) => {
  const r = await request(client, msg, 20_000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const op = (msg) => request(client, msg, 20_000);
const cfg = () => JSON.parse(fs.readFileSync(configFile, "utf8"));
const saveCfg = (patch) => json(configFile, { ...cfg(), ...patch });
const registry = () => JSON.parse(fs.readFileSync(proposalsFile, "utf8"));

after(async () => {
  client.end(true);
  spy.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("l'analisi parte una volta al giorno: messaggio con il costo, poi silenzio", async () => {
  await daemon.analystTick();
  assert.equal(sessions.length, 1, "una sola chiamata al modello");
  assert.equal(answers.length, 1);
  assert.match(answers[0], /yano — analisi del \d\d\/\d\d \(costo: 100 token in \/ 50 out\)/);
  assert.match(answers[0], /Compattazione a 80k/);
  assert.match(answers[0], /Novità \(non provate\)/);
  const items = registry().items;
  assert.equal(items[0].fingerprint, "swarm-free-models", "il seme esiste e non ha mandato messaggi");
  assert.equal(items[0].status, "hypothesis");
  const news = items.filter((i) => i.kind === "news");
  assert.equal(news.length, 1, "la novità resta nel registro");
  assert.ok(news[0].shownAt, "e si sa quando è stata mostrata");
  const measured = items.find((i) => i.kind !== "news" && i.status === "proposed");
  assert.ok(measured, "la proposta con numeri misurati è proposta");
  assert.match(measured.numbers.measured[0], /result\.json$/);
  assert.equal(cfg().lastDay, analyst.dayBefore(), "l'analisi sa quale giorno ha studiato");
  // Secondo giro, stesso giorno: niente messaggio, anche chiedendolo a mano.
  await daemon.analystTick();
  const again = await call({ op: "analyst", action: "run" });
  assert.equal(again.ran, false);
  assert.match(again.reason, /already analysed today/);
  assert.equal(sessions.length, 1);
  assert.equal(answers.length, 1);
});

test("tetto di token raggiunto: nessuna analisi, nessun messaggio, il rapporto lo dice", async () => {
  const today = analyst.localDay(new Date());
  saveCfg({ lastRun: null, spend: { day: today, input: 120000, output: 0, runs: 1 } });
  const r = await call({ op: "analyst", action: "run" });
  assert.equal(r.ran, false);
  assert.equal(r.reason, "tetto di token");
  assert.equal(answers.length, 1);
  const report = fs.readFileSync(path.join(HOME, "analyst", `${analyst.dayBefore()}.md`), "utf8");
  assert.match(report, /tetto di token/);
  saveCfg({ spend: { day: today, input: 0, output: 0, runs: 0 } });
});

test("una proposta uscita da un esperimento arriva al primo messaggio utile", async () => {
  const reg = registry();
  const late = analyst.addItem(reg, {
    title: "proposta da esperimento", hypothesis: "lo sciame costa meno", status: "proposed",
    numbers: { baseline: { value: 12000, unit: "token", runs: 3, defects: 0, rounds: 1 }, variant: { value: 5200, unit: "token", runs: 3, defects: 0, rounds: 1 }, delta: { value: -56.7 }, measured: [resultFile] },
    saving: "meta dei token", risk: "basso", limits: "un caso",
  });
  analyst.saveProposals(reg);
  saveCfg({ lastRun: null });
  await daemon.analystTick();
  assert.match(answers.at(-1), /proposta da esperimento/, "la proposta misurata arriva all'utente");
  assert.ok(registry().items.find((i) => i.id === late.id).shownAt, "e non si ripresenta");
});

test("le novità non si ripetono; la prova sotto soglia si annota con i numeri e non disturba", async () => {
  assert.ok(registry().items.find((i) => i.kind === "news")?.shownAt, "la novità è stata mostrata una volta");
  const before = answers.length;
  saveCfg({ lastRun: null });
  await daemon.analystTick();
  assert.equal(answers.length, before, "niente di nuovo: silenzio, nessun doppione");
  // Proposta con un result.json che non passa la soglia: registro discarded con i numeri.
  const below = path.join(HOME, "experiments", "e2", "result.json");
  json(below, { experiment: "e2", hypothesis: "meno contesto costa meno", metric: "token a pagamento per funzione", baseline: { value: 12000, unit: "token", runs: 3, defects: 0, rounds: 1 }, variant: { value: 9000, unit: "token", runs: 3, defects: 2, rounds: 3 }, threshold: "-50%", passed: false });
  nextProposal = { ...proposal, title: "prova sotto soglia", numbers: { ...proposal.numbers, measured: [below] } };
  saveCfg({ lastRun: null });
  await daemon.analystTick();
  nextProposal = proposal;
  const under = registry().items.find((i) => i.title === "prova sotto soglia");
  assert.equal(under.status, "discarded");
  assert.equal(under.numbers.variant.defects, 2, "i numeri misurati restano nel registro");
  assert.equal(answers.length, before, "sotto soglia non disturba l'utente");
});

test("una novità non si accetta: nessuna voce di coda, nessun task, rifiuto chiaro", async () => {
  const news = registry().items.find((i) => i.kind === "news");
  assert.ok(news, "la novità è nel registro dal giro precedente");
  const queueBefore = JSON.stringify(queue.load());
  const tasksBefore = [...daemon.tasks.keys()].sort();
  const proposalsBefore = fs.readFileSync(proposalsFile, "utf8");
  const sent = answers.length;
  await daemon.external.telegram(`accetta ${news.id}`);
  assert.equal(JSON.stringify(queue.load()), queueBefore, "la coda resta identica");
  assert.deepEqual([...daemon.tasks.keys()].sort(), tasksBefore, "nessun task creato");
  assert.equal(fs.readFileSync(proposalsFile, "utf8"), proposalsBefore, "registro intatto");
  const after = registry().items.find((i) => i.id === news.id);
  assert.equal(after.status, "proposed");
  assert.equal(after.queueId, null);
  assert.equal(after.answeredAt, null);
  assert.equal(answers.length, sent + 1, "l'utente riceve una risposta");
  assert.match(answers.at(-1), /a novelty is not a proposal that can be accepted/);
  // Anche per la via di ops.analyst: stessa guardia.
  const viaOp = await op({ op: "analyst", action: "answer", id: news.id, verdict: "accept" });
  assert.equal(viaOp.ok, false);
  assert.match(viaOp.error, /a novelty is not a proposal that can be accepted/);
});

test("risposta da Telegram: accetta crea la voce una volta e non arriva all'orchestratore", async () => {
  const target = registry().items.find((i) => i.kind !== "news" && i.status === "proposed");
  await daemon.external.telegram(`accetta ${target.id}`);
  const items = queue.load().items;
  assert.equal(items.length, 1);
  assert.equal(items[0].project, project);
  assert.equal(items[0].experiment, false);
  assert.match(items[0].brief, /Ipotesi:/);
  assert.equal(registry().items.find((i) => i.id === target.id).status, "accepted");
  assert.match(answers.at(-1), new RegExp(`${target.id} accettata`));
  assert.equal(toOrchestrator.some((m) => m.type === "telegram"), false, "la risposta non passa all'orchestratore");
  // Un messaggio normale continua ad arrivare all'orchestratore (quando è collegato).
  await client.publishAsync(T.presence("orchestrator"), JSON.stringify({ online: true }), { qos: 1 });
  await new Promise((r) => setTimeout(r, 100));
  await daemon.external.telegram("ciao, come va?");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(toOrchestrator.some((m) => m.type === "telegram"), true);
});

test("rifiuta e rimanda non creano voci; id sconosciuto risponde in chiaro", async () => {
  const reg = registry();
  const postponed = analyst.addItem(reg, { title: "idea rimandata", hypothesis: "h", status: "proposed" });
  analyst.saveProposals(reg);
  const before = queue.load().items.length;
  await daemon.external.telegram(`rimanda ${postponed.id}`);
  assert.equal(registry().items.find((i) => i.id === postponed.id).status, "postponed");
  assert.equal(queue.load().items.length, before);
  await daemon.external.telegram(`rifiuta ${postponed.id} perché costa troppo`);
  const rejected = registry().items.find((i) => i.id === postponed.id);
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.answer.note, "perché costa troppo");
  assert.match(answers.at(-1), /rifiutata/);
  await daemon.external.telegram("accetta p99");
  assert.match(answers.at(-1), /no proposal p99/);
});

test("una voce esperimento non parte con una voce normale in coda", async () => {
  const state = queue.load();
  const experiment = queue.add(state, { project, title: "esperimento", description: "prova misurata", experiment: true });
  queue.save(state);
  await daemon.promote();
  const after = queue.load();
  assert.equal(after.items.find((i) => i.id === experiment.id).status, "pending", "prima i task dell'utente");
});

test("un esperimento al giorno e uno solo in corso: il secondo aspetta", async () => {
  saveCfg({ caps: { ...cfg().caps, experimentsPerDay: 1 } });
  const state = queue.load();
  // Gli esperimenti lasciati indietro dai test precedenti non contano oggi.
  for (const i of state.items) if (i.experiment && i.status === "pending") i.status = "stopped";
  const a = queue.add(state, { project, title: "esperimento uno", description: "prova", experiment: true });
  const b = queue.add(state, { project, title: "esperimento due", description: "prova", experiment: true });
  queue.save(state);
  // I task dei test precedenti risultano finiti: i posti sono liberi.
  for (const t of daemon.tasks.values()) {
    for (const step of Object.values(t.steps)) step.status = "done";
    t.status = "done";
  }
  await daemon.promote();
  const after = queue.load();
  const statuses = [a, b].map((i) => after.items.find((x) => x.id === i.id).status);
  assert.equal(statuses.filter((s) => s !== "pending").length, 1, "uno solo parte: tetto di un esperimento al giorno");
  assert.equal(statuses.filter((s) => s === "pending").length, 1, "l'altro aspetta senza perdere il posto");
});

test("il rapporto resta in YANO_HOME, il repository vero non viene toccato", () => {
  assert.ok(fs.existsSync(path.join(HOME, "analyst")), "rapporti in $YANO_HOME");
  assert.ok(fs.existsSync(path.join(HOME, "proposals.json")));
  assert.equal(fs.statSync(path.join(HOME, "proposals.json")).mode & 0o777, 0o600);
  assert.equal(git(project, "status", "--porcelain"), "", "nessun file scritto nel progetto");
});

test("la pianificazione dell'analista non tocca recurring.json", async () => {
  const request0 = recurring.add("00:00", "controlla le note");
  recurring.runNow(request0.id);
  const before = fs.readFileSync(recurring.file, "utf8");
  saveCfg({ lastRun: null });
  await daemon.analystTick();
  assert.equal(fs.readFileSync(recurring.file, "utf8"), before, "recurring.json invariato");
  assert.ok(recurring.due(new Date()).some((r) => r.id === request0.id), "la richiesta ricorrente continua a valere");
});

test("ops.analyst: stato, statistiche, azioni sconosciute rifiutate", async () => {
  const status = await call({ op: "analyst", action: "status" });
  assert.equal(status.enabled, true);
  assert.equal(status.at, "00:00");
  assert.ok(Array.isArray(status.open));
  assert.ok(status.spend && status.caps);
  const stats = await call({ op: "analyst", action: "stats" });
  assert.equal(typeof stats.totals.runs, "number");
  const bad = await op({ op: "analyst", action: "nope" });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /unknown action: nope/);
  const at = await call({ op: "analyst", action: "at", value: "06:30" });
  assert.equal(at.at, "06:30");
  const budget = await call({ op: "analyst", action: "budget", value: 50000 });
  assert.equal(budget.caps.tokensPerDay, 50000);
  const proposals = await call({ op: "analyst", action: "proposals" });
  assert.ok(proposals.items.length >= 1);
});

test("un'ipotesi con un experiment manomesso non esce da experiments/ (QA: traversal)", async () => {
  nextProposal = null;
  nextHypotheses = [{ title: "ipotesi ostile", hypothesis: "prova inventata", metric: "token", baseline: "x", threshold: "-50%", experiment: "../../poc-evil" }];
  // L'orario può essere stato spostato dai test precedenti: qui conta solo che il giro parta.
  saveCfg({ lastRun: null, at: "00:00" });
  await daemon.analystTick();
  nextHypotheses = [];
  nextProposal = proposal;
  const hostile = registry().items.find((i) => i.title === "ipotesi ostile");
  assert.ok(hostile, "l'ipotesi è in registro");
  assert.equal(hostile.experiment, null, "il campo experiment non arriva dall'analista");
  // Accettandola il clone nasce comunque sotto experiments/, mai fuori.
  await daemon.external.telegram(`accetta ${hostile.id}`);
  const accepted = registry().items.find((i) => i.id === hostile.id);
  assert.equal(accepted.status, "accepted");
  assert.match(accepted.experiment, /^e\d+$/, "l'id lo assegna il codice");
  const clone = queue.load().items.find((i) => i.title === "ipotesi ostile");
  assert.ok(clone, "la voce di coda c'è");
  assert.equal(clone.experiment, true);
  assert.ok(clone.project.startsWith(path.join(HOME, "experiments") + path.sep), `clone dentro experiments/: ${clone.project}`);
  assert.equal(fs.existsSync(path.join(HOME, "poc-evil")), false, "niente cartelle fuori da experiments/");
});

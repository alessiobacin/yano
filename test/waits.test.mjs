// Le attese hanno sempre chi le chiude (analisi del 01/01/2027): richieste che non congelano il task, domande che non si
// riprovano a tempo, una scala di sblocco che arriva in fondo, accessi concessi solo col codice, corsia che si libera.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-attese-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
process.env.YANO_TESTS_CMD = "node suite.mjs";
const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");
const engine = await import("../src/engine.mjs");
const access = await import("../src/access.mjs");
const { createLane } = await import("../src/lane.mjs");
const { STUCK, decideStuck, trackWait } = await import("../src/unfreeze.mjs");
const { classify } = await import("../src/supervision.mjs");
const requests = await import("../src/requests.mjs");
const { HOME } = await import("../src/config.mjs");

const daemons = [];
after(async () => {
  for (const d of daemons) await d.stop();
  await new Promise((r) => aedes.close(r));
  await new Promise((r) => server.close(r));
});

const MIN = 60_000;
const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const mkProject = (name) => {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "suite.mjs"), "console.log('# pass 1\\n# fail 0');\n");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "init");
  return dir;
};
const ok = async () => ({ name: "x", ok: true });
async function boot({ servers = [], grants = {}, health = {}, herdr = {} } = {}) {
  // Un motore alla volta: due sullo stesso broker risponderebbero entrambi.
  while (daemons.length) await daemons.pop().stop();
  fs.rmSync(path.join(HOME, "tasks"), { recursive: true, force: true });
  const sent = [];
  const logs = [];
  const fake = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: ({ tab }) => ({ tab: `w:${tab}` }), closeTab: () => {}, alert: () => {}, panes: () => [], reportAgent: () => {}, ...herdr };
  const daemon = startDaemon({
    tests: { sandbox: false }, boxed: () => false, herdr: fake, log: (m) => logs.push(String(m)), graceMs: 0, tickMs: 0,
    health: { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {}, ...health },
    deliver: async (text) => void sent.push(text),
    credentials: {
      missing: async () => [], servers: () => servers,
      granted: (agent, name) => !!grants[agent]?.includes(name),
      grant: (team, roles, name) => { for (const r of roles) (grants[`${team}/${r}`] ??= []).push(name); },
    },
  });
  daemons.push(daemon);
  const client = connect();
  await new Promise((r) => client.once("connect", r));
  await new Promise((r) => setTimeout(r, 150));
  const op = (msg) => request(client, msg, 20_000);
  const call = async (msg) => { const r = await op(msg); if (!r.ok) throw new Error(r.error); return r.data; };
  const create = async (name, extra = {}) => daemon.tasks.get((await daemon.external.create({ project: mkProject(name), title: name, description: "y", team: "dev", ...extra })).id);
  return { daemon, op, call, create, sent, logs, grants };
}
const first = (task) => Object.values(task.assignments)[0];
// Il piano è stato approvato e i file dichiarati: manca solo il cancello dei percorsi.
const planned = (task) => {
  const a = first(task);
  delete task.assignments[a.role];
  Object.assign(task.steps[a.step], { status: "done", summary: "piano" });
  task.paths = ["a.txt"];
  delete task.admitted;
};

test("t229: un comando in attesa non congela il task, il passo dopo il piano parte", async () => {
  const { daemon, create } = await boot();
  const task = await create("congelato");
  planned(task);
  task.pending = { kind: "command", id: "r1", label: "[web1] iptables -L", command: "iptables -L", server: "web1", role: "cto", at: new Date().toISOString() };
  await daemon.gate();
  assert.equal(task.admitted, true, "il cancello lo ammette");
  assert.ok(Object.keys(task.assignments).length > 0, "qualcuno lavora senza aspettare la risposta");
  assert.equal(task.pending.id, "r1", "la richiesta resta aperta");
});

test("richieste: si chiudono con la consegna del passo e alla fine del task", async () => {
  const { daemon, call, create } = await boot();
  const task = await create("scadenza");
  const a = first(task);
  const guard = (command) => call({ op: "guard", taskId: task.id, role: a.role, server: "web1", command, why: "prova" });
  await guard("uno");
  await guard("due");
  // Ferma il passo con una domanda: le richieste restano, servono a lui.
  requests.expireRequests(task, (r) => r.command === "uno", "prova");
  assert.equal(task.pending, undefined);
  requests.settleRequests(task);
  assert.equal(task.pending.command, "due", "la seconda sale");
  // Un «sì» dato pensando alla prima non autorizza la seconda.
  await assert.rejects(call({ op: "approve", taskId: task.id, ok: true }), /say which request/);
  await call({ op: "approve", taskId: task.id, request: "r2", ok: true });
  assert.equal(task.approvals.at(-1).raw, "due");
  await guard("tre");
  await call({ op: "close", taskId: task.id });
  assert.equal(task.pending, undefined, "un task chiuso non chiede più niente");
  assert.ok(task.history.some((h) => h.type === "request_expired" && /tre/.test(h.text)));
  daemon.tasks.delete(task.id);
});

test("una domanda non si riprova a tempo: aspetta la risposta, con un promemoria solo", async () => {
  const { daemon, call, create, sent } = await boot();
  const task = await create("domanda");
  const a = first(task);
  await call({ op: "submit", taskId: task.id, role: a.role, result: { assignmentId: a.id, verdict: "needs_user", summary: "Quale colore?", models: ["m"] } });
  const t0 = Date.now();
  for (let m = 1; m <= 12 * 60; m += 1) await daemon.stuckTick(t0 + m * MIN);
  assert.equal(task.steps[a.step].status, "blocked");
  assert.equal(task.history.filter((h) => h.type === "retry").length, 0, "nessuna ripresa automatica in 12 ore");
  assert.ok(task.waits[a.step].askedAt, "il promemoria è partito una volta");
  void sent;
});

test("un blocco che non passa arriva al proprietario, anche se qualcuno riprova in mezzo", async () => {
  const { daemon, call, create } = await boot();
  const task = await create("scala");
  const step = first(task).step;
  const block = () => {
    const a = first(task);
    engine.submit(task, a.role, { assignmentId: a.id, verdict: "stalled", summary: "errore 503 del fornitore" });
  };
  block();
  const t0 = Date.now();
  let owner = null;
  let retries = 0;
  for (let m = 1; m <= 48 * 60 && owner === null; m += 1) {
    await daemon.stuckTick(t0 + m * MIN);
    if (task.steps[step].status !== "blocked") { retries += 1; await daemon.stuckTick(t0 + m * MIN + 1000); block(); }
    // L'orchestratore avvisato riprova la stessa cosa: prima questo azzerava il conto per sempre.
    if (task.waits?.[step]?.orch && !task.waits[step].seen) { task.waits[step].seen = true; await call({ op: "retry", taskId: task.id, note: "riprova" }); block(); }
    if (task.waits?.[step]?.owner) owner = m;
  }
  assert.ok(owner >= 150 && owner <= 155, `proprietario avvisato al minuto ${owner}`);
  assert.equal(retries, 2, "due riprese automatiche, non una ogni 20 minuti");
});

test("scala: stessa causa stesso conto, causa o consegna nuova da capo", () => {
  const task = { steps: { s: { status: "blocked", deliveries: 1 } } };
  const w = trackWait(task, "s", "provider", 1000);
  w.retries = 2;
  task.steps.s.status = "working";
  trackWait(task, "s", null, 2000);
  task.steps.s.status = "blocked";
  assert.equal(trackWait(task, "s", "provider", 3000).retries, 2);
  assert.equal(trackWait(task, "s", "permessi", 4000).retries, 0, "causa diversa");
  task.steps.s.deliveries = 2;
  assert.equal(trackWait(task, "s", "permessi", 5000).since, 5000, "il passo ha consegnato: si riparte");
  task.steps.s.status = "done";
  trackWait(task, "s", null, 6000);
  assert.equal(task.waits.s, undefined);
  assert.equal(decideStuck({ blockedMs: STUCK.tell, told: false }).type, "tell");
  assert.equal(decideStuck({ blockedMs: STUCK.owner - 1, waitsUser: true, ownerNotified: true }), null);
});

test("una domanda che parla di permessi su un server non è un guasto del container", () => {
  const q = { kind: "question" };
  assert.equal(classify("sudo su web1: permission denied, serve una decisione", q).cause, "domanda");
  assert.equal(classify("segreto non autorizzato per agent:remediation/fixer", q).cause, "accesso");
  assert.equal(classify("EACCES su /work/tasks/t228: file di uid 2005", q).cause, "permessi");
  assert.equal(classify("EACCES", null).cause, "permessi", "un blocco del motore resta com'era");
});

test("accesso a un server: richiesta col codice su Telegram, il lavoro riparte appena concesso", async () => {
  const s = await boot({ servers: [{ name: "web1", kind: "ssh" }, { name: "db9", kind: "ssh" }] });
  const { daemon, call, create, sent, logs, grants } = s;
  const task = await create("accesso");
  const a = first(task);
  const ask = () => call({ op: "guard", taskId: task.id, role: a.role, server: "web1", missing: "web1", access: true, why: "segreto non autorizzato\nper agent" });
  await ask();
  await ask();
  assert.equal(task.steps[a.step].status, "blocked");
  assert.equal(task.pending.access, `dev/${a.role}`);
  assert.equal(sent.length, 1, "un messaggio solo, non uno a tentativo");
  const code = /ACCESSO (\d{6})/.exec(sent[0])[1];
  // La consegna dell'agente non aggiunge una seconda domanda, e il tempo non fa ripartire niente.
  await call({ op: "submit", taskId: task.id, role: a.role, result: { assignmentId: a.id, verdict: "needs_user", summary: "manca l'accesso", models: ["m"] } });
  await daemon.stuckTick(Date.now() + 30 * MIN);
  await daemon.recheck();
  assert.equal(task.steps[a.step].status, "blocked");

  const wrong = code === "000000" ? "111111" : "000000";
  await daemon.external.telegram(`accesso ${wrong}`);
  assert.match(sent.at(-1), /codice non valido \(4 tentativi/);
  assert.equal(Object.keys(grants).length, 0);
  await daemon.external.telegram(`  Accesso ${code} `);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(grants[`dev/${a.role}`].includes("web1"));
  assert.ok(!JSON.stringify(grants).includes("db9"), "solo il server chiesto");
  assert.equal(task.pending, undefined);
  assert.notEqual(task.steps[a.step].status, "blocked", "riparte da solo");
  await daemon.external.telegram(`accesso ${code}`);
  assert.match(sent.at(-1), /nessuna richiesta di accesso aperta/, "il codice vale una volta");

  // Il codice non finisce dove un modello può leggerlo.
  const everywhere = logs.join("\n") + JSON.stringify(task) + (fs.existsSync(path.join(HOME, "outbox.json")) ? fs.readFileSync(path.join(HOME, "outbox.json"), "utf8") : "");
  assert.ok(!everywhere.includes(code));
});

test("accesso: dopo cinque codici sbagliati decadono tutti; una frase col codice dentro non concede", () => {
  const home = fs.mkdtempSync(path.join(tmp, "codici-"));
  const { request } = access.ask({ team: "ops", roles: ["a"], name: "web1" }, { home });
  assert.equal(access.parseCode(`va bene, accesso ${request.code} grazie`), null);
  const wrong = request.code === "000000" ? "000001" : "000000";
  for (let i = 0; i < access.MAX_TRIES; i++) assert.equal(access.redeem(wrong, { home }).ok, false);
  assert.equal(access.redeem(request.code, { home }).ok, false, "anche quello giusto non vale più");
  const late = access.ask({ team: "ops", roles: ["a"], name: "web1" }, { home }).request;
  assert.equal(access.redeem(late.code, { home, now: Date.now() + access.TTL_MS + 1 }).ok, false, "scaduto");
  assert.equal(fs.statSync(path.join(home, "access.json")).mode & 0o777, 0o600);
});

test("un server nominato nel brief che il team non può usare si chiede subito", async () => {
  const servers = [{ name: "web1", kind: "ssh" }, { name: "db9", kind: "ssh" }];
  const { create, sent } = await boot({ servers, grants: { "dev/backend": ["web1"] } });
  await create("brief", { description: "Il sito su DB9 è giù, web1 funziona" });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /dev chiede accesso a db9/);
});

test("corsia: chi aspetta fuori lascia passare gli altri e poi è di nuovo solo", async () => {
  const lane = createLane();
  const seen = [];
  let open;
  const long = new Promise((r) => (open = r));
  const a = lane.enter(async () => { seen.push("a1"); await lane.aside(() => long); seen.push("a2"); await new Promise((r) => setTimeout(r, 20)); seen.push("a3"); });
  const b = lane.enter(async () => { seen.push("b1"); await new Promise((r) => setTimeout(r, 10)); seen.push("b2"); });
  await b;
  assert.deepEqual(seen, ["a1", "b1", "b2"]);
  open();
  const c = lane.enter(async () => seen.push("c"));
  await Promise.all([a, c]);
  assert.ok(seen.indexOf("a3") === seen.indexOf("a2") + 1, "nessuno entra a metà");
  await assert.rejects(lane.enter(async () => { await lane.aside(async () => { throw new Error("giù"); }); }), /giù/);
  assert.equal(await lane.enter(async () => "libera"), "libera", "un errore non tiene la corsia");
});

test("una creazione lenta non ferma gli altri task", async () => {
  let release;
  let slow = false;
  const { daemon, op, create } = await boot({ health: { checkTeam: async () => { if (slow) await new Promise((r) => (release = r)); return []; } } });
  const task = await create("svelto");
  slow = true;
  const creating = create("lento");
  while (!release) await new Promise((r) => setTimeout(r, 10));
  const t0 = Date.now();
  const r = await op({ op: "close", taskId: task.id });
  assert.equal(r.ok, true, r.error);
  assert.equal(task.status, "cancelled");
  assert.ok(Date.now() - t0 < 2000, "risponde mentre l'altra creazione aspetta");
  slow = false;
  release();
  const late = await creating;
  assert.notEqual(late.id, task.id);
  assert.equal(daemon.tasks.size, 2);
});

test("agente che muore all'avvio: due volte lo stesso errore e ci si ferma, col motivo", async () => {
  const launches = [];
  const { daemon, create } = await boot({ herdr: { openTab: ({ tab, script }) => (launches.push(script), { tab: `w:${tab}` }), panes: () => [{ tab_id: "w:x", pane_id: "p" }], paneTail: () => "" } });
  const task = await create("muore");
  const a = first(task);
  const file = path.join(HOME, "run", `${task.id}.${a.role}.exit`);
  const die = () => fs.writeFileSync(file, '{"code":1,"secs":2}\n');
  // L'orchestratore parte per conto suo: qui conta solo questo agente.
  const mine = () => launches.filter((s) => s.endsWith(`${task.id}.${a.role}.sh`)).length;
  const before = mine();
  die();
  await daemon.supervise();
  assert.equal(mine(), before + 1, "la prima volta si riprova");
  die();
  await daemon.supervise();
  assert.equal(mine(), before + 1, "la seconda no");
  assert.equal(task.steps[a.step].status, "blocked");
  assert.match(task.steps[a.step].blockReason, /non parte: uscito con codice 1 dopo 2 s, stesso errore due volte/);
});

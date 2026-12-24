// Task in parallelo quando i file non si sovrappongono (contratto v17), motore e MQTT veri su
// una porta effimera. Progetti git finti; gli incarichi si consegnano
// direttamente via `submit`, senza agenti, così il gate è quello vero del motore.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Isolamento dall'ambiente agente: YANO_TEAM/token/topics reali farebbero rifiutare le op.
for (const k of ["YANO_TEAM", "YANO_TEAM_TOKEN", "YANO_TOPICS", "YANO_MQTT_USER", "YANO_MQTT_PASSWORD"]) delete process.env[k];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-parallel-"));
process.env.YANO_HOME = path.join(tmp, "home");
// Scansione finta: nessuno strumento reale (gitleaks/semgrep/osv) sui progetti finti.
const FIX = fileURLToPath(new URL("fixtures/scan/", import.meta.url));
process.env.YANO_SCAN_TOOLS = path.join(FIX, "tools.json");
process.env.YANO_SCAN_FAKE = path.join(FIX, "cases", "clean");
// La suite dei progetti finti non è quella di yano: un comando minimo, nessun tempo perso.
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
const { setParallelLimit } = await import("../src/limits.mjs");
const { mergeTask } = await import("../src/git.mjs");
const engine = await import("../src/engine.mjs");
// Tetti larghi per la fixture (t146): molti task vivi tra i casi, il default globale fermerebbe tutto.
setParallelLimit("maxParallelGlobal", 32);
setParallelLimit("maxParallelSameProject", 2); // 2 != default template (4): marcatore "configurato" per parallelConfigured (t146 D2)

const fake = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: ({ tab, script }) => (scripts.push({ tab, script }), { tab: `w:${tab}` }),
  closeTab: () => {},
  alert: () => {},
  panes: () => [],
  reportAgent: () => {},
};
const scripts = [];
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };

const clients = [];
let daemon;
let client;

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const mkProject = (name) => {
  const project = fs.mkdtempSync(path.join(tmp, `${name}-`));
  git(project, "init", "-b", "main");
  git(project, "config", "user.email", "t@t");
  git(project, "config", "user.name", "t");
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name, version: "0.0.0" }));
  fs.writeFileSync(path.join(project, "suite.mjs"), "console.log('# pass 1\\n# fail 0');\n");
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "init");
  return project;
};

const call = async (msg) => {
  const r = await request(client, msg, 20_000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const create = (project, title = "prova", extra = {}) => call({ op: "create", project, title, team: "dev", ...extra });
const taskOf = (created) => daemon.tasks.get(created.id);
const submit = (task, role, result) => call({ op: "submit", taskId: task.id, role, result });
const planDone = async (task, paths, extra = {}) => {
  await submit(task, "cto", { assignmentId: task.assignments.cto.id, verdict: "done", summary: "piano", frontend: "nessuna", paths, models: ["a"], tests: playbookProofs(task.playbook, extra.skip), ...extra });
  return submit(task, "reviewer", { assignmentId: task.assignments.reviewer.id, verdict: "approved", summary: "ok", models: ["b"] });
};
const workDone = (task, role, files = []) => submit(task, role, { assignmentId: task.assignments[role].id, verdict: "done", summary: "fatto", files, models: ["a"] });
const finish = (task) => {
  for (const step of Object.values(task.steps)) step.status = "done";
  task.status = "done";
};

daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, log: () => {}, graceMs: 0, tickMs: 0 });
client = connect();
clients.push(client);
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 150));

after(async () => {
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("due task dello stesso progetto con percorsi disgiunti sviluppano insieme", async () => {
  const project = mkProject("parallelo");
  const one = taskOf(await create(project, "prima"));
  const two = taskOf(await create(project, "seconda"));
  // I piani partono sempre, anche sugli stessi file: il confronto c'è dopo.
  assert.equal(one.steps.plan.status, "working");
  assert.equal(two.steps.plan.status, "working");
  assert.deepEqual(two.paused, { by: one.id, paths: [], reason: "dichiarazione mancante" });

  await planDone(one, ["src/a/"]);
  assert.equal(one.admitted, true);
  assert.equal(one.steps.backend.status, "working", "il primo sviluppa");
  assert.equal(two.paused ?? null, null, "la dichiarazione del primo è arrivata e i file sono disgiunti");
  assert.notEqual(two.steps.backend.status, "working", "il secondo aspetta di aver chiuso il suo piano");

  await planDone(two, ["src/b/"]);
  assert.equal(two.admitted, true);
  assert.equal(one.steps.backend.status, "working");
  assert.equal(two.steps.backend.status, "working", "file disgiunti: i due sviluppi convivono");
  assert.deepEqual(one.paths, ["src/a/"]);
  assert.deepEqual(two.paths, ["src/b/"]);
});

test("percorsi sovrapposti: il secondo resta fermo, nessuno sviluppo, e la coda dice perché", async () => {
  const project = mkProject("sovrapposti");
  const one = taskOf(await create(project, "prima"));
  const two = taskOf(await create(project, "seconda"));
  await planDone(one, ["src/queue.mjs", "docs/api-contract.md"]);
  await planDone(two, ["src/queue.mjs", "src/daemon.mjs"]);
  assert.deepEqual(two.paused, { by: one.id, paths: ["src/queue.mjs"], reason: "sovrapposizione" });
  assert.notEqual(two.steps.backend.status, "working", "nessun passo di sviluppo");
  assert.equal(two.assignments.backend, undefined);
  assert.equal(one.steps.backend.status, "working");

  // La coda lo dice: il fermo del task e il progetto occupato da un altro task.
  const state = queue.load();
  const item = queue.add(state, { project, title: "ferma" });
  Object.assign(item, { status: "started", taskId: two.id });
  const pending = queue.add(state, { project, title: "in attesa" });
  queue.save(state);
  const list = await call({ op: "queue", action: "list" });
  const waiting = (id) => list.items.find((i) => i.id === id).waiting;
  assert.deepEqual(waiting(item.id), { by: one.id, paths: ["src/queue.mjs"], reason: "sovrapposizione" }, "chi ferma e quali file");
  // Con il tetto stesso-progetto a 1 la voce in attesa risulta fermata dal progetto occupato.
  setParallelLimit("maxParallelSameProject", 1);
  const list1 = await call({ op: "queue", action: "list" });
  assert.deepEqual(list1.items.find((i) => i.id === pending.id).waiting, { by: one.id, paths: [], reason: "progetto occupato" });
  setParallelLimit("maxParallelSameProject", 2); // 2 != default template (4): marcatore "configurato" per parallelConfigured (t146 D2)
  assert.equal(list.items.find((i) => i.id === item.id).status, "started", "il fermo non ferma la voce");
});

test("politica ask (t146): il secondo resta fermo con pending overlap; l'approvazione dell'utente lo sblocca", async () => {
  setParallelLimit("overlapPolicy", "ask");
  try {
    const project = mkProject("chiedi");
    const one = taskOf(await create(project, "prima"));
    const two = taskOf(await create(project, "seconda"));
    await planDone(one, ["src/a.mjs"]);
    await planDone(two, ["src/a.mjs"]);
    assert.deepEqual(two.paused, { by: one.id, paths: ["src/a.mjs"], reason: "sovrapposizione" });
    assert.equal(two.pending?.kind, "overlap", "la domanda all'utente è registrata");
    assert.equal(two.steps.backend.status, "pending", "nessuno sviluppo prima dell'ok");

    await call({ op: "approve", taskId: two.id, ok: true, by: "ale" });
    assert.equal(two.overlapApproved?.by, one.id, "l'ok è registrato con chi ferma");
    assert.equal(two.pending, undefined);
    await daemon.gate();
    assert.equal(two.paused ?? null, null, "sbloccato");
    assert.equal(two.steps.backend.status, "working");
  } finally { setParallelLimit("overlapPolicy", "wait"); }
});

test("politica ask (t146): il no dell'utente tiene il secondo fermo", async () => {
  setParallelLimit("overlapPolicy", "ask");
  try {
    const project = mkProject("chiedi-no");
    const one = taskOf(await create(project, "prima"));
    const two = taskOf(await create(project, "seconda"));
    await planDone(one, ["src/a.mjs"]);
    await planDone(two, ["src/a.mjs"]);
    assert.equal(two.pending?.kind, "overlap");
    await call({ op: "approve", taskId: two.id, ok: false, by: "ale" });
    assert.equal(two.overlapDeniedBy, one.id);
    await daemon.gate();
    assert.equal(two.paused?.reason, "sovrapposizione", "resta fermo senza nuova domanda");
    assert.equal(two.pending, undefined, "il no è definitivo per questa coppia");
  } finally { setParallelLimit("overlapPolicy", "wait"); }
});

test("tetto stesso-progetto: col cap a 2 due task disgiunti lavorano, il terzo resta fermo (review)", async () => {
  const project = mkProject("cap-progetto");
  const one = taskOf(await create(project, "prima"));
  const two = taskOf(await create(project, "seconda"));
  const three = taskOf(await create(project, "terza"));
  await planDone(one, ["src/a/"]);
  await planDone(two, ["src/b/"]);
  await planDone(three, ["src/c/"]);
  assert.equal(one.steps.backend.status, "working");
  assert.equal(two.steps.backend.status, "working", "il secondo è dentro il tetto stesso-progetto (2)");
  assert.deepEqual(three.paused, { by: one.id, paths: [], reason: "limite progetto" });
  assert.notEqual(three.steps.backend.status, "working", "il terzo aspetta fuori dal tetto");
  finish(one);
  finish(two);
  await daemon.gate();
  assert.equal(three.paused ?? null, null, "liberato appena i primi due finiscono");
  finish(three);
  await daemon.gate();
});

test("politica ask (review): gate ripetuto col pending aperto non fa una seconda domanda", async () => {
  setParallelLimit("overlapPolicy", "ask");
  try {
    const project = mkProject("ask-gate");
    const one = taskOf(await create(project, "prima"));
    const two = taskOf(await create(project, "seconda"));
    await planDone(one, ["src/a.mjs"]);
    await planDone(two, ["src/a.mjs"]);
    const domanda = two.pending;
    assert.equal(domanda?.kind, "overlap");
    const records = two.history.filter((h) => h.type === "paused").length;
    await daemon.gate();
    await daemon.gate();
    assert.equal(two.pending, domanda, "la stessa domanda resta aperta, nessuna seconda");
    assert.ok(two.history.filter((h) => h.type === "paused").length <= records + 1, "nessun nuovo fermo registrato a ogni giro");
    assert.equal(two.steps.backend.status, "pending", "non è partito");
    finish(one);
    finish(two);
    await daemon.gate();
  } finally { setParallelLimit("overlapPolicy", "wait"); }
});

test("solo il tetto globale configurato (review): limits set maxParallelGlobal=1 ferma il secondo su un altro progetto", async () => {
  // Chiudo i task vivi dei casi precedenti: con tetto globale 1 occupererebbero il posto.
  for (const t of daemon.tasks.values()) finish(t);
  await daemon.gate();
  setParallelLimit("maxParallelGlobal", 1);
  try {
    const one = taskOf(await create(mkProject("glob-a"), "prima"));
    const two = taskOf(await create(mkProject("glob-b"), "seconda"));
    await planDone(one, ["src/a/"]);
    await planDone(two, ["src/b/"]);
    assert.equal(one.steps.backend.status, "working");
    assert.equal(two.paused?.reason, "limite globale", "il tetto globale da limits.json è applicato anche senza queue max");
  } finally { setParallelLimit("maxParallelGlobal", 32); }
});

test("rebase end-to-end (review): start-and-review, il primo mergia, il secondo ribasa e trova il conflitto", async () => {
  setParallelLimit("overlapPolicy", "start-and-review");
  try {
    const project = mkProject("rebase");
    const one = taskOf(await create(project, "prima"));
    const two = taskOf(await create(project, "seconda"));
    await planDone(one, ["a.txt"]);
    await planDone(two, ["a.txt"]);
    assert.equal(one.steps.backend.status, "working");
    assert.equal(two.steps.backend.status, "working", "stessi file ma politica start-and-review: partono insieme");
    // Modifiche conflittuali allo stesso file, in worktree diversi.
    fs.writeFileSync(path.join(one.worktree, "a.txt"), "da uno\n");
    fs.writeFileSync(path.join(two.worktree, "a.txt"), "da due\n");
    await workDone(one, "backend", ["a.txt"]);
    await workDone(two, "backend", ["a.txt"]);
    for (const t of [one, two]) await submit(t, "reviewer", { assignmentId: t.assignments.reviewer.id, verdict: "approved", summary: "ok", models: ["b"] });
    // Merge vero coi worktree dei due task del daemon: il primo entra pulito su main,
    // il secondo ribasa sul primo, trova il conflitto e lo registra per il revisore, senza perdere il suo lavoro.
    // mergeTask può prima integrare le novità di main e chiedere un secondo giro: riprovo finché decide.
    const mergeUntilDecided = async (t) => { let r = await mergeTask(t); for (let i = 0; i < 3 && r.kind === "updated"; i++) r = await mergeTask(t); return r; };
    const first = await mergeUntilDecided(one);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(fs.readFileSync(path.join(project, "a.txt"), "utf8"), "da uno\n", "main tiene la modifica del primo");
    const r = await mergeUntilDecided(two);
    assert.equal(r.ok, false);
    assert.equal(r.kind, "conflict", "il ribasamento del secondo sul primo fa emergere il conflitto");
    engine.merged(two, "merge", { ok: false, kind: r.kind, detail: r.detail ?? "conflitto" });
    assert.equal(two.steps.merge.fix?.kind, "conflict", "il conflitto finisce sul passo merge, dove lo vede il revisore");
    assert.ok(two.history.some((h) => h.type === "merge_problem"), "il conflitto è registrato nella storia del task");
    assert.equal(fs.readFileSync(path.join(two.worktree, "a.txt"), "utf8"), "da due\n", "il lavoro del secondo è intatto per chi lo risolve");
    assert.equal(git(two.worktree, "status", "--porcelain"), "", "nessun merge a metà nel worktree del secondo");
  } finally { setParallelLimit("overlapPolicy", "wait"); }
});

test("dichiarazione mancante: il successivo aspetta e riparte da solo appena arriva il piano", async () => {
  const project = mkProject("mancante");
  const one = taskOf(await create(project, "prima"));
  const two = taskOf(await create(project, "seconda"));
  assert.equal(two.paused.reason, "dichiarazione mancante");
  // Il piano del primo si chiude su file disgiunti: il secondo è libero di lavorare.
  await planDone(one, ["src/a/"]);
  assert.equal(two.paused ?? null, null);
  await planDone(two, ["src/b/"]);
  assert.equal(two.steps.backend.status, "working", "riparte da solo, senza intervento");
});

test("un file non dichiarato, scoperto dal diff, ferma il secondo senza perdere il commit", async () => {
  const project = mkProject("non-dichiarato");
  const one = taskOf(await create(project, "prima"));
  const two = taskOf(await create(project, "seconda"));
  await planDone(one, ["src/a/"]);
  await planDone(two, ["src/b/"]);
  assert.equal(two.steps.backend.status, "working");

  const file = "src/a/raccolto.js";
  fs.mkdirSync(path.join(two.worktree, "src", "a"), { recursive: true });
  fs.writeFileSync(path.join(two.worktree, file), "export const raccolto = 1;\n");
  await workDone(two, "backend", [file]);
  // Il commit lo fa yano quando il revisore approva: da lì il diff dice cosa il task ha toccato.
  await submit(two, "reviewer", { assignmentId: two.assignments.reviewer.id, verdict: "approved", summary: "ok", models: ["b"] });
  assert.deepEqual(two.paused, { by: one.id, paths: [file], reason: "sovrapposizione" }, "il diff ha scoperto il file non dichiarato");
  assert.ok(two.touched.includes(file), "i file toccati sono aggiornati");
  assert.match(git(two.worktree, "log", "--pretty=%s"), /yano\(backend\)/, "il commit resta sul ramo");

  // Il primo finisce: il secondo riparte dallo stesso passo, lavoro intatto.
  const round = two.steps.backend.round;
  finish(one);
  await daemon.gate();
  assert.equal(two.paused ?? null, null);
  assert.equal(two.steps.backend.round, round, "round intatto");
  assert.match(git(two.worktree, "log", "--pretty=%s"), /yano\(backend\)/, "nessun reset");
});

test("porte, cartella temporanea e ambiente sono diversi per ogni task", async () => {
  const a = taskOf(await create(mkProject("porte-a"), "a"));
  const b = taskOf(await create(mkProject("porte-b"), "b"));
  assert.notEqual(a.port, b.port, "due task vivi non condividono la porta");
  for (const t of [a, b]) {
    assert.equal((t.port - 3100) % 10, 0, "porta nella forma 3100+10k");
    // Fuori dalla HOME di yano: risalire con `..` non porta a `secrets.json`.
    assert.equal(t.tmp, path.join(os.tmpdir(), "yano-tmp", t.id));
    assert.ok(path.relative(HOME, t.tmp).startsWith(".."));
    assert.equal(fs.existsSync(t.tmp), true, "cartella temporanea del task creata");
  }
  // L'agente sa chi è: id, porta, cartella temporanea e nome del database di prova.
  // launchScript scrive un file .sh con gli export: si legge quello che l'agente riceve davvero.
  const script = scripts.map((s) => fs.readFileSync(s.script, "utf8")).join("\n");
  for (const t of [a, b]) {
    for (const line of [`YANO_TASK_ID='${t.id}'`, `YANO_TASK_PORT='${t.port}'`, `YANO_TASK_TMP='${t.tmp}'`, `YANO_TASK_DB='yano_${t.id}'`]) {
      assert.ok(script.includes(line), `manca ${line} nell'ambiente dell'agente`);
    }
  }
});

test("un task vecchio senza percorsi non ferma il motore né gli altri progetti", async () => {
  const project = mkProject("vecchio");
  const old = taskOf(await create(project, "senza percorsi"));
  for (const step of Object.values(old.steps)) step.status = "done";
  old.status = "running";
  old.steps.merge.status = "pending";
  delete old.paths;
  delete old.admitted;
  const later = taskOf(await create(project, "dopo un vecchio"));
  assert.equal(later.paused.reason, "dichiarazione mancante", "attesa prudente, non stallo");
  // Un altro progetto non c'entra niente e lavora.
  const elsewhere = taskOf(await create(mkProject("altrove"), "altro progetto"));
  await planDone(elsewhere, ["src/altro/"]);
  assert.equal(elsewhere.admitted, true);
  assert.equal(elsewhere.steps.backend.status, "working");
});

test("la suite del task gira con TMPDIR della sua cartella temporanea", async () => {
  const project = mkProject("tmpdir");
  // La suite del progetto finto scrive dove crede di poter scrivere: la cartella del task.
  fs.writeFileSync(path.join(project, "suite.mjs"), `import fs from "node:fs";\nfs.writeFileSync("suite-tmpdir.txt", process.env.TMPDIR ?? "");\nconsole.log("# pass 1\\n# fail 0");\n`);
  git(project, "add", "-A");
  git(project, "commit", "-m", "suite che guarda TMPDIR");
  const t = taskOf(await create(project, "tmpdir"));
  // Un revisore finto si collega: la suite la esegue il motore prima di consegnargli l'incarico.
  const agent = connect();
  clients.push(agent);
  await new Promise((r) => agent.once("connect", r));
  await agent.subscribeAsync(T.inbox(`${t.id}.reviewer`), { qos: 1 });
  await submit(t, "cto", { assignmentId: t.assignments.cto.id, verdict: "done", summary: "piano", frontend: "nessuna", paths: ["src/t/"], models: ["a"], tests: playbookProofs(t.playbook) });
  // Il revisore si ricollega sulla sessione del passo: adesso il motore esegue la suite del task.
  await agent.send(T.presence(`${t.id}.reviewer`), { online: true }, { retain: true });
  // writeFileSync crea il file prima di scriverlo: si aspetta il contenuto, non solo l'esistenza.
  const suiteTmp = path.join(t.worktree, "suite-tmpdir.txt");
  const readTmp = () => { try { return fs.readFileSync(suiteTmp, "utf8").trim(); } catch { return ""; } };
  for (const end = Date.now() + 5000; !readTmp() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
  assert.equal(readTmp(), t.tmp);
});

test("una modifica non committata a un file dichiarato da un altro ferma il secondo, senza perdere niente", async () => {
  const project = mkProject("non-committato");
  const one = taskOf(await create(project, "prima"));
  const two = taskOf(await create(project, "seconda"));
  await planDone(one, ["a.txt"]);
  await planDone(two, ["src/b/"]);
  assert.equal(two.steps.backend.status, "working");
  // Il secondo tocca `a.txt` senza committare: il gate lo deve vedere lo stesso.
  const file = path.join(two.worktree, "a.txt");
  fs.writeFileSync(file, "modifica non committata\n");
  await daemon.gate();
  assert.ok(two.touched.includes("a.txt"), `toccati: ${JSON.stringify(two.touched)}`);
  assert.deepEqual(two.paused, { by: one.id, paths: ["a.txt"], reason: "sovrapposizione" });
  assert.equal(fs.readFileSync(file, "utf8"), "modifica non committata\n", "nessun reset, nessun checkout");
});

test("prova dichiarata che fallisce rimanda il passo all'agente, non lo lascia in waiting_proof", async () => {
  const project = mkProject("prova-fallita");
  const t = taskOf(await create(project, "prova fallita"));
  await submit(t, "cto", { assignmentId: t.assignments.cto.id, verdict: "done", summary: "piano", frontend: "nessuna", paths: ["src/"], models: ["a"], tests: [{ step: "backend", command: "node --test test/inesistente.test.mjs", expected: "exit 0: i test passano" }] });
  await submit(t, "reviewer", { assignmentId: t.assignments.reviewer.id, verdict: "approved", summary: "ok", models: ["b"] });
  await workDone(t, "backend", ["src/a.mjs"]);
  const end = Date.now() + 5000;
  while (t.steps.backend.status === "waiting_proof" && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  assert.notEqual(t.steps.backend.status, "waiting_proof", "la prova fallita non può bloccare il passo per sempre");
  assert.match(t.log.map((e) => e.text).join("\n"), /proof not compliant/);
  assert.ok(["queued", "working"].includes(t.steps.backend.status), `la prova fallita torna all'agente, non si blocca: ${t.steps.backend.status}`);
});

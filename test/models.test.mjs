// Livelli dei modelli (contratto v32): un solo posto, la vista risolta, il comando e la semina.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-models-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
// Broker vero e su una porta libera: il motore del test parla MQTT come quello di produzione.
const { Aedes } = await import("aedes");
const { createServer } = await import("node:net");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;
const config = await import("../src/config.mjs");
const { DEFAULT_LEVELS, loadLevels, saveLevels, levelsFile, levelsErrors, resolveTeam, modelRuleErrors, loadTeam, loadPlaybook, setModel, seedLevels, snapshotModels } = config;
const { potential } = await import("../src/development.mjs");

const write = (file, text) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
// Un team fuori dalla repo: gli stessi percorsi di `~/yano-work/teams` (contratto v32, B).
const outside = (name, team, playbook = "feature") => {
  write(path.join(tmp, "work", "teams", name, "team.json"), JSON.stringify({ name, label: name, playbook, ...team }));
};
// Lista e sonda finte: i test non chiamano la rete (contratto v32, C).
const served = ["group:kimi-k3.1-pro", "opencode-go:muse-spark-1.3-contributor", "opencode-go:deepseek-v4.1-flash", "group:altro", "group:gratis:free", "group:gratis:free@evilacct"];
const deps = (extra = {}) => ({ listModels: async () => served, probeModel: async () => ({ ok: true, name: "modello", detail: "risponde" }), ...extra });

test("loadLevels: file assente o chiave mancante → valori di partenza; version o JSON rotto → errore", () => {
  fs.rmSync(levelsFile, { force: true });
  assert.deepEqual(loadLevels(), DEFAULT_LEVELS);
  write(levelsFile, JSON.stringify({ version: 1, manager: "group:altro" }));
  assert.equal(loadLevels().manager, "group:altro");
  assert.equal(loadLevels().orchestrator, DEFAULT_LEVELS.orchestrator);
  assert.deepEqual(loadLevels().workers, DEFAULT_LEVELS.workers);
  write(levelsFile, JSON.stringify({ version: 2, manager: "group:altro" }));
  assert.throws(() => loadLevels(), /version 2 not supported/);
  write(levelsFile, "{ rotto");
  assert.throws(() => loadLevels(), /is not valid JSON/);
  fs.rmSync(levelsFile, { force: true });
});

test("un team con soli livelli si risolve: capo = manager, autori, controllori, advisor", () => {
  const team = loadTeam("dev");
  const playbook = loadPlaybook("feature");
  assert.ok(Object.values(team.agents).every((a) => !a.model && a.level), "dev dichiara i livelli, non i modelli");
  const view = resolveTeam(team, playbook, DEFAULT_LEVELS);
  assert.equal(view.agents.cto.model, DEFAULT_LEVELS.manager);
  for (const role of ["backend", "frontend"]) assert.equal(view.agents[role].model, DEFAULT_LEVELS.workers[1], role);
  for (const role of ["reviewer", "qa", "security"]) assert.equal(view.agents[role].model, DEFAULT_LEVELS.workers[0], role);
  assert.equal(view.advisor.model, DEFAULT_LEVELS.advisor);
  assert.equal(view.manager, DEFAULT_LEVELS.manager);
  assert.deepEqual(modelRuleErrors(view, playbook), []);
});

test("un modello esplicito vince sul livello; se rompe il controllo incrociato il task non parte", () => {
  const team = structuredClone(loadTeam("dev"));
  const playbook = loadPlaybook("feature");
  team.agents.reviewer.model = "group:altro";
  assert.equal(resolveTeam(team, playbook, DEFAULT_LEVELS).agents.reviewer.model, "group:altro");
  // Due eccezioni che coincidono: la colorazione non può rimediare, il task non parte.
  team.agents.backend.model = "group:altro";
  team.agents.reviewer.model = "group:altro";
  const errors = modelRuleErrors(resolveTeam(team, playbook, DEFAULT_LEVELS), playbook);
  assert.ok(errors.some((e) => /backend: backend and reviewer use the same model \(group:altro\)/.test(e)), errors.join("; "));
});

test("senza livello vale l'inferenza: escalateTo è il manager, gli altri lavoratori — anche fuori dalla repo", () => {
  const roles = ["cto", "backend", "frontend", "reviewer", "qa", "security"];
  outside("fuori", { agents: Object.fromEntries(roles.map((r) => [r, { prompt: `${r}.md` }])) });
  const team = loadTeam("fuori");
  const view = resolveTeam(team, loadPlaybook("feature"), DEFAULT_LEVELS);
  assert.equal(view.agents.cto.model, DEFAULT_LEVELS.manager, "escalateTo inferito manager");
  assert.equal(view.agents.backend.model, DEFAULT_LEVELS.workers[1]);
  assert.equal(view.agents.reviewer.model, DEFAULT_LEVELS.workers[0]);
  assert.deepEqual(config.teamRuleErrors(team, DEFAULT_LEVELS), []);
});

test("modelli lavoratori insufficienti: la risoluzione dice quali ruoli restano scoperti", () => {
  const team = loadTeam("dev");
  const playbook = loadPlaybook("feature");
  assert.throws(() => resolveTeam(team, playbook, { ...DEFAULT_LEVELS, workers: [DEFAULT_LEVELS.workers[0]] }), /more than 1 worker models are required: reviewer, qa, security/);
});

test("livelli: gratuiti vietati a orchestratore, manager e advisor; lavoratori distinti e non vuoti", () => {
  assert.deepEqual(levelsErrors(DEFAULT_LEVELS), []);
  const free = { ...DEFAULT_LEVELS, manager: "group:gratis:free" };
  assert.deepEqual(levelsErrors(free), ["model group:gratis:free is free: orchestrator, manager and advisor need a more capable model"]);
  // Lo stesso modello gratuito con il suffisso @account: `bareModel` lo toglie, quindi è sempre gratuito.
  for (const k of ["orchestrator", "manager", "advisor"]) {
    for (const spell of ["group:gratis:free", "group:gratis:free@evilacct"]) {
      const errors = levelsErrors({ ...DEFAULT_LEVELS, [k]: spell });
      assert.deepEqual(errors, [`model ${spell} is free: orchestrator, manager and advisor need a more capable model`], `${k} ${spell}`);
    }
  }
  // Un lavoratore gratuito resta ammesso.
  assert.deepEqual(levelsErrors({ ...DEFAULT_LEVELS, workers: ["group:gratis:free"] }), []);
  assert.ok(levelsErrors({ ...DEFAULT_LEVELS, orchestrator: "llmproxy" }).some((e) => /an explicit model is required/.test(e)));
  assert.deepEqual(levelsErrors({ ...DEFAULT_LEVELS, workers: [DEFAULT_LEVELS.workers[0], DEFAULT_LEVELS.workers[0]] }), ["at least one worker model is required, without duplicates"]);
  assert.deepEqual(levelsErrors({ ...DEFAULT_LEVELS, workers: [] }), ["at least one worker model is required, without duplicates"]);
});

test("yano model set manager: tutto o niente, e la sonda solo sui valori cambiati", async () => {
  saveLevels(DEFAULT_LEVELS);
  const before = fs.readFileSync(levelsFile, "utf8");
  const fail = async (args, re, extra = {}) => {
    await assert.rejects(() => setModel(args, deps(extra)), re);
    assert.equal(fs.readFileSync(levelsFile, "utf8"), before, `nessuna scrittura dopo ${args.join(" ")}`);
  };
  await fail(["manager", "group:gratis:free"], /is free/);
  await fail(["manager", "group:gratis:free@evilacct"], /model group:gratis:free@evilacct is free/);
  await fail(["advisor", "group:gratis:free@evilacct"], /is free/);
  await fail(["orchestrator", "group:gratis:free@evilacct"], /is free/);
  await fail(["manager", "inventato"], /model not available: inventato/);
  await fail(["advisor", "muse-spark-1.3-contributor"], /the change would break the cross-check: dev: advisor and reviewer \(who checks\) use the same model/);
  await fail(["manager", "group:altro"], /the model does not answer as required: muto/, { probeModel: async () => ({ ok: false, detail: "muto" }) });
  await fail(["manager", "group:altro"], /model list not readable: giù/, { listModels: async () => { throw new Error("giù"); } });
  await fail(["sconosciuto", "group:altro"], /unknown level: sconosciuto \(orchestrator, manager, workers, advisor\)/);
  await fail(["workers"], /at least one worker model is required, without duplicates/);
  await fail(["groups", "cto", "group:altro"], /unknown team: groups/);

  // Nome secco: basta se è univoco.
  const probed = [];
  const message = await setModel(["manager", "altro"], deps({ probeModel: async (m) => (probed.push(m), { ok: true, detail: "ok" }) }));
  assert.equal(message, "manager -> group:altro");
  assert.deepEqual(probed, ["group:altro"]);
  assert.equal(loadLevels().manager, "group:altro");
  assert.equal(loadLevels().workers[0], DEFAULT_LEVELS.workers[0]);
  assert.ok(!fs.existsSync(`${levelsFile}.tmp`), "la scrittura è atomica");
  assert.equal(fs.statSync(levelsFile).mode & 0o777, 0o600, "levels.json leggibile solo da te");
});

test("yano model set workers: doppioni rifiutati, un modello solo non basta, un elenco buono passa", async () => {
  saveLevels(DEFAULT_LEVELS);
  await assert.rejects(() => setModel(["workers", "muse-spark-1.3-contributor", "opencode-go:muse-spark-1.3-contributor"], deps()), /at least one worker model is required, without duplicates/);
  await assert.rejects(() => setModel(["workers", "deepseek-v4.1-flash"], deps()), /the change would break the cross-check: dev: more than 1 worker models are required: reviewer, qa, security/);
  const message = await setModel(["workers", "deepseek-v4.1-flash", "muse-spark-1.3-contributor"], deps());
  assert.match(message, /^workers -> opencode-go:deepseek-v4.1-flash, opencode-go:muse-spark-1.3-contributor$/);
  assert.deepEqual(loadLevels().workers, ["opencode-go:deepseek-v4.1-flash", "opencode-go:muse-spark-1.3-contributor"]);
  saveLevels(DEFAULT_LEVELS);
});

test("yano model set <team> <ruolo>: eccezione in ~/.yano, levels.json non si tocca", async () => {
  saveLevels(DEFAULT_LEVELS);
  outside("prova", { agents: { cto: { level: "manager", prompt: "a.md" }, backend: { level: "worker", prompt: "b.md" }, frontend: { level: "worker", prompt: "b.md" }, reviewer: { level: "worker", prompt: "c.md" }, qa: { level: "worker", prompt: "c.md" }, security: { level: "worker", prompt: "c.md" } } });
  const levels = fs.readFileSync(levelsFile, "utf8");
  const teamFile = path.join(tmp, "work", "teams", "prova", "team.json");
  const original = fs.readFileSync(teamFile, "utf8");
  await assert.rejects(() => setModel(["prova", "reviewer", "group:kimi-k3.1-pro"], deps()), /the change would break the cross-check: advisor and reviewer \(who checks\) use the same model/);
  await assert.rejects(() => setModel(["prova", "nessuno", "deepseek-v4.1-flash"], deps()), /unknown role: nessuno/);
  assert.equal(fs.readFileSync(teamFile, "utf8"), original, "nessuna modifica parziale");

  await setModel(["prova", "reviewer", "group:altro"], deps());
  assert.equal(fs.readFileSync(teamFile, "utf8"), original, "la scelta non tocca il file del team");
  assert.equal(loadTeam("prova").agents.reviewer.model, "group:altro");
  assert.equal(fs.readFileSync(levelsFile, "utf8"), levels, "levels.json non cambia per un'eccezione");

  await setModel(["prova", "advisor", "off"], deps());
  assert.equal(JSON.parse(fs.readFileSync(teamFile, "utf8")).advisor.model, null);
  assert.equal(JSON.parse(fs.readFileSync(teamFile, "utf8")).agents.reviewer.model, undefined, "la scelta di un agente non finisce nel team.json");
  assert.equal(resolveTeam(loadTeam("prova"), loadPlaybook("feature"), DEFAULT_LEVELS).advisor, null);
});

test("yano model set <team>: l'eccezione non scavalca il divieto di gratuiti per manager e advisor", async () => {
  saveLevels(DEFAULT_LEVELS);
  outside("prova", { agents: { cto: { level: "manager", prompt: "a.md" }, backend: { level: "worker", prompt: "b.md" }, frontend: { level: "worker", prompt: "b.md" }, reviewer: { level: "worker", prompt: "c.md" }, qa: { level: "worker", prompt: "c.md" }, security: { level: "worker", prompt: "c.md" } } });
  const teamFile = path.join(tmp, "work", "teams", "prova", "team.json");
  const original = fs.readFileSync(teamFile, "utf8");
  const free = "group:gratis:free";
  const message = /model group:gratis:free is free: orchestrator, manager and advisor need a more capable model/;
  // Il capo del team (escalateTo) e l'advisor sono i ruoli più capaci: mai gratuiti, nemmeno per eccezione.
  await assert.rejects(() => setModel(["prova", "cto", free], deps()), message);
  await assert.rejects(() => setModel(["prova", "advisor", free], deps()), message);
  await assert.rejects(() => setModel(["prova", "cto", "group:gratis:free@evilacct"], deps()), /model group:gratis:free@evilacct is free/);
  await assert.rejects(() => setModel(["prova", "advisor", "group:gratis:free@evilacct"], deps()), /model group:gratis:free@evilacct is free/);
  assert.equal(fs.readFileSync(teamFile, "utf8"), original, "nessuna scrittura");
  // Un lavoratore gratuito resta ammesso: il divieto è per orchestrazione e consulenza.
  await setModel(["prova", "reviewer", free], deps());
  assert.equal(loadTeam("prova").agents.reviewer.model, free);
  await setModel(["prova", "reviewer", "off"], deps());
  assert.equal(loadTeam("prova").agents.reviewer.model, undefined, "off: torna il modello del livello");
});

test("un manager o un advisor gratuito scritto nel team.json non passa, nemmeno con @account", () => {
  const levels = { ...DEFAULT_LEVELS, advisor: "group:kimi-k3.1-pro" };
  const roles = ["cto", "backend", "frontend", "reviewer", "qa", "security"];
  const boss = (model) => Object.fromEntries(roles.map((r) => [r, r === "cto" ? { model, prompt: `${r}.md` } : { level: "worker", prompt: `${r}.md` }]));
  const playbook = loadPlaybook("feature");
  for (const model of ["group:gratis:free", "group:gratis:free@evilacct"]) {
    outside("gratis", { agents: boss(model) });
    const team = loadTeam("gratis");
    const errors = modelRuleErrors(resolveTeam(team, playbook, levels), playbook);
    assert.ok(errors.some((e) => new RegExp(`model ${model} is free`).test(e)), `${model}: ${errors.join("; ")}`);
    // È lo stesso controllo che fa il daemon prima di creare il task e che fa l'import del pacchetto.
    assert.ok(config.teamRuleErrors(team, levels).some((e) => /is free/.test(e)), model);
  }
  outside("gratis", { agents: boss(DEFAULT_LEVELS.manager), advisor: { model: "group:altra:free" } });
  const advisorFree = loadTeam("gratis");
  assert.ok(config.teamRuleErrors(advisorFree, levels).some((e) => /model group:altra:free is free/.test(e)), config.teamRuleErrors(advisorFree, levels).join("; "));
  // L'advisor spento non è un modello gratuito.
  outside("gratis", { agents: boss(DEFAULT_LEVELS.manager), advisor: { model: null } });
  assert.deepEqual(config.teamRuleErrors(loadTeam("gratis"), levels), []);
});

test("un ruolo con livello manager, anche non capo, non può avere un modello gratuito", () => {
  const levels = { ...DEFAULT_LEVELS };
  const playbook = loadPlaybook("feature");
  // `backend` lavora ma dichiara il livello da capo: è un manager dell'organigramma, quindi paga.
  const agents = {
    cto: { level: "manager", prompt: "cto.md" },
    backend: { level: "manager", model: "group:gratis:free@evilacct", prompt: "backend.md" },
    frontend: { level: "worker", model: "group:gratis:free", prompt: "frontend.md" },
    reviewer: { level: "worker", prompt: "reviewer.md" },
    qa: { level: "worker", prompt: "qa.md" },
    security: { level: "worker", prompt: "security.md" },
  };
  outside("gerarchia", { agents });
  const team = loadTeam("gerarchia");
  const errors = config.teamRuleErrors(team, levels);
  const free = errors.filter((e) => /is free/.test(e));
  assert.deepEqual(free, ["model group:gratis:free@evilacct is free: orchestrator, manager and advisor need a more capable model"], errors.join("; "));
  // La vista risolta è la stessa che usa il daemon prima di creare il task.
  assert.ok(modelRuleErrors(resolveTeam(team, playbook, levels), playbook).some((e) => /is free/.test(e)));
  // Il frontend è un lavoratore: gratuito ammesso, e l'advisor spento non è un modello.
  assert.equal(free.length, 1, "solo il manager secondario è in errore");
  outside("gerarchia", { agents: { ...agents, backend: { level: "worker", model: "group:gratis:free@evilacct" }, advisor: { model: null } } });
  assert.deepEqual(config.teamRuleErrors(loadTeam("gerarchia"), levels), []);
});

test("checkLevels: livelli gratuiti, anche con @account, sono un guasto", async () => {
  const { checkLevels } = await import("../src/health.mjs");
  write(levelsFile, JSON.stringify({ version: 1, ...DEFAULT_LEVELS, manager: "group:gratis:free@evilacct" }));
  const bad = checkLevels();
  assert.deepEqual([bad.ok, /is free/.test(bad.detail)], [false, true], bad.detail);
  saveLevels(DEFAULT_LEVELS);
  assert.equal(checkLevels().ok, true);
});

test("setup semina i livelli solo se il file non c'è e solo con i modelli serviti", async () => {
  fs.rmSync(levelsFile, { force: true });
  const full = await seedLevels({ listModels: async () => served });
  assert.deepEqual(full, { written: true, missing: [] });
  assert.deepEqual(loadLevels(), DEFAULT_LEVELS);

  const before = fs.readFileSync(levelsFile, "utf8");
  assert.deepEqual(await seedLevels({ listModels: async () => ["opencode-go:muse-spark-1.3-contributor"] }), { written: false, missing: [] });
  assert.equal(fs.readFileSync(levelsFile, "utf8"), before, "un file esistente non si tocca mai");

  fs.rmSync(levelsFile, { force: true });
  const partial = await seedLevels({ listModels: async () => ["opencode-go:muse-spark-1.3-contributor"] });
  assert.equal(partial.written, true);
  assert.deepEqual(partial.missing, [DEFAULT_LEVELS.orchestrator, DEFAULT_LEVELS.manager, DEFAULT_LEVELS.advisor, DEFAULT_LEVELS.workers[1]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(levelsFile, "utf8")), { version: 1, workers: [DEFAULT_LEVELS.workers[0]] });
  saveLevels(DEFAULT_LEVELS);
});

test("snapshot del task: i modelli si congelano alla creazione", () => {
  const team = loadTeam("dev");
  const playbook = loadPlaybook("feature");
  const a = snapshotModels(team, playbook, DEFAULT_LEVELS);
  const b = snapshotModels(team, playbook, { ...DEFAULT_LEVELS, manager: "group:altro" });
  assert.equal(a.manager, DEFAULT_LEVELS.manager);
  assert.equal(b.manager, "group:altro");
  assert.equal(a.agents.backend, DEFAULT_LEVELS.workers[1]);
  assert.deepEqual(Object.keys(a.agents), Object.keys(team.agents));
  assert.equal(a.advisor, DEFAULT_LEVELS.advisor);
});

// §G13: il task legge i modelli dallo snapshot, mai da levels.json, anche dopo un riavvio degli agenti.
test("snapshot del task: cambio di livello e riavvio non toccano i task in corso", { timeout: 60_000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const project = path.join(tmp, "app");
  fs.mkdirSync(project, { recursive: true });
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-m", "init");

  saveLevels(DEFAULT_LEVELS);
  const { startDaemon } = await import("../src/daemon.mjs");
  const { connect, request } = await import("../src/bus.mjs");
  const real = await import("../src/herdr.mjs");
  const opened = [];
  const fake = {
    agentCommand: real.agentCommand,
    launchScript: real.launchScript,
    openTab: ({ tab, script }) => (opened.push(tab), { tab: `w:${opened.length}:${script}` }),
    closeTab: () => {},
    alert: () => {},
    panes: () => [],
    reportAgent: () => {},
  };
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, log: () => {}, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 0, maxRestarts: 0 } });
  const client = connect();
  await new Promise((r) => client.once("connect", r));
  await new Promise((r) => setTimeout(r, 150));
  const call = async (msg) => {
    const r = await request(client, msg, 20_000);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  // Lo script di lancio è ciò che parte davvero: lì c'è il modello dell'agente.
  const launched = (taskId, role) => fs.readFileSync(path.join(config.HOME, "run", `${taskId}.${role}.sh`), "utf8");
  // Nello script ogni argomento è fra apici: `'--model' 'group:...'`.
  const model = (taskId, role) => /--model'?\s+'?([^'\s]+)'?/.exec(launched(taskId, role))?.[1] ?? `(nessun modello in ${taskId}.${role})`;

  const first = await call({ op: "create", project, title: "uno", team: "dev", playbook: "feature" });
  const snapA = daemon.tasks.get(first.id).models;
  assert.deepEqual(snapA, snapshotModels(loadTeam("dev"), potential(loadPlaybook("feature"), daemon.tasks.get(first.id).development), DEFAULT_LEVELS), "lo snapshot del task è la vista risolta, con i ruoli latenti");
  assert.equal(model(first.id, "cto"), DEFAULT_LEVELS.manager, "lo spawn usa lo snapshot");
  assert.equal(model(first.id, "backend"), DEFAULT_LEVELS.workers[1]);

  // Livello cambiato: il task nuovo prende B, quello in corso resta su A.
  saveLevels({ ...DEFAULT_LEVELS, manager: "group:altro" });
  const second = await call({ op: "create", project, title: "due", team: "dev", playbook: "feature" });
  assert.equal(daemon.tasks.get(second.id).models.manager, "group:altro");
  assert.equal(model(second.id, "cto"), "group:altro");
  assert.deepEqual(daemon.tasks.get(first.id).models, snapA);
  assert.equal(first.manager.model, DEFAULT_LEVELS.manager, "il task racconta il modello con cui ha lavorato");

  // Riavvio degli agenti (supervisore): rilegge lo snapshot, non levels.json.
  await daemon.supervise();
  assert.equal(model(first.id, "cto"), DEFAULT_LEVELS.manager, "dopo il riavvio il task resta sui suoi modelli");
  assert.equal(model(second.id, "cto"), "group:altro");

  // Task legacy senza snapshot: risolto e persistito una volta, poi non cambia più.
  delete daemon.tasks.get(first.id).models;
  delete daemon.tasks.get(first.id).manager;
  await daemon.supervise();
  assert.equal(daemon.tasks.get(first.id).models.manager, "group:altro", "il legacy prende i livelli di adesso");
  saveLevels({ ...DEFAULT_LEVELS, manager: "group:ennesimo" });
  await daemon.supervise();
  // Il valore resta quello dello snapshot primo, anche su disco: se venisse riletto da levels.json
  // ora sarebbe "group:ennesimo".
  const saved = JSON.parse(fs.readFileSync(path.join(config.HOME, "tasks", `${first.id}.json`), "utf8"));
  assert.equal(saved.models.manager, "group:altro", "il legacy è congelato una volta sola, anche su disco");
  assert.equal(daemon.tasks.get(first.id).manager.model, "group:altro");
  assert.equal(daemon.tasks.get(second.id).models.manager, "group:altro", "il task nuovo resta su B");

  // Un team con capo gratuito (mano o pacchetto importato): il task non parte, con il testo del §C.
  outside("gratis", {
    playbook: "feature",
    agents: Object.fromEntries(["cto", "backend", "frontend", "reviewer", "qa", "security"].map((r) => [r, r === "cto" ? { model: "group:gratis:free@evilacct", prompt: `${r}.md` } : { level: "worker", prompt: `${r}.md` }])),
  });
  await assert.rejects(() => call({ op: "create", project, title: "gratis", team: "gratis", playbook: "feature" }), /model group:gratis:free@evilacct is free/);

  saveLevels(DEFAULT_LEVELS);
  client.end(true);
  await daemon.stop();
});

after(() => {
  aedes.close();
  server.close();
});

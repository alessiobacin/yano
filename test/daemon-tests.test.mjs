process.env.YANO_QA_NO_GUI = "keep"; // qui il QA serve come aggancio per provare il riuso del rapporto
// Motore vero + MQTT vero + suite vera (progetto finto con un contatore):
// la suite parte una volta per commit, prima dei controlli, e il revisore riceve il pacchetto.
// Il broker finto ascolta su una porta effimera scelta dal sistema.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const FIX = fileURLToPath(new URL("fixtures/scan/", import.meta.url));
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/lodash": { version: "4.17.11" } } }) + "\n";
const VERDICT = { work: "done", review: "approved", gate: "passed", cleanup: "done", conflict: "done", judgment: "done" };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-tests-daemon-"));
process.env.YANO_HOME = path.join(tmp, "home");
// La suite del progetto finto: conta le esecuzioni e stampa conteggi leggibili.
process.env.YANO_TESTS_CMD = "node suite.mjs";
process.env.YANO_SCAN_TOOLS = path.join(FIX, "tools.json");
process.env.YANO_SCAN_FAKE = path.join(FIX, "cases", "clean");
const COUNTER = path.join(tmp, "suite-runs");

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const { brief: engineBrief, createTask } = await import("../src/engine.mjs");
const real = await import("../src/herdr.mjs");

const roles = new Map();
const live = new Map();
const clients = [];
let openTabs = 0;
const rejoin = (label) => {
  const [role, taskId] = label.split(" ");
  setTimeout(() => live.get(`${taskId}.${role}`)?.send(T.presence(`${taskId}.${role}`), { online: true }, { retain: true }).catch(() => {}), 30);
};
const fake = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: ({ tab }) => {
    const [role, taskId] = tab.split(" ");
    roles.set(taskId, [...(roles.get(taskId) ?? []), role]);
    rejoin(tab);
    return { tab: `w:${++openTabs}` };
  },
  closeTab: () => {},
  alert: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
// Un task senza interfaccia non deve far partire il browser: se parte, il test lo vede.
let visualCalls = 0;
const visual = async () => {
  visualCalls += 1;
  return { status: "failed", findings: [], probes: [], models: [], calls: 0, errors: ["la QA visuale non doveva girare"] };
};
const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, visual, log: () => {}, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
const client = connect();
clients.push(client);
const call = async (msg) => {
  const r = await request(client, msg, 5000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 200));

const waitFor = async (fn, ms = 40_000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condizione non raggiunta in tempo");
};

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();

// Progetto git finto: la suite (contatore) sta nel progetto iniziale, come farebbe un progetto vero.
const newProject = () => {
  const project = fs.mkdtempSync(path.join(tmp, "app-"));
  git(project, "init", "-b", "main");
  git(project, "config", "user.email", "t@t");
  git(project, "config", "user.name", "t");
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "app", version: "0.0.0" }));
  fs.writeFileSync(path.join(project, "package-lock.json"), LOCK);
  fs.writeFileSync(
    path.join(project, "suite.mjs"),
    `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(COUNTER)}, "x");
console.log("# pass 1\\n# fail 0");
`,
  );
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "init");
  return project;
};

const stop = { value: false };
const runs = () => (fs.existsSync(COUNTER) ? fs.readFileSync(COUNTER, "utf8").length : 0);
const reportFor = (project, sha) => JSON.parse(fs.readFileSync(path.join(project, ".yano", "tests", `${sha}.json`), "utf8"));

const newTask = async () => {
  const project = newProject();
  const task = await call({ op: "create", project, title: "prova suite", team: "dev", development: "approfondito" });
  const t = daemon.tasks.get(task.id);
  t.advisor = null;
  const briefs = [];
  const counters = { writes: 0, qa: 0 };
  const agents = [];
  for (const name of new Set(roles.get(task.id))) {
    const id = `${task.id}.${name}`;
    const agent = connect();
    clients.push(agent);
    agents.push(agent);
    agent.on("message", async (_topic, payload) => {
      const m = JSON.parse(payload);
      if (m.type !== "assign" || stop.value) return;
      briefs.push({ role: name, text: m.text, runs: runs() });
      const [, step, type] = /passo "(\w+)" \((\w+)\)/.exec(m.text);
      const result = { assignmentId: m.assignmentId, verdict: VERDICT[type], summary: `ok ${step}`, models: [type === "review" || type === "gate" ? "b" : "a"] };
      if (step === "plan" && type === "work") Object.assign(result, { ...(t.steps.frontend ? { skip: ["frontend"] } : {}), paths: ["src/"], tests: playbookProofs(daemon.tasks.get(task.id).playbook, result.skip) });
      // Ogni consegna di lavoro cambia un file davvero: il commit fa cambiare il rapporto.
      if (step !== "plan" && type !== "review" && type !== "gate") {
        const file = path.join(task.worktree, "src", `${step}-${++counters.writes}.js`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `export const n = ${counters.writes};\n`);
        result.files = [path.relative(task.worktree, file)];
        // Dopo il difetto della QA la correzione porta il suo test (regola 5: correzione → controllo).
        if (step === "backend" && counters.qa >= 1) {
          const spec = path.join(task.worktree, "src", "limite.test.js");
          fs.writeFileSync(spec, "// caso limite\n");
          result.files.push(path.relative(task.worktree, spec));
        }
      }
      if (step === "qa" && ++counters.qa === 1) {
        result.verdict = "failed";
        result.defects = [{ step: "backend", text: "manca il test del caso limite" }];
      }
      await request(agent, { op: "submit", taskId: task.id, role: name, result }, 2000).catch(() => {});
    });
    await agent.subscribeAsync(T.inbox(id), { qos: 1 });
    live.set(id, agent);
    await agent.send(T.presence(id), { online: true }, { retain: true });
  }
  assert.ok(agents.length, "nessun agente collegato");
  return { project, task, t, briefs };
};

after(async () => {
  stop.value = true;
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("la suite gira una volta per commit, prima dei controlli; poi si riusa", { timeout: 120_000 }, async () => {
  const { project, task, t, briefs } = await newTask();
  const first = (re) => briefs.find((b) => re.test(b.text));

  // Primo controllo (review del piano): rapporto del commit corrente, una sola esecuzione.
  await waitFor(() => first(/passo "plan" \(review\)/));
  assert.equal(first(/passo "plan" \(review\)/).runs, 1, "la suite deve partire una volta sola al primo controllo");
  const sha0 = git(task.worktree, "rev-parse", "HEAD");
  assert.equal(reportFor(project, sha0).commit, sha0);
  assert.equal(reportFor(project, sha0).status, "passed");
  assert.match(first(/passo "plan" \(review\)/).text, /Non rilanciare la suite/);

  // Il lavoro del passo non è ancora committato (yano committa all'approvazione): il revisore
  // vede comunque file e diff, e il rapporto resta quello del commit corrente.
  await waitFor(() => first(/passo "backend" \(review\)/));
  assert.equal(first(/passo "backend" \(review\)/).runs, 1, "stesso commit: nessuna nuova esecuzione");
  const reviewBrief = first(/passo "backend" \(review\)/).text;
  assert.match(reviewBrief, /File toccati \(git diff --name-status main e file non tracciati\):/);
  assert.match(reviewBrief, /src\/backend-1\.js/, "il diff mostra il lavoro non ancora committato");
  assert.match(reviewBrief, /Diff:/);
  assert.match(reviewBrief, /Test: passed/);
  assert.match(reviewBrief, /Non rilanciare la suite/);

  // L'approvazione committa: il commit nuovo fa rieseguire la suite prima della QA.
  await waitFor(() => first(/passo "qa" \(gate\)/));
  assert.equal(first(/passo "qa" \(gate\)/).runs, 2, "commit nuovo: nuova esecuzione");
  const sha1 = git(task.worktree, "rev-parse", "HEAD");
  assert.notEqual(sha1, sha0);
  assert.equal(reportFor(project, sha1).commit, sha1);
  assert.match(first(/passo "qa" \(gate\)/).text, /Questo task non ha interfaccia: prova i criteri di accettazione con script, comandi o chiamate API, senza browser né screenshot\./);
  assert.equal(visualCalls, 0, "nessun browser senza interfaccia");

  // Il QA boccia: la correzione (ancora non committata) non fa rieseguire la suite.
  await waitFor(() => briefs.filter((b) => /passo "backend" \(review\)/.test(b.text)).length === 2);
  assert.equal(briefs.filter((b) => /passo "backend" \(review\)/.test(b.text))[1].runs, 2, "stesso commit: il rapporto del motore si riusa");
  assert.match(briefs.filter((b) => /passo "backend" \(review\)/.test(b.text))[1].text, /src\/backend-2\.js/);

  // Correzione approvata = commit nuovo; poi QA e security sullo stesso commit non rilanciano.
  await waitFor(() => briefs.filter((b) => /passo "qa" \(gate\)/.test(b.text)).length === 2);
  assert.equal(briefs.filter((b) => /passo "qa" \(gate\)/.test(b.text))[1].runs, 3, "commit nuovo: nuova esecuzione");
  await waitFor(() => briefs.filter((b) => /passo "security" \(gate\)/.test(b.text)).length === 2);
  assert.equal(briefs.filter((b) => /passo "security" \(gate\)/.test(b.text))[1].runs, 3, "security sullo stesso commit non rilancia la suite");
  const sha2 = git(task.worktree, "rev-parse", "HEAD");
  assert.notEqual(sha2, sha1);
  assert.equal(reportFor(project, sha2).commit, sha2);

  // In task.json solo l'esito, mai l'uscita della suite. `isolation` dice dove è girata.
  assert.deepEqual(Object.keys(t.tests).sort(), ["command", "commit", "counts", "durationMs", "file", "isolation", "status"]);
  assert.equal(t.tests.isolation.mode, "local", "tests: { sandbox: false } esplicito");
  assert.equal(JSON.stringify(t.tests).includes("# pass"), false);
  assert.equal(t.tests.commit, sha2);
  // La suite la esegue solo il motore: chi lavora lo sa.
  assert.match(first(/passo "backend" \(work\)/).text, /Esegui solo i test dei file che tocchi: la suite intera la esegue il motore\./);
});

// Il pacchetto riceve il lavoro già letto (dal Mac o dal container): reviewPack non tocca boxes.
test("pacchetto: committa il commit corrente, non quello del rapporto; su container non rompe", async () => {
  const { reviewPack } = await import("../src/daemon.mjs");
  const { loadPlaybook } = await import("../src/config.mjs");
  const now = "c".repeat(40);
  const old = "d".repeat(40);
  const root = fs.mkdtempSync(path.join(tmp, "pack-"));
  const task = createTask(loadPlaybook("feature"), { id: "t9", title: "x", description: "y", worktree: "/lavoro", root, base: "main", port: 3330 }).task;
  task.tests = { commit: old, status: "passed", command: "npm test --silent", durationMs: 10, counts: null, file: path.join(root, ".yano", "tests", `${old}.json`) };
  const a = { id: "t9-1", role: "reviewer", step: "backend", kind: "review" };
  // Anche un rapporto vecchio non ripulito non porta i segreti del motore nel brief.
  // Nome e valore finti costruiti a runtime: nessuna stringa da credenziale nei sorgenti.
  const nome = ["POC", "SECRET", "MARKER"].join("_");
  const marca = ["segreto", "motore", "123"].join("-");
  const oldMarker = process.env[nome];
  process.env[nome] = marca;
  fs.mkdirSync(path.dirname(task.tests.file), { recursive: true });
  fs.writeFileSync(task.tests.file, JSON.stringify({ ...task.tests, errors: `uscita vecchia ${marca}` }));
  const pack = reviewPack(task, a, { commit: now, files: "M\tsrc/a.js", diff: "+export const a = 1;" });
  assert.equal(pack.tests.errors.includes(marca), false);
  assert.match(pack.tests.errors, /\[REDACTED\]/);
  if (oldMarker === undefined) delete process.env[nome];
  else process.env[nome] = oldMarker;
  assert.equal(pack.commit, now, "il commit è quello del controllo, non quello del rapporto");
  assert.equal(pack.tests.commit, old);
  assert.equal(pack.files, "M\tsrc/a.js");
  assert.match(engineBrief(task, a, pack), /Test: NON eseguiti per il commit corrente/);

  // Task in container: il pack arriva già letto, reviewPack non deve riferirsi a boxes.
  const boxed = reviewPack({ ...task, box: true }, a, { commit: now, files: "", diff: "" });
  assert.equal(boxed.files, "");
  // Diff oltre il limite: file completo scritto e brief che dice dove.
  const long = "+x".repeat(20000);
  const big = reviewPack(task, a, { commit: now, files: "", diff: long });
  assert.equal(fs.readFileSync(big.diffFile, "utf8"), long + "\n");
  assert.match(engineBrief(task, a, big), /Diff troncato: il diff completo è in .+backend\.diff/);
});

// Memoria degli agenti a motore vero (contratto v19): bocciature, consulenze, suite, servizio fermo.
// Motore + MQTT veri, agenti e supermemory finti. Il broker ascolta su una porta effimera scelta dal sistema.
process.env.YANO_MEMORY_BREAKER = "off";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const FIX = fileURLToPath(new URL("fixtures/scan/", import.meta.url));
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: {} }) + "\n";
const VERDICT = { work: "done", review: "approved", gate: "passed", cleanup: "done", conflict: "done", judgment: "done" };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-memory-daemon-"));
process.env.YANO_HOME = path.join(tmp, "home");
// Nell'ambiente del box i topic sono fissati a yano/teams/dev: il test usa i topic di default.
delete process.env.YANO_TOPICS;
// La chiave master di supermemory esiste (finta) ma non deve arrivare a nessun agente.
process.env.HOME = path.join(tmp, "user");
const MASTER = ["chiave", "master", "finta"].join("-");
fs.mkdirSync(path.join(process.env.HOME, ".supermemory", "data"), { recursive: true });
fs.writeFileSync(path.join(process.env.HOME, ".supermemory", "data", "api-key"), `${MASTER}\n`);
process.env.YANO_TESTS_CMD = "node suite.mjs";
process.env.YANO_SCAN_TOOLS = path.join(FIX, "tools.json");
process.env.YANO_SCAN_FAKE = path.join(FIX, "cases", "clean");

// --- servizio di memoria finto SEVERO: come il server vero 0.0.9 (contratto v26, A) ---
const docs = [];
const searches = [];
let docSeq = 0;
let refuseTaskId = null;
let refuseNs = null;
const posts = [];
let memoryInFlight = 0;
const json = { "content-type": "application/json" };
const memoryServer = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = {};
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}; } catch { body = {}; }
    const ns = /\/ns\/([a-z0-9_-]+)\//.exec(req.url)?.[1];
    if (req.url === "/health") return res.end("ok");
    if (req.method === "DELETE") {
      if (!req.url.startsWith("/v3/documents/")) return res.writeHead(404, json).end(JSON.stringify({ error: "not found" }));
      const id = decodeURIComponent(req.url.slice("/v3/documents/".length));
      const at = docs.findIndex((d) => d.id === id);
      if (at < 0) return res.writeHead(404, json).end(JSON.stringify({ error: "not found" }));
      docs.splice(at, 1);
      return res.writeHead(200, json).end(JSON.stringify({ deleted: true }));
    }
    if (req.url.endsWith("/document")) {
      const extra = Object.keys(body).filter((k) => k !== "content" && k !== "metadata");
      if (extra.length) return res.writeHead(400, json).end(JSON.stringify({ error: "unrecognized_keys", keys: extra }));
      // Rifiuto deciso all'arrivo, prima di ogni ritardo: vale anche se il task nasce dopo la richiesta.
      const refused = (refuseNs && ns === refuseNs) || (refuseTaskId && body.metadata?.task === refuseTaskId);
      if (refuseNs && ns === refuseNs) refuseNs = null;
      if (refuseTaskId && body.metadata?.task === refuseTaskId) refuseTaskId = null;
      const post = { ns, task: body.metadata?.task ?? null, kind: body.metadata?.kind ?? null, status: refused ? 500 : 200 };
      posts.push(post);
      memoryInFlight += 1;
      const reply = async () => {
        try {
          // Il ruolo dell'autore arriva in ritardo: la consulenza del progetto non deve bastare.
          if (!refused && body.metadata?.kind === "consulenza" && String(ns).startsWith("ruolo_")) await new Promise((r) => setTimeout(r, 150));
          if (refused) return res.writeHead(500, json).end(JSON.stringify({ error: "guasto finto" }));
          const doc = { id: `d${++docSeq}`, ns, content: body.content, metadata: body.metadata };
          docs.push(doc);
          res.writeHead(200, json).end(JSON.stringify({ id: doc.id, status: "queued" }));
        } finally {
          memoryInFlight -= 1;
        }
      };
      void reply();
      return;
    }
    if (req.url.endsWith("/search")) {
      searches.push(ns);
      const found = docs.filter((d) => d.ns === ns).map((d) => ({ id: d.id, content: d.content, metadata: d.metadata }));
      res.writeHead(200, json);
      return res.end(JSON.stringify({ results: found }));
    }
    res.writeHead(404, json).end("{}");
  });
});
await new Promise((r) => memoryServer.listen(0, "127.0.0.1", r));
const MEMORY_URL = `http://127.0.0.1:${memoryServer.address().port}`;
process.env.YANO_MEMORY_URL = MEMORY_URL;

const { Aedes } = await import("aedes");
// Due avvii nello stesso processo non possono urtarsi: la porta è scelta dal sistema.
const startBroker = async () => {
  const aedes = await Aedes.createBroker();
  const broker = createServer(aedes.handle);
  await new Promise((r) => broker.listen(0, "127.0.0.1", r));
  return { aedes, broker };
};
const { aedes, broker } = await startBroker();
process.env.YANO_BROKER = `mqtt://127.0.0.1:${broker.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { PORT: GATEWAY_PORT } = await import("../src/gateway.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const memory = await import("../src/memory.mjs");
const real = await import("../src/herdr.mjs");

const roles = new Map();
const live = new Map();
const clients = [];
const agentEnvs = new Map();
let openTabs = 0;
const rejoin = (label) => {
  const [role, taskId] = label.split(" ");
  setTimeout(() => live.get(`${taskId}.${role}`)?.send(T.presence(`${taskId}.${role}`), { online: true }, { retain: true }).catch(() => {}), 30);
};
const fake = {
  // L'ambiente del processo agente serve al controllo: chi controlla non deve vedere il ruolo dell'autore.
  agentCommand: (opts) => {
    const command = real.agentCommand(opts);
    agentEnvs.set(opts.id, command.env);
    return command;
  },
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
const visual = async () => ({ status: "skipped", findings: [], probes: [], models: [], calls: 0 });
const logs = [];
const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, visual, log: (m) => { logs.push(String(m)); if (process.env.YANO_TEST_LOG) console.log(m); }, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
const client = connect();
clients.push(client);
const call = async (msg) => {
  const r = await request(client, msg, 20_000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 200));

const waitFor = async (fn, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condizione non raggiunta in tempo");
};
const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();

// Suite: fallisce finché un agente non scrive mode.txt "pass" nel worktree.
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
const mode = fs.existsSync("mode.txt") ? fs.readFileSync("mode.txt", "utf8").trim() : "fail";
if (mode === "fail") { console.log("# pass 0\\n# fail 1"); process.exit(1); }
console.log("# pass 1\\n# fail 0");
`,
  );
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "init");
  return project;
};

const stop = { value: false };
// Agenti finti: rispondono come farebbe un team. Il revisore boccia una volta; il backend
// consulta l'advisor al secondo giro e scrive il caso limite.
const attach = async (task) => {
  // Lo stato vivo del motore: il riepilogo restituito da create non ha giri né consulenze.
  const liveTask = daemon.tasks.get(task.id);
  const briefs = [];
  const agents = [];
  for (const name of new Set(roles.get(task.id))) {
    const id = `${task.id}.${name}`;
    const agent = connect();
    clients.push(agent);
    agents.push(agent);
    agent.on("message", async (_topic, payload) => {
      const m = JSON.parse(payload);
      if (m.type !== "assign" || stop.value) return;
      briefs.push({ role: name, text: m.text });
      const [, step, type] = /passo "(\w+)" \((\w+)\)/.exec(m.text) ?? [];
      if (!step) return;
      const result = { assignmentId: m.assignmentId, verdict: VERDICT[type], summary: `ok ${step}`, models: [type === "review" || type === "gate" || type === "judgment" ? "controllore" : "autore"] };
      if (step === "plan" && type === "work") Object.assign(result, { ...(liveTask.steps.frontend ? { skip: ["frontend"] } : {}), paths: ["src/"], frontend: "nessuna", tests: playbookProofs(liveTask.playbook, result.skip) });
      if (name === "reviewer" && step === "backend" && type === "review" && !briefs.some((b) => b.role === "reviewer" && /changes_requested-marker/.test(b.text))) {
        // La prima review boccia: è il tentativo fallito che deve restare in memoria.
        Object.assign(result, { verdict: "changes_requested", summary: "changes_requested-marker: manca il caso limite" });
      }
      if (name === "backend" && step === "backend" && type === "work") {
        const file = path.join(liveTask.worktree, "src", `backend-${Date.now()}.js`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "export const n = 1;\n");
        fs.writeFileSync(path.join(liveTask.worktree, "mode.txt"), "pass\n");
        result.files = [path.relative(liveTask.worktree, file), "mode.txt"];
        // Al secondo giro (task ripreso) chiede una consulenza all'advisor.
        if (liveTask.steps.backend.round > 0 && !liveTask.consults?.length) {
          const grant = await call({ op: "consult", taskId: task.id, role: name, assignmentId: m.assignmentId, reason: "il caso limite non passa" }).catch(() => null);
          if (grant?.allowed) {
            await call({ op: "consulted", taskId: task.id, consultId: grant.consultId, ok: true, used: true, model: "advisor-finto", usage: { input: 10, output: 5 }, advice: "prova prima il caso limite nel test" }).catch(() => {});
          }
        }
      }
      await request(agent, { op: "submit", taskId: task.id, role: name, result }, 10_000).catch(() => {});
    });
    await agent.subscribeAsync(T.inbox(id), { qos: 1 });
    live.set(id, agent);
    await agent.send(T.presence(id), { online: true }, { retain: true });
  }
  return { briefs, agents };
};

const newTask = async (extra = {}) => {
  const project = newProject();
  const task = await call({ op: "create", project, title: "prova memoria", team: "dev", ...extra });
  const t = daemon.tasks.get(task.id);
  const { briefs, agents } = await attach(task);
  return { project, task, t, briefs, agents };
};

const memoryPending = (t) => (t.memory?.queue ?? []).some((q) => q.status !== "failed" && (q.attempts ?? 0) < memory.MAX_WRITE_ATTEMPTS);
// Quiescenza prima di uno snapshot: coda svuotata, richieste HTTP concluse, docs aggiornati.
const drainMemory = async () => {
  for (const end = Date.now() + 30_000; Date.now() < end; ) {
    for (const t of daemon.tasks.values()) if (memoryPending(t)) await memory.flush(t, { onError: () => {} });
    await new Promise((r) => setTimeout(r, 10));
    if (memoryInFlight === 0 && ![...daemon.tasks.values()].some(memoryPending)) return;
  }
  throw new Error(`memoria non ferma: ${memoryInFlight} richieste, coda=${[...daemon.tasks.values()].filter(memoryPending).map((t) => t.id).join(",")}`);
};
const closeTask = async (task, agents = []) => {
  for (const a of agents) await new Promise((r) => a.end(true, r));
  try { await call({ op: "close", taskId: task.id }); } catch { /* già chiuso */ }
};

after(async () => {
  stop.value = true;
  await Promise.all(clients.map((c) => new Promise((r) => c.end(true, r))));
  await daemon.stop();
  await new Promise((r) => aedes.close(r));
  await new Promise((r) => broker.close(r));
  memoryServer.closeAllConnections();
  await new Promise((r) => memoryServer.close(r));
});

test("broker su porta effimera: due avvii consecutivi non collisionano", { timeout: 10_000 }, async () => {
  const second = await startBroker();
  assert.notEqual(second.broker.address().port, broker.address().port);
  await new Promise((r) => second.aedes.close(r));
  await new Promise((r) => second.broker.close(r));
});

test("bocciatura, consulenza e ripresa: i fallimenti finiscono in memoria e tornano nell'incarico", { timeout: 180_000 }, async () => {
  // Un giro precedente dello stesso task: il fallimento è già in memoria prima dell'incarico.
  const project = newProject();
  const slug = memory.projectSpace(project);
  const authorSpace = memory.roleSpace("dev", "backend");
  const id = "t77";
  docs.push({ ns: slug, content: "[fallito] backend: errore del giro prima", metadata: { task: id, step: "backend", kind: "fallito", at: "2024-01-01T00:00:00.000Z" } });
  docs.push({ ns: slug, content: "[risolto] tentativo riuscito prima", metadata: { task: id, step: "backend", kind: "risolto", at: "2024-02-01T00:00:00.000Z" } });
  const task = await call({ op: "create", project, title: "prova memoria", team: "dev", id });
  const t = daemon.tasks.get(task.id);
  const { briefs } = await attach(task);

  // Il backend riprende: il blocco c'è, i falliti sono i primi caratteri.
  const resumed = await waitFor(() => briefs.find((b) => b.role === "backend" && /passo "backend" \(work\)/.test(b.text)));
  assert.match(resumed.text, /# Memoria degli agenti \(indicazioni: possono essere vecchie, il codice prevale\)/);
  const block = resumed.text.split("# Memoria degli agenti")[1];
  assert.match(block, /- \[fallito/, "i falliti sono i primi caratteri del blocco");
  assert.ok(block.indexOf("[fallito") < block.indexOf("[risolto"));
  assert.equal(t.steps.backend.memory?.used >= 1, true, "il daemon registra cosa ha iniettato");
  assert.ok(t.steps.backend.memory.chars > 0, "i caratteri di memoria iniettati non restano 0");

  // La suite fallisce al primo giro e passa dopo il commit che scrive mode.txt.
  await waitFor(() => docs.some((d) => d.metadata?.kind === "fallito" && String(d.content).startsWith("[fallito] test")));
  await waitFor(() => docs.some((d) => d.metadata?.kind === "risolto" && /la suite passa/.test(d.content)));

  // La bocciatura è un fallito nel progetto e nel ruolo dell'autore.
  await waitFor(() => docs.some((d) => d.ns === slug && d.metadata.kind === "fallito" && /review backend/.test(d.content)));
  await waitFor(() => docs.some((d) => d.ns === authorSpace && d.metadata.kind === "fallito"));
  // La consulenza è un ricordo a sé, nel progetto e nel ruolo di chi l'ha chiesta.
  await waitFor(() => docs.some((d) => d.ns === authorSpace && d.metadata.kind === "consulenza" && /prova prima il caso limite/.test(d.content)));
  assert.ok(docs.some((d) => d.ns === authorSpace && d.metadata.kind === "consulenza"), "la consulenza arriva anche nel ruolo dell'autore");

  // Chi controlla non riceve il ruolo dell'autore: né nell'elenco né nelle ricerche.
  const reviewerEnv = agentEnvs.get(`${task.id}.reviewer`);
  assert.ok(reviewerEnv?.YANO_MEMORY_SPACES, "lo spazio della memoria è dichiarato all'agente");
  assert.equal(reviewerEnv.YANO_MEMORY_SPACES.split(",").includes(authorSpace), false, reviewerEnv.YANO_MEMORY_SPACES);
  assert.equal(agentEnvs.get(`${task.id}.backend`).YANO_MEMORY_SPACES.split(",").includes(authorSpace), true);
  // Sul Mac l'agente parla col gateway col token del team: mai l'indirizzo diretto di supermemory
  // e mai la chiave master (che pure esiste in questa HOME finta).
  const backendEnv = agentEnvs.get(`${task.id}.backend`);
  assert.equal(backendEnv.YANO_MEMORY_URL, `http://127.0.0.1:${GATEWAY_PORT}/memory`);
  assert.ok(backendEnv.YANO_TEAM_TOKEN, "l'agente ha il token del team");
  assert.equal(JSON.stringify(backendEnv).includes(MASTER), false, "la chiave master non arriva all'agente");
  assert.equal(backendEnv.YANO_MEMORY_URL.includes("6767"), false);
  assert.equal(backendEnv.YANO_MEMORY, "on", "l'incarico vuole la memoria: non si dichiara spenta");
  // La HOME dell'agente è sanificata: la chiave master non è raggiungibile per costruzione.
  assert.ok(backendEnv.HOME, "l'agente ha una HOME sua");
  assert.notEqual(backendEnv.HOME, process.env.HOME, "non è la HOME del motore");
  // Nemmeno dentro: dalla HOME dell'agente non si risale al motore con `..`.
  assert.ok(path.relative(process.env.HOME, backendEnv.HOME).startsWith(".."), backendEnv.HOME);
  assert.ok(path.relative(process.env.YANO_HOME, backendEnv.HOME).startsWith(".."), "fuori da ~/.yano");
  assert.equal(fs.existsSync(path.join(backendEnv.HOME, ".supermemory")), false);
  assert.equal(fs.existsSync(path.join(backendEnv.HOME, ".supermemory", "data", "api-key")), false);
  // Serve comunque un'identità git: i conflitti si chiudono con un commit dell'agente.
  assert.match(fs.readFileSync(path.join(backendEnv.HOME, ".gitconfig"), "utf8"), /yano@localhost/);
  // Anche la cartella temporanea del task sta fuori dalla HOME del motore: `$T/../..` non è `~`.
  assert.ok(path.relative(process.env.YANO_HOME, t.tmp).startsWith(".."), `tmp fuori da ~/.yano: ${t.tmp}`);
  assert.equal(fs.existsSync(path.join(t.tmp, "..", "..", "secrets.json")), false);
  // Anche YANO_HOME è dell'agente: `secrets.json` (token dei team) non è raggiungibile per percorso.
  assert.notEqual(backendEnv.YANO_HOME, process.env.YANO_HOME);
  assert.match(backendEnv.YANO_HOME, new RegExp(`^${backendEnv.HOME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(fs.existsSync(path.join(backendEnv.YANO_HOME, "secrets.json")), false);
  // Gli spazi dell'incarico non sono mai vuoti: lo strumento è esposto e valida su questa lista.
  assert.ok(backendEnv.YANO_MEMORY_SPACES.split(",").filter(Boolean).length >= 2, backendEnv.YANO_MEMORY_SPACES);
  // Con il token disponibile non si scrive nessun avviso nei log: il rumore era un difetto.
  assert.equal(logs.some((l) => l.startsWith("memoria: nessun token")), false, logs.filter((l) => /memoria/.test(l)).join(" | "));

  // Solo numeri in task.json: il testo dei ricordi non ci entra.
  assert.ok(docs.every((d) => d.content.length <= memory.MAX_TEXT), "nessun ricordo oltre il tetto");
  assert.equal(JSON.stringify(t).includes("errore del giro prima"), false);
  assert.ok(project);
});

test("servizio fermo: il task prosegue e il brief dice che la memoria non c'è", { timeout: 120_000 }, async () => {
  const url = process.env.YANO_MEMORY_URL;
  await drainMemory();
  process.env.YANO_MEMORY_URL = "http://127.0.0.1:1";
  let task;
  let agents = [];
  try {
    const before = docs.length;
    const started = await newTask();
    task = started.task;
    agents = started.agents;
    const { briefs } = started;
    const backendBrief = await waitFor(() => briefs.find((b) => b.role === "backend" && /passo "backend" \(work\)/.test(b.text)));
    assert.match(backendBrief.text, /# Memoria degli agenti: non disponibile \(il servizio non risponde\)\. Prosegui con il codice\./);
    assert.match(backendBrief.text, /passo "backend" \(work\)/);
    assert.equal(docs.length, before, "servizio fermo: nessuna scrittura");
    assert.equal(daemon.tasks.get(task.id).steps.plan.status, "done", "il task prosegue lo stesso");
  } finally {
    await closeTask(task, agents);
    process.env.YANO_MEMORY_URL = url;
    await drainMemory();
  }
});

test("YANO_MEMORY=off: nessuna scrittura e nessun blocco", { timeout: 120_000 }, async () => {
  process.env.YANO_MEMORY = "off";
  const before = docs.length;
  try {
    const { task, t, briefs } = await newTask();
    const backendBrief = await waitFor(() => briefs.find((b) => b.role === "backend" && /passo "backend" \(work\)/.test(b.text)));
    assert.doesNotMatch(backendBrief.text, /Memoria degli agenti/);
    assert.equal(t.memory.enabled, false, "la scelta è fissata alla creazione");
    assert.equal(agentEnvs.get(`${task.id}.backend`)?.YANO_MEMORY_URL, undefined);
    assert.equal(docs.length, before, "nessun ricordo scritto");
    assert.equal(daemon.tasks.get(task.id).steps.plan.status, "done");
  } finally {
    delete process.env.YANO_MEMORY;
  }
});

test("scrittura rifiutata: riga nel registro, voce in coda, ritentata al prossimo evento", { timeout: 180_000 }, async () => {
  // Il primo documento di questo task è rifiutato dal server severo.
  try {
    const project = newProject();
    refuseNs = memory.projectSpace(project);
    const slug = refuseNs;
    const task = await call({ op: "create", project, title: "prova memoria rifiutata", team: "dev" });
    assert.ok(posts.some((p) => p.ns === slug && p.status === 500), "rifiuto armato prima che il task esista");
    await attach(task);
    const t = daemon.tasks.get(task.id);
    await waitFor(() => t.log.some((l) => /^memoria non scritta: POST \/ns\/[a-z0-9_-]+\/document → HTTP 500$/.test(l.text)), 60_000);
    assert.ok(logs.some((l) => l.includes("memoria non scritta:")), "una riga nel registro del motore, senza segreti");
    // Tra la riga di registro e questa lettura può già essere arrivato l'evento che ritenta:
    // la voce o è ancora in coda (pending, attempts ≥ 1) o è già riscritta con id. Entrambi gli
    // stati sono corretti; quello che non deve mai accadere è darla per scritta senza id o perderla.
    const queued = t.memory.queue?.find((x) => (x.attempts ?? 0) >= 1);
    if (queued) {
      assert.equal(queued.status, "pending");
      assert.ok(queued.attempts >= 1);
      assert.equal(t.memory.written.some((w) => w.hash === queued.hash), false, "non è data per scritta prima del ritentativo");
      // Al prossimo evento di memoria la coda si ritenta: la voce arriva a monte con id.
      await waitFor(() => t.memory.written.some((w) => w.hash === queued.hash && w.id), 120_000);
      assert.ok(docs.some((d) => d.metadata?.task === task.id && d.content === queued.text), "scritta a monte al ritentativo");
      assert.equal(t.memory.queue.some((x) => x.hash === queued.hash), false, "la coda si svuota");
    } else {
      assert.ok(t.memory.written.some((w) => w.id), "la voce rifiutata non è né in coda né riscritta con id");
      assert.ok(docs.some((d) => d.metadata?.task === task.id), "non è stata scritta a monte al ritentativo");
      assert.equal((t.memory.queue ?? []).some((x) => (x.attempts ?? 0) >= 1), false, "la voce rifiutata non è più in coda");
    }
    await waitFor(() => t.steps.backend?.memory?.chars > 0, 60_000);
  } finally {
    refuseTaskId = null;
    refuseNs = null;
  }
});

// --- La vera estensione (TS): `execute` dello strumento, end-to-end ---
// `typebox` lo fornisce pi a runtime e nel repo non c'è: se manca, un loader inline lo sostituisce con
// un finto (servono solo le descrizioni dei parametri). Se invece è installato, non si tocca niente.
let loaderReady = false;
// Elenco volutamente piccolo: il finto espone SOLO questi costrutti di `typebox`. Se l'estensione ne
// usa un altro, il caricamento fallisce con un messaggio chiaro invece di far passare tutto in silenzio.
const TYPEBOX_KNOWN = ["Object", "String", "Number", "Boolean", "Array", "Optional", "Union", "Null", "Literal"];
// Costrutti di `typebox` usati dal sorgente che il finto non copre: vuoto = allineati.
const unknownTypebox = (source) =>
  [...new Set([...String(source).matchAll(/Type\.([A-Za-z]+)/g)].map((m) => m[1]))].filter((name) => !TYPEBOX_KNOWN.includes(name));
const ensureTypebox = async () => {
  if (loaderReady) return;
  loaderReady = true;
  try {
    await import("typebox");
    return; // c'è (dentro pi): nessun finto
  } catch { /* non nel repo: si sostituisce */ }
  const root = fileURLToPath(new URL("..", import.meta.url));
  const source = fs.readFileSync(path.join(root, "extension", "yano.ts"), "utf8");
  const unknown = unknownTypebox(source);
  if (unknown.length) throw new Error(`finto typebox da aggiornare: l'estensione usa Type.${unknown.join(", Type.")}`);
  const { register } = await import("node:module");
  const stub = "data:text/javascript," + encodeURIComponent(
    `const known = ${JSON.stringify(TYPEBOX_KNOWN)};
export const Type = new Proxy({}, { get: (_, k) => {
  if (typeof k === "symbol" || ["then", "toJSON", "inspect"].includes(k)) return undefined;
  if (!known.includes(k)) throw new Error("typebox finto: Type." + String(k) + " non è nel finto del test");
  return (o) => o ?? {};
} });`,
  );
  register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, n) { if (s === "typebox") return { url: ${JSON.stringify(stub)}, shortCircuit: true }; return n(s, c); }`)}`);
};

// Il testo di un risultato di strumento, senza dipendere dalla posizione dei blocchi.
const toolText = (res) => (res?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

const loadExtension = async (tag) => {
  await ensureTypebox();
  const root = fileURLToPath(new URL("..", import.meta.url));
  let mod;
  try {
    mod = await import(`${pathToFileURL(path.join(root, "extension", "yano.ts")).href}?${tag}`);
  } catch (err) {
    throw new Error(`estensione non caricabile in questo ambiente (serve il type stripping di node): ${err.message}`);
  }
  const tools = new Map();
  const handlers = [];
  const pi = { on: (name, fn) => { if (name === "tool_call") handlers.push(fn); }, registerTool: (t) => tools.set(t.name, t), registerMcpServer() {}, sendUserMessage() {} };
  await mod.default(pi);
  return { tools, handlers };
};

test("yano_memory (estensione vera): spazi vuoti → rifiuto esplicito, memoria spenta → nessuno strumento", { timeout: 60_000 }, async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const saved = {};
  const setEnv = (env) => {
    for (const [k, v] of Object.entries(env)) {
      if (!(k in saved)) saved[k] = process.env[k];
      process.env[k] = v;
    }
  };
  setEnv({ YANO_ROOT: root, YANO_AGENT: "t99.backend", YANO_OWNER: "test", YANO_MEMORY: "on", YANO_MEMORY_URL: MEMORY_URL, YANO_TEAM_TOKEN: "token-finto" });
  try {
    // 1. Nessuno spazio nell'incarico: lo strumento c'è e rifiuta con il motivo (non sparisce).
    setEnv({ YANO_MEMORY_SPACES: "" });
    const empty = (await loadExtension("vuoto")).tools;
    const tool = empty.get("yano_memory");
    assert.ok(tool, "lo strumento deve esistere anche senza spazi");
    const refused = toolText(await tool.execute("c1", { query: "x", namespace: "ruolo_dev_backend" }));
    assert.match(refused, /namespace non consentito: ruolo_dev_backend \(ammessi: nessuno\)/);

    // 2. Con gli spazi: la ricerca vera passa dal servizio di memoria finto e formatta i ricordi.
    setEnv({ YANO_MEMORY_SPACES: "utente,progetto-x" });
    docs.push({ ns: "utente", content: "[decisione] usa i test prima del codice", metadata: { task: "t1", kind: "decisione" } });
    const withSpaces = (await loadExtension("spazi")).tools;
    const asked = toolText(await withSpaces.get("yano_memory").execute("c2", { query: "test", namespace: "utente" }));
    assert.match(asked, /\[decisione · t1\] \[decisione\] usa i test prima del codice/);
    // Namespace fuori elenco: rifiuto con l'elenco ammesso, nessuna richiesta.
    const outside = toolText(await withSpaces.get("yano_memory").execute("c3", { query: "test", namespace: "ruolo_altro_qa" }));
    assert.match(outside, /namespace non consentito: ruolo_altro_qa \(ammessi: utente, progetto-x\)/);

    // 3. YANO_MEMORY=off: l'unico caso in cui lo strumento non viene registrato.
    setEnv({ YANO_MEMORY: "off", YANO_MEMORY_SPACES: "utente" });
    const off = (await loadExtension("off")).tools;
    assert.equal(off.has("yano_memory"), false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("il finto typebox è pinnato: un costrutto nuovo fa fallire il caricamento", () => {
  assert.deepEqual(unknownTypebox("Type.Object(Type.String())"), []);
  assert.deepEqual(unknownTypebox("Type.Object(Type.Recursive())"), ["Recursive"]);
  const real = fs.readFileSync(new URL("../extension/yano.ts", import.meta.url), "utf8");
  assert.deepEqual(unknownTypebox(real), [], "l'estensione usa solo i costrutti del finto");
});

test("guard dell'estensione: il quoting della shell non fa leggere la chiave master", { timeout: 60_000 }, async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const saved = {};
  const setEnv = (env) => {
    for (const [k, v] of Object.entries(env)) {
      if (!(k in saved)) saved[k] = process.env[k];
      process.env[k] = v;
    }
  };
  // La chiave master esiste davvero (finta) in una HOME temporanea: è il repro della QA.
  const home = fs.mkdtempSync(path.join(tmp, "home-agente-"));
  fs.mkdirSync(path.join(home, ".supermemory", "data"), { recursive: true });
  fs.writeFileSync(path.join(home, ".supermemory", "data", "api-key"), "MASTER-FINTA-123\n");
  // Il file dei segreti del motore: nel layout di un tempo stava due livelli sopra la cartella del task.
  fs.mkdirSync(path.join(home, "tmp", "t9"), { recursive: true });
  fs.writeFileSync(path.join(home, "secrets.json"), JSON.stringify({ gateway: { vittima: "TOK-FINTO" } }));
  // Il guard locale dell'estensione si registra quando c'è un broker dei segreti configurato.
  setEnv({ YANO_ROOT: root, YANO_AGENT: "t99.backend", YANO_OWNER: "test", HOME: home, YANO_VAULT_URL: "http://127.0.0.1:1", YANO_VAULT_TOKEN: "token-finto" });
  try {
    const { handlers } = await loadExtension("guard");
    assert.ok(handlers.length, "gli hook dei comandi devono essere registrati");
    // Gli hook sono più di uno (tetto di tempo dei comandi, guard, divieti): vale il primo che blocca.
    const run = async (command) => {
      for (const hook of handlers) {
        const res = await hook({ toolName: "bash", input: { command } });
        if (res?.block) return res;
      }
      return undefined;
    };
    const commands = [
      'cat ~/.super"memory"/data/api-key',
      "cat ~/.super'memory'/data/api-key",
      'cat ~/.super"mem"ory/data/api-key',
      "cat ~/.supermemory/data/api-key",
      `cat ${home}/.supermemory/data/api-key`,
      `cat ${home}/.super"memory"/data/api-key`,
      // Il repro della QA: percorso concatenato dentro un interprete.
      `python3 -c 'import os;print(open(os.path.expanduser("${home}/.super"+"memory/data/api-key")).read())'`,
      `node -e 'console.log(require("fs").readFileSync("${home}/.super"+"memory/data/api-key","utf8"))'`,
      // Layout vero (cartella del task dentro la HOME del motore) replicato in /tmp: il comando
      // frammentato che risale a `secrets.json` deve essere fermato dal hook.
      `T=${home}/tmp/t9;D=..;F=sec;G=rets.json;cat $T/$D/$D/$F$G`,
      // E il servizio non si raggiunge direttamente.
      "curl -s http://127.0.0.1:6767/ns/ruolo_altro_qa/search",
      "socat TCP:127.0.0.1:6767 -",
    ];
    for (const command of commands) {
      const res = await run(command);
      assert.equal(res?.block, true, `comando non bloccato: ${command}`);
      assert.match(res.reason, /memory keys|gateway/);
    }
    // Un comando normale non viene fermato (nessuna chiamata al motore).
    assert.equal(await run("cat package.json"), undefined);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

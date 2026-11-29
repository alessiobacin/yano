// Motore vero + MQTT vero + scansione vera (strumenti finti, come in test/scan-cli).
// Il broker finto ascolta su 127.0.0.1:3320, la porta riservata a questo task: nessun host esterno.
// I test di questo file condividono un motore solo (YANO_HOME e YANO_BROKER si leggono all'import).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Valore finto, senza la forma di un segreto: gitleaks scansiona anche i test di yano stesso.
const SECRET = "valore finto, non un segreto";
const FIX = fileURLToPath(new URL("fixtures/scan/", import.meta.url));
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/lodash": { version: "4.17.11" } } }) + "\n";
// Le segnalazioni gravi della fixture grave: il segreto finto e la dipendenza critica.
const SUPPRESSIONS = [
  { tool: "gitleaks", rule: "generic-api-key", file: "src/config.js", line: 3, commit: "abc1234", reason: "chiave finta del fixture" },
  { tool: "npm", rule: "lodash", file: "package-lock.json", line: null, commit: null, reason: "advisory su una dipendenza di prova" },
];
const PORT = 3320;
const gitIn = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const VERDICT = { work: "done", review: "approved", gate: "passed", cleanup: "done", conflict: "done", judgment: "done" };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-scan-daemon-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_SCAN_TOOLS = path.join(FIX, "tools.json");
process.env.YANO_SCAN_FAKE = path.join(FIX, "cases", "grave");

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const diary = await import("../src/diary.mjs");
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
const visual = async () => ({ status: "ok", checks: [{ name: "console", status: "ok", found: 0 }, { name: "overflow", status: "ok", found: 0 }, { name: "axe", status: "ok", found: 0 }], findings: [], probes: [], models: ["m"], calls: 0, errors: [] });
const daemon = startDaemon({ boxed: () => false, herdr: fake, health, visual, log: () => {}, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
const client = connect();
clients.push(client);
const call = async (msg) => {
  const r = await request(client, msg, 5000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 200));

const waitFor = async (fn, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condizione non raggiunta in tempo");
};

// Progetto git con un lockfile: la scansione ha qualcosa da controllare.
const newProject = () => {
  const project = fs.mkdtempSync(path.join(tmp, "app-"));
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(project, "package-lock.json"), LOCK);
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-m", "init");
  return project;
};

// Un agente finto per ogni ruolo del task: consegna i verdetti e, se giudica la scansione,
// propone le eccezioni (che però le salva solo yano, dopo l'ok dell'utente).
const stop = { value: false };
const newTask = async (hook) => {
  const project = newProject();
  const task = await call({ op: "create", project, title: "prova scan", team: "dev" });
  const live0 = daemon.tasks.get(task.id);
  live0.advisor = null;
  await hook?.(task, live0);
  const agents = [];
  for (const name of new Set(roles.get(task.id))) {
    const id = `${task.id}.${name}`;
    const agent = connect();
    clients.push(agent);
    agents.push(agent);
    agent.on("message", async (_t, payload) => {
      const m = JSON.parse(payload);
      if (m.type !== "assign" || stop.value) return;
      const [, step, type] = /passo "(\w+)" \((\w+)\)/.exec(m.text);
      const files = type === "work" ? [`${step}.txt`] : [];
      for (const f of files) fs.writeFileSync(path.join(task.worktree, f), step);
      const result = { assignmentId: m.assignmentId, verdict: VERDICT[type], summary: `ok ${step}`, files, models: [type === "review" || type === "gate" ? "b" : "a"] };
      if (step === "plan" && type === "work") result.frontend = "app";
      if (type === "judgment") result.suppressions = SUPPRESSIONS;
      await request(agent, { op: "submit", taskId: task.id, role: name, result }, 2000).catch(() => {});
    });
    await agent.subscribeAsync(T.inbox(id), { qos: 1 });
    live.set(id, agent);
    await agent.send(T.presence(id), { online: true }, { retain: true });
  }
  assert.ok(agents.length, "nessun agente collegato");
  return { project, task, live: live0 };
};

const ignoreFile = (project) => path.join(project, ".yano-scan-ignore.json");
// Fino alla proposta delle eccezioni: due scansioni gravi uguali, poi il giudizio di security.
const toApproval = async () => {
  const { project, task, live: t } = await newTask();
  await waitFor(() => t.steps.scan.status === "approval");
  assert.equal(t.pending.kind, "scan");
  assert.equal(fs.existsSync(ignoreFile(project)), false, "senza ok dell'utente non esiste nessuna eccezione");
  return { project, task, t };
};

after(async () => {
  stop.value = true;
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("la scansione grave torna a chi sviluppa senza spendere un agente", { timeout: 40_000 }, async () => {
  const { project, task, live: t } = await newTask();
  const report = path.join(project, ".yano", "scan", "scan.json");
  await waitFor(() => fs.existsSync(report));
  const data = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.equal(data.grave, true, JSON.stringify(data.tools));
  assert.equal(JSON.stringify(data).includes(SECRET), false);

  assert.equal(t.assignments.security, undefined, "security non deve ricevere incarichi su esito grave");
  assert.match(t.steps.backend.feedback.join("\n"), /src\/config\.js:3 generic-api-key/);
  // Nel task e nel diario non finisce mai il valore del segreto.
  assert.equal(JSON.stringify(t).includes(SECRET), false);
  assert.equal(fs.readFileSync(path.join(project, ".yano", "scan", "scan.md"), "utf8").includes(SECRET), false);
  assert.equal(fs.readFileSync(diary.fileFor(t), "utf8").includes(SECRET), false);
  assert.equal(fs.existsSync(ignoreFile(project)), false);
});

test("un'eccezione scritta nel worktree non vale: contano solo quelle approvate nella radice", { timeout: 40_000 }, async () => {
  const { project, task, live: t } = await newTask((task) => {
    // Chi scrive il codice prova a mettersi l'eccezione da sé, nel proprio worktree.
    const stray = SUPPRESSIONS.map((e) => ({ ...e, by: "security" }));
    fs.writeFileSync(path.join(task.worktree, ".yano-scan-ignore.json"), JSON.stringify({ version: 1, ignore: stray }));
  });
  const report = path.join(project, ".yano", "scan", "scan.json");
  await waitFor(() => fs.existsSync(report));
  const data = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.equal(data.suppressed.length, 0, JSON.stringify(data.suppressed));
  assert.equal(data.grave, true);
  assert.equal(t.assignments.security, undefined);
  assert.equal(fs.existsSync(ignoreFile(project)), false);
});

test("stesse segnalazioni: security le giudica e l'eccezione vale solo dopo l'ok", { timeout: 60_000 }, async () => {
  const { project, task, t } = await toApproval();
  assert.deepEqual(t.pending.entries.map((e) => [e.tool, e.rule]), [["gitleaks", "generic-api-key"], ["npm", "lodash"]]);
  assert.match(t.pending.label, /^eccezioni alla scansione: 2 segnalazioni/);

  await call({ op: "approve", taskId: task.id, ok: true, by: "Alessio" });
  await waitFor(() => t.steps.scan.status === "done");

  // L'eccezione sta nella radice del progetto (non nel worktree) con chi ha approvato e quando.
  const saved = JSON.parse(fs.readFileSync(ignoreFile(project), "utf8"));
  assert.equal(saved.ignore.length, 2);
  assert.equal(saved.ignore[0].by, "Alessio");
  assert.ok(Date.parse(saved.ignore[0].at));
  assert.equal(fs.statSync(ignoreFile(project)).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(task.worktree, ".yano-scan-ignore.json")), false);
  assert.equal(JSON.stringify(saved).includes(SECRET), false);
  // Il motore committa subito il solo file che ha scritto: in main non resta niente di non committato.
  assert.equal(gitIn(project, "status", "--porcelain"), "", "main pulita dopo il commit delle eccezioni");
  assert.equal(gitIn(project, "show", "--name-only", "--pretty=format:", "HEAD"), ".yano-scan-ignore.json", "un commit con un solo file");

  // La riscansione le riporta come soppresse: niente più segnalazioni gravi, security riceve il suo incarico.
  const data = JSON.parse(fs.readFileSync(path.join(project, ".yano", "scan", "scan.json"), "utf8"));
  assert.equal(data.grave, false);
  assert.equal(data.suppressed.length, 2);
  assert.equal(data.suppressed.find((f) => f.tool === "gitleaks").reason, "chiave finta del fixture");
  assert.equal(JSON.stringify(data).includes("\"by\""), false);
  assert.equal(t.assignments.security.step, "security");
  // La decisione non passa dal broker dei segreti: nessuna approvazione di comandi registrata.
  assert.equal(fs.existsSync(path.join(process.env.YANO_HOME, "broker", "approvals.json")), false);
});

test("commit impossibile (file in .gitignore): commit_failed, eccezioni comunque valide", { timeout: 60_000 }, async () => {
  const { project, task, t } = await toApproval();
  // Una riga dell'utente che tiene il file fuori da git: il commit non può riuscire.
  fs.writeFileSync(path.join(project, ".gitignore"), ".yano-scan-ignore.json\n");
  gitIn(project, "add", ".gitignore");
  gitIn(project, "commit", "-m", "ignoro il file delle eccezioni");

  await call({ op: "approve", taskId: task.id, ok: true, by: "Alessio" });
  await waitFor(() => t.steps.scan.status === "done");

  // Le eccezioni restano scritte e valide: non si perde nessuna approvazione.
  const saved = JSON.parse(fs.readFileSync(ignoreFile(project), "utf8"));
  assert.equal(saved.ignore.length, 2);
  assert.equal(t.history.some((h) => h.type === "commit_failed" && /non riuscito/.test(h.text)), true, "evento commit_failed nel diario");
  assert.equal(gitIn(project, "status", "--porcelain", "--", ".yano-scan-ignore.json"), "");
  const data = JSON.parse(fs.readFileSync(path.join(project, ".yano", "scan", "scan.json"), "utf8"));
  assert.equal(data.suppressed.length, 2, "la riscansione le usa lo stesso");
  assert.equal(data.grave, false);
});

test("approvazione negata: nessuna eccezione, passo bloccato", { timeout: 60_000 }, async () => {
  const { project, task, t } = await toApproval();
  await call({ op: "approve", taskId: task.id, ok: false, by: "Alessio" });
  assert.equal(t.steps.scan.status, "blocked");
  assert.equal(t.steps.scan.blockReason, "eccezioni alla scansione negate da Alessio");
  assert.equal(fs.existsSync(ignoreFile(project)), false);
  assert.equal(t.assignments.security, undefined);
});

test("eccezioni non salvate: file illeggibile mai sovrascritto", { timeout: 60_000 }, async () => {
  const { project, task, t } = await toApproval();
  fs.writeFileSync(ignoreFile(project), "{ rotto");
  await call({ op: "approve", taskId: task.id, ok: true, by: "Alessio" });
  assert.equal(t.steps.scan.status, "blocked");
  assert.equal(t.steps.scan.blockReason, "eccezioni non salvate: .yano-scan-ignore.json non leggibile");
  assert.equal(fs.readFileSync(ignoreFile(project), "utf8"), "{ rotto");
});

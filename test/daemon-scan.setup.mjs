// Preparazione comune dei test di scansione col motore (usata da daemon-scan*.test.mjs).
// Motore vero + MQTT vero + scansione vera (strumenti finti, come in test/scan-cli).
// Il broker finto ascolta su 127.0.0.1:3320, la porta riservata a questo task: nessun host esterno.
// I test di questo file condividono un motore solo (YANO_HOME e YANO_BROKER si leggono all'import).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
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
  // Approfondito: la revisione di sicurezza c'e sempre e giudica le segnalazioni gravi.
  const task = await call({ op: "create", project, title: "prova scan", team: "dev", development: "approfondito" });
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
      if (step === "plan" && type === "work") Object.assign(result, { frontend: "app", paths: ["src/"], tests: playbookProofs(live0.playbook, result.skip) });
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

export { SECRET, SUPPRESSIONS, gitIn, diary, live, ok, call, waitFor, newTask, ignoreFile, toApproval };

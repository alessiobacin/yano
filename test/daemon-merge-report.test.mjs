process.env.YANO_QA_NO_GUI = "keep"; // qui il QA serve come aggancio per provare il riuso del rapporto
// Merge: un rapporto rosso vecchio non può fermare il commit corrente senza rieseguire la suite.
// Motore e MQTT veri, progetti git finti, agenti finti, nessun worktree di task reali.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-merge-report-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.TMPDIR = path.join(tmp, "tmp");
process.env.YANO_TESTS_CMD = "node suite.mjs";
process.env.YANO_SCAN_TOOLS = fileURLToPath(new URL("fixtures/scan/tools.json", import.meta.url));
process.env.YANO_SCAN_FAKE = fileURLToPath(new URL("fixtures/scan/cases/clean", import.meta.url));
fs.mkdirSync(process.env.YANO_HOME, { recursive: true });
fs.mkdirSync(process.env.TMPDIR, { recursive: true });
// Qui serve il client del motore, non le credenziali di un agente.
delete process.env.YANO_MQTT_USER;
delete process.env.YANO_MQTT_PASSWORD;
delete process.env.YANO_TOPICS;

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const diary = await import("../src/diary.mjs");
const real = await import("../src/herdr.mjs");
const { reportPath } = await import("../src/tests.mjs");
const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();

const roles = new Map();
const live = new Map();
const clients = [];
const rejoin = (label) => {
  const [role, taskId] = label.split(" ");
  setTimeout(() => live.get(`${taskId}.${role}`)?.send(T.presence(`${taskId}.${role}`), { online: true }, { retain: true }).catch(() => {}), 20);
};
const fake = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: ({ tab }) => {
    const [role, taskId] = tab.split(" ");
    roles.set(taskId, [...new Set([...(roles.get(taskId) ?? []), role])]);
    rejoin(tab);
    return { tab: "w:1" };
  },
  closeTab: () => {},
  alert: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, visual: async () => ({ status: "failed", errors: [] }), log: () => {}, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
const client = connect();
clients.push(client);
const call = async (msg) => {
  const r = await request(client, msg, 5000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 150));
const waitFor = async (fn, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condizione non raggiunta in tempo");
};
after(async () => {
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

// Il task punta al rapporto del commit precedente: nel percorso di HEAD non c'è ancora nulla.
const scenario = async (id, red) => {
  const project = fs.mkdtempSync(path.join(tmp, `${id}-`));
  const counter = path.join(tmp, `${id}-runs`);
  const mode = path.join(tmp, `${id}-mode`);
  fs.writeFileSync(mode, "green");
  git(project, "init", "-b", "main");
  git(project, "config", "user.email", "t@t");
  git(project, "config", "user.name", "t");
  fs.writeFileSync(path.join(project, "package.json"), '{"name":"finto","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(project, "suite.mjs"), `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(counter)}, "x");
if (fs.readFileSync(${JSON.stringify(mode)}, "utf8").trim() === "red") {
  console.log("not ok 3 - test/foo.test.mjs > nome rosso # duration_ms=123\\n# pass 0\\n# fail 1\\nETIMEDOUT during connect EADDRINUSE");
  process.exit(1);
}
console.log("# pass 1\\n# fail 0");
`);
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "init");
  const task = await call({ op: "create", project, title: id, team: "dev", development: "approfondito" });
  const t = daemon.tasks.get(task.id);
  t.advisor = null;
  let injected = false;
  const injectOld = () => {
    injected = true;
    const oldSha = "c".repeat(40);
    const currentSha = git(t.worktree, "rev-parse", "HEAD");
    const currentFile = reportPath(t.root, currentSha);
    const file = reportPath(t.root, oldSha);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(currentFile, JSON.stringify({ version: 1, commit: currentSha, status: "passed", exitCode: 0, counts: null, errors: null, durationMs: 1, command: "node suite.mjs", truncated: false }) + "\n");
    fs.utimesSync(currentFile, 0, 0);
    fs.writeFileSync(file, JSON.stringify({ version: 1, commit: oldSha, status: "failed", exitCode: 1, counts: null, errors: "not ok 1 - vecchio", durationMs: 1, command: "node suite.mjs", truncated: false }) + "\n");
    t.tests = { ...t.tests, commit: oldSha, status: "failed", file };
    if (red) fs.writeFileSync(mode, "red");
  };
  const verdict = { work: "done", review: "approved", gate: "passed", cleanup: "done", conflict: "done" };
  const gateCount = t.playbook.steps.filter((d) => d.kind === "gate").length;
  const heldGates = [];
  for (const name of new Set(roles.get(task.id) ?? [])) {
    const agentId = `${task.id}.${name}`;
    const agent = connect();
    clients.push(agent);
    agent.on("message", async (topic, payload) => {
      const m = JSON.parse(payload);
      if (m.type !== "assign") return;
      const match = /passo "(\w+)" \((\w+)\)/.exec(m.text);
      if (!match) return;
      const [, step, type] = match;
      if (type === "gate") injectOld();
      const result = { assignmentId: m.assignmentId, verdict: verdict[type], summary: `ok ${step}`, models: [type === "review" || type === "gate" ? "b" : "a"] };
      if (step === "plan" && type === "work") Object.assign(result, { ...(t.steps.frontend ? { skip: ["frontend"] } : {}), paths: ["src/"], tests: playbookProofs(t.playbook, result.skip) });
      if (type === "work" && step !== "plan") {
        const file = path.join(t.worktree, "src", `${step}.js`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `export const s = "${step}";\n`);
        result.files = [`src/${step}.js`];
      }
      if (type === "gate") {
        heldGates.push({ agent, role: name, result });
        if (heldGates.length < gateCount) return;
        injectOld();
        for (const g of heldGates.splice(0)) await request(g.agent, { op: "submit", taskId: task.id, role: g.role, result: g.result }, 2000).catch(() => {});
        return;
      }
      await request(agent, { op: "submit", taskId: task.id, role: name, result }, 2000).catch(() => {});
    });
    await agent.subscribeAsync(T.inbox(agentId), { qos: 1 });
    live.set(agentId, agent);
    await agent.send(T.presence(agentId), { online: true }, { retain: true });
  }
  return { t, counter, injected: () => injected };
};

test("merge: rapporto vecchio + suite verde su HEAD → merge e invalidazione nel diario", { timeout: 90_000 }, async () => {
  const { t, counter, injected } = await scenario("merge-green", false);
  await waitFor(() => injected());
  await waitFor(() => t.status === "review_pending");
  await waitFor(() => fs.existsSync(diary.fileFor(t)) && /Suite: invalid report \(commit vecchio/.test(fs.readFileSync(diary.fileFor(t), "utf8")));
  const text = fs.readFileSync(diary.fileFor(t), "utf8");
  assert.match(text, /Suite: invalid report \(commit vecchio/);
  const current = git(t.worktree, "rev-parse", "HEAD");
  assert.ok(text.includes(`${"c".repeat(12)} → ${current.slice(0, 12)}`), "il diario contiene SHA vecchio e corrente");
  assert.ok(fs.readFileSync(counter, "utf8").length >= 2, "la suite è rieseguita sul commit corrente");
  assert.match(JSON.parse(fs.readFileSync(reportPath(t.root, current), "utf8")).commit, /[0-9a-f]{40}/);
  assert.equal(t.status, "review_pending");
});

test("merge: rapporto vecchio + suite rossa su HEAD → backend con il primo test fallito", { timeout: 90_000 }, async () => {
  const { t, counter, injected } = await scenario("merge-red", true);
  await waitFor(() => injected() && t.history.some((h) => /primo test fallito/.test(h.text ?? "")));
  const at = t.history.findIndex((h) => /primo test fallito/.test(h.text ?? ""));
  const detail = t.history[at].text;
  assert.match(detail, /test\/foo\.test\.mjs > nome rosso/);
  assert.match(detail, /durata 123 ms/);
  assert.match(detail, /uscita 1/);
  assert.match(detail, /ETIMEDOUT, EADDRINUSE/);
  assert.ok(fs.readFileSync(counter, "utf8").length >= 2, "la suite è rieseguita");
  const after = t.history.slice(at + 1).filter((h) => h.type === "assign");
  assert.ok(after.some((h) => h.role === "backend" && h.step === "backend" && h.kind === "work"), "il rimando va al backend, non a un nuovo conflitto");
  assert.equal(after.some((h) => h.kind === "conflict"), false);
});

// Motore vero + MQTT vero + scansione vera (strumenti finti, come in test/scan-cli).
// Il passo scan lo esegue il motore: nessun incarico a security quando l'esito è grave.
import test from "node:test";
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

test("la scansione grave torna a chi sviluppa senza spendere un agente", { timeout: 40_000 }, async () => {
  const { default: Aedes } = await import("aedes");
  const aedes = new Aedes();
  const server = createServer(aedes.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-scan-daemon-"));
  process.env.YANO_HOME = path.join(tmp, "home");
  process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;
  process.env.YANO_SCAN_TOOLS = path.join(FIX, "tools.json");
  process.env.YANO_SCAN_FAKE = path.join(FIX, "cases", "grave");
  const project = path.join(tmp, "app");
  fs.mkdirSync(project);
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(project, "package-lock.json"), LOCK);
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-m", "init");

  const { startDaemon } = await import("../src/daemon.mjs");
  const { connect, request, T } = await import("../src/bus.mjs");
  const real = await import("../src/herdr.mjs");
  const tabs = [];
  const live = new Map();
  const rejoin = (label) => {
    const [role, taskId] = label.split(" ");
    setTimeout(() => {
      const id = `${taskId}.${role}`;
      live.get(id)?.send(T.presence(id), { online: true }, { retain: true }).catch(() => {});
    }, 30);
  };
  const fake = {
    agentCommand: real.agentCommand,
    launchScript: real.launchScript,
    openTab: ({ tab, script }) => (tabs.push(tab.split(" ")[0]), rejoin(tab), { tab: `w:${tabs.length}` }),
    closeTab: () => {},
    alert: () => {},
  };
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  const visual = async () => ({ status: "ok", checks: [{ name: "console", status: "ok", found: 0 }, { name: "overflow", status: "ok", found: 0 }, { name: "axe", status: "ok", found: 0 }], findings: [], probes: [], models: ["m"], calls: 0, errors: [] });
  const daemon = startDaemon({ boxed: () => false, herdr: fake, health, visual, log: () => {}, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
  const client = connect();
  const call = async (msg) => {
    const r = await request(client, msg, 5000);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  await new Promise((r) => client.once("connect", r));
  await new Promise((r) => setTimeout(r, 200));

  const task = await call({ op: "create", project, title: "prova scan", team: "dev" });
  daemon.tasks.get(task.id).advisor = null;
  const agents = [];
  let stopped = false;
  for (const role of [...new Set(tabs)]) {
    const id = `${task.id}.${role}`;
    const agent = connect();
    agents.push(agent);
    agent.on("message", async (_t, payload) => {
      const m = JSON.parse(payload);
      if (m.type !== "assign" || stopped) return;
      const [, step, type] = /passo "(\w+)" \((\w+)\)/.exec(m.text);
      const files = type === "work" ? [`${step}.txt`] : [];
      for (const f of files) fs.writeFileSync(path.join(task.worktree, f), step);
      const verdict = { work: "done", review: "approved", gate: "passed", cleanup: "done", conflict: "done" }[type];
      // Un incarico che arriva a motore fermo non deve tenere appeso il test.
      await request(agent, { op: "submit", taskId: task.id, role, result: { assignmentId: m.assignmentId, verdict, summary: `ok ${step}`, files, ...(step === "plan" && type === "work" ? { frontend: "app" } : {}), models: [type === "review" || type === "gate" ? "b" : "a"] } }, 2000).catch(() => {});
    });
    await agent.subscribeAsync(T.inbox(id), { qos: 1 });
    live.set(id, agent);
    await agent.send(T.presence(id), { online: true }, { retain: true });
  }

  try {
    const report = path.join(project, ".yano", "scan", "scan.json");
    for (let i = 0; i < 200 && !fs.existsSync(report); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(report), "il motore non ha scritto il rapporto");
    const data = JSON.parse(fs.readFileSync(report, "utf8"));
    assert.equal(data.grave, true, JSON.stringify(data.tools));
    assert.equal(JSON.stringify(data).includes(SECRET), false);

    const current = daemon.tasks.get(task.id);
    assert.equal(current.assignments.security, undefined, "security non deve ricevere incarichi su esito grave");
    assert.match(current.steps.backend.feedback.join("\n"), /src\/config\.js:3 generic-api-key/);
    // Nel task e nel diario non finisce mai il valore del segreto.
    assert.equal(JSON.stringify(current).includes(SECRET), false);
    assert.equal(fs.readFileSync(path.join(project, ".yano", "scan", "scan.md"), "utf8").includes(SECRET), false);
    const diary = fs.readFileSync((await import("../src/diary.mjs")).fileFor(current), "utf8");
    assert.equal(diary.includes(SECRET), false);
  } finally {
    stopped = true;
    for (const c of [client, ...agents]) c.end(true);
    await daemon.stop();
    aedes.close();
    server.close();
  }
});

// Motore vero + MQTT vero. La QA visuale è iniettata (niente browser): nessun modello risponde,
// quindi deve risultare NON ESEGUITA e la QA deve partire lo stesso, col rapporto scritto.
import test from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("QA visuale non eseguita: rapporto scritto, diario not_run, notifica, QA assegnata", { timeout: 40_000 }, async () => {
  const { Aedes } = await import("aedes");
  const aedes = await Aedes.createBroker();
  const server = createServer(aedes.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-visual-daemon-"));
  process.env.YANO_HOME = path.join(tmp, "home");
  process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;
  process.env.YANO_SCAN_TOOLS = fileURLToPath(new URL("fixtures/scan/tools.json", import.meta.url));
  process.env.YANO_SCAN_FAKE = fileURLToPath(new URL("fixtures/scan/cases/clean", import.meta.url));
  const project = path.join(tmp, "app");
  fs.mkdirSync(project);
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(path.join(project, "src", "app.css"), "body { margin: 0 }\n");
  // Senza script dev/start la QA visuale non parte più (22/12): qui serve un modo di avviare l app perché il passo giri.
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "app", scripts: { dev: "node server.mjs" } }));
  git("add", "-A");
  git("commit", "-m", "init");

  const { startDaemon } = await import("../src/daemon.mjs");
  const { connect, request, T } = await import("../src/bus.mjs");
  const real = await import("../src/herdr.mjs");
  const diary = await import("../src/diary.mjs");
  const tabs = [];
  const live = new Map();
  const rejoin = (label) => {
    const [role, taskId] = label.split(" ");
    setTimeout(() => live.get(`${taskId}.${role}`)?.send(T.presence(`${taskId}.${role}`), { online: true }, { retain: true }).catch(() => {}), 30);
  };
  const fake = {
    agentCommand: real.agentCommand,
    launchScript: real.launchScript,
    openTab: ({ tab }) => (tabs.push(tab.split(" ")[0]), rejoin(tab), { tab: `w:${tabs.length}` }),
    closeTab: () => {},
    alert: () => {},
  };
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  const calls = [];
  const visual = async (_task, step) => {
    calls.push(step);
    return { status: "unavailable", checks: [], findings: [], probes: [], models: [], calls: 3, errors: ["nessun modello ha risposto"] };
  };
  const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, visual, log: () => {}, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
  const client = connect();
  const call = async (msg) => {
    const r = await request(client, msg, 5000);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  await new Promise((r) => client.once("connect", r));
  // Cosa arriva all'orchestratore: serve a vedere la notifica visual_not_run.
  const notes = [];
  const orch = connect();
  await new Promise((r) => orch.once("connect", r));
  await orch.subscribeAsync(T.inbox("orchestrator", "yano"), { qos: 1 });
  orch.on("message", (_t, p) => { try { notes.push(JSON.parse(p)); } catch {} });
  await new Promise((r) => setTimeout(r, 200));

  const task = await call({ op: "create", project, title: "prova visuale", team: "dev" });
  daemon.tasks.get(task.id).advisor = null;
  // Comando di avvio dichiarato: vive nel task, si sostituisce, e un argv non valido non scrive.
  const appArgv = ["node", "bin/yano.mjs", "page", "serve", "--host", "127.0.0.1", "--port", "{port}"];
  const legacy = daemon.tasks.get(task.id);
  legacy.app = [...appArgv];
  delete legacy.appCommand;
  assert.deepEqual((await call({ op: "app", taskId: task.id, argv: appArgv })).app, appArgv);
  const taskFile = path.join(process.env.YANO_HOME, "tasks", `${task.id}.json`);
  const declared = JSON.parse(fs.readFileSync(taskFile, "utf8"));
  assert.deepEqual(declared.appCommand.argv, appArgv);
  assert.equal(declared.app, undefined);
  assert.ok(declared.history.some((h) => h.type === "app" && /start command moved to appCommand:|Old start command moved from app to appCommand/i.test(h.text)), "l'op migra il campo storico");
  const saved = fs.readFileSync(taskFile, "utf8");
  await assert.rejects(() => call({ op: "app", taskId: task.id, argv: ["sh", "-c", "x"] }), /not allowed/);
  assert.equal(fs.readFileSync(taskFile, "utf8"), saved, "un comando non valido non scrive niente");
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
      await request(agent, { op: "submit", taskId: task.id, role, result: { assignmentId: m.assignmentId, verdict, summary: `ok ${step}`, files, ...(step === "plan" && type === "work" ? { frontend: "app", paths: ["src/"], tests: playbookProofs(daemon.tasks.get(task.id).playbook) } : {}), models: [type === "review" || type === "gate" ? "b" : "a"] } }, 2000).catch(() => {});
    });
    await agent.subscribeAsync(T.inbox(id), { qos: 1 });
    live.set(id, agent);
    await agent.send(T.presence(id), { online: true }, { retain: true });
  }

  try {
    const reportFile = path.join(project, ".yano", "visual", "visual.json");
    for (let i = 0; i < 300 && !fs.existsSync(reportFile); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(reportFile), "il motore non ha scritto il rapporto");
    assert.deepEqual(calls, ["visual"]);
    const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
    assert.equal(report.status, "unavailable");

    const current = daemon.tasks.get(task.id);
    assert.equal(current.steps.visual.status, "done");
    assert.match(current.steps.visual.summary, /NON ESEGUITA/);
    assert.equal(current.steps.visual.calls, 3);
    assert.equal((current.history ?? []).find((h) => h.kind === "visual")?.verdict, "not_run");
    // Nessun incarico al passo visual; la QA è partita lo stesso.
    assert.equal(Object.values(current.assignments).some((a) => a.step === "visual"), false);
    assert.equal(current.assignments.qa?.step, "qa");
    // Diario e notifica raccontano che non è stata eseguita, mai "superata".
    const diaryFile = diary.fileFor(current);
    let text = "";
    for (let i = 0; i < 100; i++) {
      text = fs.existsSync(diaryFile) ? fs.readFileSync(diaryFile, "utf8") : "";
      if (/NON ESEGUITA/.test(text)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.match(text, /not_run|NON ESEGUITA/);
    assert.doesNotMatch(text, /QA visuale superata/);
    for (let i = 0; i < 40 && !notes.some((n) => n.event === "visual_not_run"); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(notes.some((n) => n.event === "visual_not_run"), JSON.stringify(notes.filter((n) => n.taskId)));
  } finally {
    stopped = true;
    for (const c of [client, orch, ...agents]) c.end(true);
    await daemon.stop();
    aedes.close();
    server.close();
  }
});

// Motore vero + MQTT vero + git vero; gli agenti e Herdr sono simulati.
import test from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("un task completo, dalla creazione al merge", { timeout: 30_000 }, async () => {
  const { Aedes } = await import("aedes");
  const aedes = await Aedes.createBroker();
  const server = createServer(aedes.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-"));
  process.env.YANO_HOME = path.join(tmp, "home");
  process.env.YANO_WORK = path.join(tmp, "work");
  process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;
  // La scansione la esegue il motore: strumenti finti e nessun finding.
  process.env.YANO_SCAN_TOOLS = fileURLToPath(new URL("fixtures/scan/tools.json", import.meta.url));
  process.env.YANO_SCAN_FAKE = fileURLToPath(new URL("fixtures/scan/cases/clean", import.meta.url));
  const project = path.join(tmp, "app");
  fs.mkdirSync(project);
  // Un foglio di stile: il progetto ha un'interfaccia, quindi la ricetta ha frontend e QA visuale.
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(path.join(project, "src", "app.css"), "body { margin: 0 }\n");
  fs.writeFileSync(path.join(project, "src", "App.tsx"), "export default function App() { return null; }\n");
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-m", "init");

  const { startDaemon } = await import("../src/daemon.mjs");
  const { connect, request, T } = await import("../src/bus.mjs");
  const real = await import("../src/herdr.mjs");
  const tabs = [];
  const commands = [];
  const workspaces = [];
  const closed = [];
  const live = new Map();
  // Un agente riavviato si ripresenta: senza, il motore non gli manderebbe l'incarico sulla
  // sessione nuova (tab riaperta al cambio di passo). L'etichetta della tab è "<ruolo> <task>".
  function rejoin(label) {
    const [role, taskId] = label.split(" ");
    setTimeout(() => {
      const id = `${taskId}.${role}`;
      live.get(id)?.send(T.presence(id), { online: true }, { retain: true }).catch(() => {});
    }, 30);
  }
  const fake = {
    agentCommand: real.agentCommand,
    launchScript: real.launchScript,
    openTab: ({ workspace, tab, script }) => (workspaces.push(workspace), tabs.push(tab.split(" ")[0]), commands.push(script), rejoin(tab), { tab: `w:${tabs.length}` }),
    closeTab: (ref) => closed.push(ref.tab),
    alert: () => {},
  };
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  const visual = async () => ({ status: "ok", checks: [{ name: "console", status: "ok", found: 0 }, { name: "overflow", status: "ok", found: 0 }, { name: "axe", status: "ok", found: 0 }], findings: [], probes: [], models: ["m"], calls: 0, errors: [] });
  const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, visual, log: () => {}, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
  const client = connect();
  const call = async (msg) => {
    const r = await request(client, msg, 5000);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  await new Promise((r) => client.once("connect", r));
  await new Promise((r) => setTimeout(r, 200));

  const task = await call({ op: "create", project, title: "prova", team: "dev" });
  daemon.tasks.get(task.id).advisor = null; // i test non dipendono dal modello scelto in team.json
  assert.deepEqual(tabs, ["cto", "backend", "frontend", "reviewer", "qa", "security"]);
  assert.deepEqual(commands.map((c) => path.basename(c, ".sh")), tabs.map((r) => `${task.id}.${r}`));

  assert.deepEqual([...new Set(workspaces)], ["sviluppo"]);
  // Supervisore: senza orchestratore e CTO collegati, li (ri)avvia.
  await daemon.supervise();
  // In medio il piano lo fa il CTO (contratto v37, C): è lui il primo incarico.
  assert.deepEqual(tabs.slice(6), ["orchestrator", "cto"]);
  // La tab riaperta è quella del ruolo che esegue il piano (il CTO in medio).
  assert.deepEqual(closed, ["w:1"]);
  tabs.length = 6;

  // Agenti finti: rispondono a ogni incarico scrivendo un file.
  const agents = [];
  for (const role of tabs) {
    const id = `${task.id}.${role}`;
    const agent = connect();
    agents.push(agent);
    agent.on("message", async (_t, payload) => {
      const m = JSON.parse(payload);
      if (m.type !== "assign") return;
      const kind = /passo "(\w+)" \((\w+)\)/.exec(m.text);
      const [, step, type] = kind;
      // Il QA lascia in giro un file, come fa next dev: deve occuparsene il CTO.
      if (type === "gate") fs.writeFileSync(path.join(task.worktree, "AGENTS.md"), "x");
      const files = type === "work" ? [`${step}.txt`] : [];
      for (const f of files) fs.writeFileSync(path.join(task.worktree, f), step);
      if (type === "cleanup") files.push("AGENTS.md");
      const verdict = { work: "done", review: "approved", gate: "passed", cleanup: "done" }[type];
      await request(agent, { op: "submit", taskId: task.id, role, result: { assignmentId: m.assignmentId, verdict, summary: `ok ${step}`, files, ...(step === "plan" && type === "work" ? { frontend: "app", paths: ["src/"], tests: playbookProofs(daemon.tasks.get(task.id).playbook) } : {}), models: [type === "review" || type === "gate" ? "b" : "a"] } });
    });
    await agent.subscribeAsync(T.inbox(id), { qos: 1 });
    live.set(id, agent);
    await agent.send(T.presence(id), { online: true }, { retain: true });
  }

  // Nessun intervento: dalla creazione al merge da solo, poi si ferma per la verifica (v29).
  let final;
  for (let i = 0; i < 600 && final?.status !== "review_pending"; i++) {
    await new Promise((r) => setTimeout(r, 50));
    final = await call({ op: "status", taskId: task.id });
  }
  assert.equal(final.status, "review_pending", JSON.stringify(final));
  assert.ok(final.review?.dueAt);
  assert.equal(final.review.suspended, null);
  assert.equal("approved" in final.review, false);
  // Agenti aperti e worktree ancora lì: dopo il merge non si chiude niente.
  const closedAtReview = closed.length;
  assert.equal(fs.existsSync(task.worktree), true, "il worktree resta");
  assert.ok(fs.existsSync(path.join(project, "AGENTS.md")));

  // L'utente conferma: ora (e solo ora) il task si chiude.
  const approved = await call({ op: "ok", taskId: task.id, by: "Maria da terminale" });
  assert.equal(approved.status, "done");
  assert.equal(approved.approved.by, "Maria da terminale");
  assert.equal(fs.existsSync(task.worktree), false, "a conferma avvenuta il worktree si rimuove");
  assert.ok(closed.length > closedAtReview, "le tab si chiudono alla conferma");
  assert.equal(git("rev-parse", "--verify", `refs/heads/yano/${task.id}`).trim().length, 40, "il branch resta");
  await assert.rejects(call({ op: "ok", taskId: task.id }), /task t1 is not waiting for your check \(status: done\)/);
  for (const f of ["plan.txt", "backend.txt", "frontend.txt"]) assert.ok(fs.existsSync(path.join(project, f)), f);
  const diary = fs.readFileSync(final.diary, "utf8");
  assert.ok(final.diary.startsWith(path.join(fs.realpathSync(project), ".yano", "logs")) || final.diary.startsWith(path.join(project, ".yano", "logs")), final.diary);
  assert.match(diary, /completed and merged/);
  assert.equal(git("status", "--porcelain").trim(), "", "il diario non sporca il progetto");
  await assert.rejects(call({ op: "retry", taskId: "t99" }), /unknown/);

  for (const c of [client, ...agents]) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

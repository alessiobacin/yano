// Un agente collegato che resta fermo: richiamo, poi passo bloccato con la diagnosi.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { agentStatus } from "../src/watchdog.mjs";

test("lo stato dell'agente: il battito conta più di Herdr", () => {
  assert.equal(agentStatus({ agent_status: "working" }, { busy: false }, true), "idle");
  assert.equal(agentStatus({ agent_status: "done" }, undefined, true), "idle");
  assert.equal(agentStatus({ agent_status: "idle" }, { busy: true }, true), "working");
  assert.equal(agentStatus({ agent_status: "blocked" }, { busy: true }, true), "blocked");
  assert.equal(agentStatus(undefined, undefined, true), "missing");
  assert.equal(agentStatus(undefined, undefined, false), "unknown");
});

test("agente fermo con incarico aperto: richiamato e poi bloccato con la diagnosi", { timeout: 30_000 }, async () => {
  const { default: Aedes } = await import("aedes");
  const aedes = new Aedes();
  const server = createServer(aedes.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-"));
  process.env.YANO_HOME = path.join(tmp, "home");
  process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;
  const project = path.join(tmp, "app");
  fs.mkdirSync(project);
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("commit", "--allow-empty", "-m", "init");

  const { startDaemon } = await import("../src/daemon.mjs");
  const { connect, request, T } = await import("../src/bus.mjs");
  const real = await import("../src/herdr.mjs");
  let n = 0;
  const alerts = [];
  const fake = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: () => ({ tab: `w:${++n}` }), closeTab: () => {}, alert: (t) => alerts.push(t) };
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  const daemon = startDaemon({ boxed: () => false, herdr: fake, health, log: () => {}, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 } });
  const client = connect();
  const wait = (ms = 150) => new Promise((r) => setTimeout(r, ms));
  const call = async (msg) => (await request(client, msg, 5000)).data;
  await new Promise((r) => client.once("connect", r));
  await wait(200);
  const task = await call({ op: "create", project, title: "prova", team: "dev" });
  daemon.tasks.get(task.id).advisor = null; // i test non dipendono dal modello scelto in team.json

  const planner = connect();
  const got = [];
  planner.on("message", (_t, p) => got.push(JSON.parse(p)));
  await planner.subscribeAsync(T.inbox(`${task.id}.backend`), { qos: 1 });
  await planner.send(T.presence(`${task.id}.backend`), { online: true }, { retain: true });
  await planner.send(T.activity(`${task.id}.backend`), { at: Date.now(), busy: false, tool: "bash npm test", error: "timeout" }, { retain: true });
  await wait();
  await daemon.guard();
  await wait();
  assert.ok(got.some((m) => m.type === "nudge" && m.brief.includes("INCARICO")), "richiamo con il testo dell'incarico");
  await daemon.guard();
  const status = await call({ op: "status", taskId: task.id });
  assert.deepEqual(status.blocked, ["plan"]);
  assert.match(status.blockReasons.plan, /fermo.*ultimo strumento: bash npm test.*ultimo errore: timeout/);
  assert.equal(alerts.length, 1);

  // Consulenze: concesse a chi esegue, con un tetto per passo, e registrate.
  await call({ op: "retry", taskId: task.id, note: "riprova" });
  const t = daemon.tasks.get(task.id);
  const ask = () => call({ op: "consult", taskId: task.id, role: "backend", assignmentId: t.assignments.backend.id, reason: "prova" });
  assert.equal((await ask()).allowed, false);
  t.advisor = { model: "forte", maxPerStep: 2, maxPerTask: 5 };
  const grant = await ask();
  assert.ok(grant.allowed && grant.brief.includes("INCARICO"));
  await call({ op: "consulted", taskId: task.id, consultId: grant.consultId, ok: true, model: "forte", usage: { input: 1, output: 1 } });
  assert.deepEqual(t.steps.plan.advisorModels, ["forte"]);
  await ask();
  assert.match((await ask()).why, /2 consulenze/);
  // Tempo scaduto: il motore chiede la consulenza da solo.
  got.length = 0;
  t.consults = [];
  t.assignments.backend.since = Date.now() - 11 * 60_000;
  await planner.send(T.activity(`${task.id}.backend`), { at: Date.now(), busy: true, tool: "", error: "" }, { retain: true });
  await wait();
  await daemon.guard();
  await wait();
  assert.ok(got.some((m) => m.type === "advise" && /limite 10/.test(m.reason)));

  for (const c of [client, planner]) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

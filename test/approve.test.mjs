// Comando rischioso: il motore lo registra, il passo si ferma, chi ha chiesto decide, il lavoro riprende.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";

test("autorizzazione: solo il comando identico approvato passa", { timeout: 30_000 }, async () => {
  const { default: Aedes } = await import("aedes");
  const aedes = new Aedes();
  const server = createServer(aedes.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-ok-"));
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
  const { connect, request } = await import("../src/bus.mjs");
  const real = await import("../src/herdr.mjs");
  const { loadTeam, teamRuleErrors } = await import("../src/config.mjs");
  assert.deepEqual(teamRuleErrors(loadTeam("remediation")), []);
  let n = 0;
  const scripts = [];
  const fake = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: ({ script }) => (scripts.push(script), { tab: `w:${++n}` }), closeTab: () => {}, alert: () => {} };
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  const daemon = startDaemon({ herdr: fake, health, log: () => {}, tickMs: 0 });
  const client = connect();
  const call = async (msg) => {
    const r = await request(client, msg, 5000);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  await new Promise((r) => client.once("connect", r));
  await new Promise((r) => setTimeout(r, 200));

  const task = await call({ op: "create", title: "sito giù", team: "remediation", project, requestedBy: "MCP monitor" });
  assert.equal(scripts.length, 1, "team su richiesta: parte solo chi ha un incarico");
  assert.match(fs.readFileSync(scripts[0], "utf8"), /YANO_REMOTE/);
  const guard = (command) => call({ op: "guard", taskId: task.id, role: "triage", command, why: "cancella file" });
  await assert.rejects(call({ op: "approve", taskId: task.id }), /nulla da autorizzare/);
  assert.deepEqual(await guard("[web] comando A"), { allowed: false });
  assert.equal((await call({ op: "status", taskId: task.id })).pending.command, "[web] comando A");
  const live = daemon.tasks.get(task.id);
  await call({ op: "submit", taskId: task.id, role: "triage", result: { assignmentId: live.assignments.triage.id, verdict: "needs_user", summary: "posso?", models: ["a"] } });
  assert.equal(live.steps.diagnose.status, "blocked");
  await call({ op: "approve", taskId: task.id, ok: true, by: "MCP monitor" });
  assert.equal(live.steps.diagnose.status, "working");
  assert.deepEqual(await guard("[web] comando A"), { allowed: true, denied: false });
  assert.deepEqual(await guard("[web] comando A --altro"), { allowed: false });
  await call({ op: "approve", taskId: task.id, ok: false, by: "MCP monitor" });
  assert.deepEqual(await guard("[web] comando A --altro"), { allowed: false, denied: true });
  const log = fs.readFileSync((await call({ op: "status", taskId: task.id })).diary, "utf8");
  assert.match(log, /approvato da MCP monitor: `\[web\] comando A`/);
  assert.match(log, /negato da MCP monitor/);

  client.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

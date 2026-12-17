// Sessione pi per passo: nuova quando cambia il passo, la stessa nei giri di correzione e dopo un riavvio.
import test from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-session-"));
process.env.YANO_HOME = path.join(tmp, "home");
const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const herdr = await import("../src/herdr.mjs");

test("l'id di sessione è per passo: stesso passo stesso id, passo diverso id diverso", () => {
  assert.equal(herdr.sessionId("t12.backend", "plan"), "yano-t12-backend-plan");
  assert.equal(herdr.sessionId("t12.backend", "backend"), "yano-t12-backend-backend");
  // Giri di correzione e riavvii dello stesso passo riaprono la stessa sessione.
  assert.equal(herdr.sessionId("t12.backend", "plan"), herdr.sessionId("t12.backend", "plan"));
  // Ruolo ancora senza incarico.
  assert.equal(herdr.sessionId("t12.qa"), "yano-t12-qa-idle");
  assert.equal(herdr.sessionId("t12.qa", ""), "yano-t12-qa-idle");
  // Caratteri che pi non accetta non arrivano al nome della sessione.
  assert.equal(herdr.sessionId("t12.fix", "a/b c"), "yano-t12-fix-a-b-c");
  assert.match(herdr.sessionId("t12.qa", "///"), /^[A-Za-z0-9].*[A-Za-z0-9]$/);
});

test("il comando dell'agente porta la sessione del passo corrente", async () => {
  const cmd = herdr.agentCommand({ id: "t12.backend", role: "backend", step: "plan", cwd: "/w", team: "dev", spec: { model: "group:kimi-k3.1-pro" }, promptFile: "/w/p.md" });
  assert.equal(cmd.args[cmd.args.indexOf("--session-id") + 1], "yano-t12-backend-plan");
  const next = herdr.agentCommand({ id: "t12.backend", role: "backend", step: "backend", cwd: "/w", team: "dev", spec: { model: "group:kimi-k3.1-pro" }, promptFile: "/w/p.md" });
  assert.notEqual(cmd.args.join(" "), next.args.join(" "));
  // Il limite dei comandi viaggia con lo script di lancio: vale anche dentro i container.
  assert.equal(cmd.env.YANO_BASH_TIMEOUT_MS, "600000");
  assert.equal(cmd.env.YANO_TEST_TIMEOUT_MS, "180000");
  process.env.YANO_BASH_TIMEOUT_MS = "30000";
  process.env.YANO_TEST_TIMEOUT_MS = "20000";
  try {
    const env = herdr.agentCommand({ id: "t12.backend", role: "backend", step: "plan", cwd: "/w", team: "dev", spec: { model: "group:kimi-k3.1-pro" }, promptFile: "/w/p.md" }).env;
    assert.equal(env.YANO_BASH_TIMEOUT_MS, "30000");
    assert.equal(env.YANO_TEST_TIMEOUT_MS, "20000");
  } finally {
    delete process.env.YANO_BASH_TIMEOUT_MS;
    delete process.env.YANO_TEST_TIMEOUT_MS;
  }
});

test("review: sessione per assignment, stabile su retry e pulita su assignment nuovo", () => {
  const base = { id: "t12.reviewer", role: "reviewer", step: "backend", cwd: "/w", team: "dev", spec: { model: "group:kimi-k3.1-pro" }, promptFile: "/w/p.md" };
  const sessionOf = (session) => herdr.agentCommand({ ...base, session }).args.at(-1);
  const first = herdr.agentCommand({ ...base, session: "t12-9" });
  const retry = herdr.agentCommand({ ...base, session: "t12-9" });
  const next = herdr.agentCommand({ ...base, session: "t12-12" });
  const value = (cmd) => cmd.args[cmd.args.indexOf("--session-id") + 1];
  assert.equal(value(first), "yano-t12-reviewer-t12-9");
  assert.equal(value(retry), value(first));
  assert.notEqual(value(next), value(first));
});

test("cambiando passo il motore riavvia la tab su una sessione nuova, poi non più", { timeout: 30_000 }, async () => {
  const project = path.join(tmp, "app");
  fs.mkdirSync(project);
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
  const opened = [];
  const closed = [];
  const fake = {
    agentCommand: real.agentCommand,
    launchScript: real.launchScript,
    openTab: ({ script }) => {
      const tab = `w:${opened.length + 1}`;
      opened.push({ script, file: path.basename(script, ".sh"), tab });
      return { tab, label: "x" };
    },
    closeTab: (ref) => closed.push(ref.tab),
    alert: () => {},
  };
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, log: () => {}, graceMs: 0, tickMs: 0 });
  const client = connect();
  const call = async (msg) => {
    const r = await request(client, msg, 5000);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  await new Promise((r) => client.once("connect", r));
  await new Promise((r) => setTimeout(r, 200));

  const task = await call({ op: "create", project, title: "prova", team: "dev" });
  const t = daemon.tasks.get(task.id);
  t.advisor = null;
  const tabsOf = (role) => opened.filter((o) => o.file === `${task.id}.${role}`);
  const scriptOf = (role) => fs.readFileSync(tabsOf(role).at(-1).script, "utf8");
  const sessionOf = (role) => /--session-id' '([^']+)'/.exec(scriptOf(role))[1];
  const agent = connect();
  try {
    // In medio il piano lo fa il CTO: il backend parte senza incarico ("idle").
    assert.equal(sessionOf("cto"), `yano-${task.id}-cto-plan`);
    assert.equal(sessionOf("backend"), `yano-${task.id}-backend-idle`);
    assert.equal(sessionOf("qa"), `yano-${task.id}-qa-idle`);
    const firstBackendTab = t.tabs.backend.tab;

    // Il CTO consegna il piano; il revisore lo approva.
    await agent.subscribeAsync(T.inbox(`${task.id}.backend`), { qos: 1 });
    await agent.send(T.presence(`${task.id}.backend`), { online: true }, { retain: true });
    await new Promise((r) => setTimeout(r, 150));
    await call({ op: "submit", taskId: task.id, role: "cto", result: { assignmentId: t.assignments.cto.id, verdict: "done", summary: "piano", models: ["a"], frontend: "nessuna", paths: ["src/"], tests: playbookProofs(t.playbook) } });
    const planReview = t.assignments.reviewer.id;
    await call({ op: "submit", taskId: task.id, role: "reviewer", result: { assignmentId: planReview, verdict: "approved", summary: "ok", models: ["b"] } });

    // Il backend passa da "idle" al passo vero: una sessione nuova e la vecchia tab chiusa.
    assert.equal(t.assignments.backend.step, "backend");
    assert.equal(sessionOf("backend"), `yano-${task.id}-backend-backend`);
    assert.equal(tabsOf("backend").length, 2);
    assert.ok(closed.includes(firstBackendTab), `tab chiuse: ${closed.join()}`);

    // L'agente si ricollega: riceve l'incarico e non viene riavviato di nuovo (stesso passo).
    await agent.send(T.presence(`${task.id}.backend`), { online: true }, { retain: true });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(tabsOf("backend").length, 2);

    // Il revisore ha già ruotato sul passo che controlla (il piano): la sessione lo dice.
    assert.equal(sessionOf("reviewer"), `yano-${task.id}-reviewer-${planReview}`);
    await call({ op: "submit", taskId: task.id, role: "backend", result: { assignmentId: t.assignments.backend.id, verdict: "done", summary: "fatto", models: ["a"] } });
    assert.equal(t.assignments.reviewer.step, "backend");
    assert.equal(sessionOf("reviewer"), `yano-${task.id}-reviewer-${t.assignments.reviewer.id}`);
  } finally {
    agent.end(true);
    client.end(true);
    await daemon.stop();
    await new Promise((r) => aedes.close(r));
    server.close();
  }
});

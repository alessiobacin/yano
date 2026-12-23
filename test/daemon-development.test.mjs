// Tipi di sviluppo nel motore vero (contratto v37): tipo validato prima del worktree, forma decisa
// dai file del progetto, coda che conserva il tipo, escalation sul diff prima della scansione.
// Broker vero, rete finta: nessun agente parla.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-dev-"));
process.env.YANO_HOME = path.join(tmp, "home");
// Scansione con strumenti finti: quella vera chiama la rete (OSV, npm audit) e nel container senza rete blocca il motore.
process.env.YANO_SCAN_TOOLS = fileURLToPath(new URL("fixtures/scan/tools.json", import.meta.url));
process.env.YANO_SCAN_FAKE = fileURLToPath(new URL("fixtures/scan/cases/clean", import.meta.url));

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");

const mkProject = (name, files = { "a.txt": "a\n" }) => {
  const project = fs.mkdtempSync(path.join(tmp, `${name}-`));
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.writeFileSync(path.join(project, file), text);
  }
  git("add", "-A");
  git("commit", "-m", "init");
  return project;
};

const fake = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: () => ({ tab: "w:1" }), closeTab: () => {}, alert: () => {}, panes: () => [], reportAgent: () => {} };
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, log: () => {}, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 0, maxRestarts: 0 } });
const client = connect();
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 150));

const call = async (msg) => {
  const r = await request(client, msg, 20_000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const errorOf = async (msg) => (await request(client, msg, 20_000)).error;
const submit = (task, role, result) => call({ op: "submit", taskId: task.id, role, result: { assignmentId: task.assignments[role].id, models: [role === "reviewer" ? "b" : "a"], ...result } });

after(async () => {
  client.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

// Veloce backend-only: piano e sviluppo sullo stesso agente, la review la fa il reviewer.
const toScan = async (created) => {
  const task = daemon.tasks.get(created.id);
  await submit(task, "backend", { verdict: "done", summary: "piano", frontend: "nessuna", paths: ["src/"], tests: playbookProofs(task.playbook) });
  await submit(task, "reviewer", { verdict: "approved", summary: "ok" });
  await daemon.gate();
  return task;
};

test("tipo ignoto: il task non nasce e nessun worktree è creato", async () => {
  const project = mkProject("ignoto");
  const before = execFileSync("git", ["branch", "--list", "yano/*"], { cwd: project, encoding: "utf8" });
  const error = await errorOf({ op: "create", project, title: "x", team: "dev", development: "lento" });
  assert.match(error, /invalid development type: lento \(veloce, medio, approfondito\)/);
  assert.equal(execFileSync("git", ["branch", "--list", "yano/*"], { cwd: project, encoding: "utf8" }), before, "nessun worktree, nessun branch");
});

test("tipo e forma si congelano nel task; la forma la decidono i file, non il piano", async () => {
  const backend = mkProject("solo-backend");
  const one = await call({ op: "create", project: backend, title: "solo backend", team: "dev", development: "veloce" });
  const task = daemon.tasks.get(one.id);
  assert.deepEqual({ ...task.development, escalatedAt: task.development.escalatedAt }, { type: "veloce", backendOnly: true, evidence: [], sensitive: false, escalatedAt: null, chosenBy: "utente" });
  assert.deepEqual(Object.keys(task.steps).sort(), ["fullstack", "merge", "plan", "scan"]);

  // Con next in package.json il progetto ha un'interfaccia: passi frontend e visual.
  const ui = mkProject("con-ui", { "package.json": JSON.stringify({ dependencies: { next: "15" } }), "src/a.js": "1\n" });
  const two = await call({ op: "create", project: ui, title: "con ui", team: "dev", development: "medio" });
  const second = daemon.tasks.get(two.id);
  assert.equal(second.development.backendOnly, false);
  assert.deepEqual(second.development.evidence, ["package.json: next"]);
  assert.ok(second.steps.frontend && second.steps.visual, "frontend e QA visuale attivi");

  // Senza il campo il tipo è `medio` con scelta predefinita.
  const third = await call({ op: "create", project: mkProject("predefinito"), title: "predefinito", team: "dev" });
  assert.equal(daemon.tasks.get(third.id).development.type, "medio");
  assert.equal(daemon.tasks.get(third.id).development.chosenBy, "predefinito");
});

test("la coda conserva il tipo e lo ripassa alla creazione", async () => {
  const project = mkProject("coda");
  // I task dei test precedenti occupano i posti: qui la coda serve libera.
  await call({ op: "queue", action: "max", value: 8 });
  const { item } = await call({ op: "queue", action: "add", project, title: "in coda", team: "dev", development: "approfondito" });
  assert.equal(item.development, "approfondito");
  const wrong = await errorOf({ op: "queue", action: "add", project, title: "sbagliata", team: "dev", development: "lento" });
  assert.match(wrong, /invalid development type: lento \(veloce, medio, approfondito\)/);
  // Un tipo ignoto non lascia una voce a metà: resta solo quella buona.
  const list = await call({ op: "queue", action: "list" });
  assert.deepEqual(list.items.map((i) => i.development ?? null), ["approfondito"]);
  await daemon.promote();
  const after = await call({ op: "queue", action: "list" });
  const started = daemon.tasks.get(after.items[0].taskId);
  assert.equal(started.development.type, "approfondito");
  assert.equal(started.development.chosenBy, "utente");
});

test("diff sensibile prima della scansione: reviewer e security una volta sola", async () => {
  const project = mkProject("sensibile");
  const created = await call({ op: "create", project, title: "auth", team: "dev", development: "veloce" });
  const task = await toScan(created);
  // Il lavoro tocca un file di autenticazione: il diff lo dice, non il piano.
  fs.mkdirSync(path.join(task.worktree, "src", "auth"), { recursive: true });
  fs.writeFileSync(path.join(task.worktree, "src", "auth", "session.ts"), "export const session = 1;\n");
  await submit(task, "backend", { verdict: "done", summary: "fatto", files: ["src/auth/session.ts"] });
  await submit(task, "reviewer", { verdict: "approved", summary: "ok" });
  // La scansione parte dal motore; l'escalation avviene prima.
  for (const end = Date.now() + 10_000; !task.steps.security && Date.now() < end;) await new Promise((r) => setTimeout(r, 25));
  assert.ok(task.steps.security, "security aggiunto prima della scansione");
  assert.ok(task.steps.reviewer && task.playbook.steps.find((s) => s.id === "reviewer").kind === "gate", "gate reviewer aggiunto");
  assert.equal(task.development.sensitive, true);
  assert.ok(task.playbook.steps.find((s) => s.id === "merge").needs.includes("security"));
  // Il percorso E la riga aggiunta: entrambi autenticazione, nessun altro file.
  assert.deepEqual(task.development.locations, [
    { file: "src/auth/session.ts", category: "autenticazione" },
    { file: "src/auth/session.ts", line: 1, category: "autenticazione" },
  ]);
  // Idempotente: una seconda valutazione non duplica niente.
  const steps = task.playbook.steps.length;
  const { escalate } = await import("../src/development.mjs");
  escalate(task, { paths: ["src/auth/session.ts"], diff: "" });
  assert.equal(task.playbook.steps.length, steps);
});

test("diff sensibile in un percorso neutro: la riga del diff basta", async () => {
  const project = mkProject("neutro");
  const created = await call({ op: "create", project, title: "handler", team: "dev", development: "veloce" });
  const task = await toScan(created);
  fs.mkdirSync(path.join(task.worktree, "src", "api"), { recursive: true });
  fs.writeFileSync(path.join(task.worktree, "src", "api", "handler.js"), "export const ok = (t) => verifyJwt(t) && true;\n");
  await submit(task, "backend", { verdict: "done", summary: "fatto", files: ["src/api/handler.js"] });
  await submit(task, "reviewer", { verdict: "approved", summary: "ok" });
  for (const end = Date.now() + 10_000; !task.steps.security && Date.now() < end;) await new Promise((r) => setTimeout(r, 25));
  assert.ok(task.steps.security, "il contenuto del diff ha fatto scattare l'escalation");
  assert.deepEqual(task.development.locations, [{ file: "src/api/handler.js", line: 1, category: "autenticazione" }]);
});

test("un diff senza segnali non aggiunge nessun gate", async () => {
  const project = mkProject("quieto");
  const created = await call({ op: "create", project, title: "formattazione", team: "dev", development: "veloce" });
  const task = await toScan(created);
  fs.writeFileSync(path.join(task.worktree, "a.txt"), "b\n");
  await submit(task, "backend", { verdict: "done", summary: "fatto", files: ["a.txt"] });
  await submit(task, "reviewer", { verdict: "approved", summary: "ok" });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(task.development.sensitive, false);
  assert.ok(!task.steps.security, "nessun gate in più");
  assert.deepEqual(task.playbook.steps.find((s) => s.id === "merge").needs, ["scan"]);
});

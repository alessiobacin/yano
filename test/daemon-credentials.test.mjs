// Credenziali prima del task, nel motore vero (MQTT su una porta effimera scelta dal sistema).
// Il controllo delle credenziali è iniettato: qui conta la logica del motore, non il broker.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-cred-daemon-"));
process.env.YANO_HOME = path.join(tmp, "home");
// Scansione finta: nessuno strumento reale (gitleaks/semgrep/osv) sui progetti finti.
const FIX = fileURLToPath(new URL("fixtures/scan/", import.meta.url));
process.env.YANO_SCAN_TOOLS = path.join(FIX, "tools.json");
process.env.YANO_SCAN_FAKE = path.join(FIX, "cases", "clean");
process.env.YANO_TESTS_CMD = "node suite.mjs";

const { Aedes } = await import("aedes");
const startBroker = async () => {
  const aedes = await Aedes.createBroker();
  const server = createServer(aedes.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { aedes, server };
};
const { aedes, server } = await startBroker();
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon, credentialsRecheckMs } = await import("../src/daemon.mjs");
const { request } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");
const { HOME } = await import("../src/config.mjs");
const engine = await import("../src/engine.mjs");

after(async () => {
  await new Promise((r) => aedes.close(r));
  await new Promise((r) => server.close(r));
});

test("broker su porta effimera: due avvii consecutivi non collisionano", { timeout: 10_000 }, async () => {
  const second = await startBroker();
  assert.notEqual(second.server.address().port, server.address().port);
  await new Promise((r) => second.aedes.close(r));
  await new Promise((r) => second.server.close(r));
});

const fake = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: ({ tab }) => ({ tab: `w:${tab}` }),
  closeTab: () => {},
  alert: () => {},
  panes: () => [],
  reportAgent: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const mkProject = (name) => {
  const project = fs.mkdtempSync(path.join(tmp, `${name}-`));
  git(project, "init", "-b", "main");
  git(project, "config", "user.email", "t@t");
  git(project, "config", "user.name", "t");
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name, version: "0.0.0" }));
  fs.writeFileSync(path.join(project, "suite.mjs"), "console.log('# pass 1\\n# fail 0');\n");
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "init");
  return project;
};

/** Quello che il controllo delle credenziali dice in questo momento. */
const verdicts = { COMMON: ["COMMON: controllo fallito (deploy missing) — yano server check COMMON"] };

async function boot() {
  const daemon = startDaemon({ tests: { sandbox: false },
    boxed: () => false, herdr: fake, health, log: () => {}, graceMs: 0, tickMs: 0,
    credentials: { missing: async (names) => names.flatMap((n) => verdicts[n] ?? []) },
  });
  const { connect } = await import("../src/bus.mjs");
  const client = connect();
  await new Promise((r) => client.once("connect", r));
  await new Promise((r) => setTimeout(r, 150));
  const call = async (msg) => {
    const r = await request(client, msg, 20_000);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  const op = (msg) => request(client, msg, 20_000);
  return { daemon, client, call, op };
}

test("YANO_CREDENTIALS_RECHECK_MS: assente, 0, negativo o non numerico -> 60000; minimo 5000", () => {
  for (const value of [undefined, "", "0", "-5", "abc", "NaN"]) assert.equal(credentialsRecheckMs({ YANO_CREDENTIALS_RECHECK_MS: value }), 60_000, String(value));
  assert.equal(credentialsRecheckMs({ YANO_CREDENTIALS_RECHECK_MS: "1000" }), 5000);
  assert.equal(credentialsRecheckMs({ YANO_CREDENTIALS_RECHECK_MS: "120000" }), 120_000);
});

test("create con una credenziale non pronta: nessun task, nessun worktree, comando esatto nell'errore", async () => {
  const { daemon } = await boot();
  const project = mkProject("bloccato");
  verdicts.COMMON = ["COMMON: controllo fallito (deploy missing) — yano server check COMMON"];
  await assert.rejects(
    () => daemon.external.create({ project, title: "x", description: "y", team: "dev", credentials: ["COMMON"] }),
    /yano server check COMMON/,
  );
  assert.equal(daemon.tasks.size, 0, "il task non deve nascere");
  assert.ok(!fs.readdirSync(project).some((f) => f.startsWith(".yano")), "nessun worktree");
  daemon.stop();
});

test("create con credenziali pronte: task creato, nomi nel task e nel brief", async () => {
  const { daemon } = await boot();
  const project = mkProject("pronto");
  verdicts.COMMON = [];
  const t = await daemon.external.create({ project, title: "x", description: "y", team: "dev", credentials: ["COMMON", "APP_DB_URL"] });
  const task = daemon.tasks.get(t.id);
  assert.deepEqual(task.credentials, ["COMMON", "APP_DB_URL"]);
  assert.match(engine.brief(task, task.assignments.cto), /Credenziali richieste e verificate: COMMON, APP_DB_URL/);
  daemon.stop();
});

test("guard con missing: pausa del task, passo bloccato, avviso credenziali; approve rifiutato", async () => {
  const { daemon, op } = await boot();
  const project = mkProject("pausa");
  verdicts.COMMON = [];
  const t = await daemon.external.create({ project, title: "x", description: "y", team: "dev" });
  const task = daemon.tasks.get(t.id);
  const step = task.assignments.cto.step;
  const r = await op({ op: "guard", taskId: t.id, role: "cto", server: "COMMON", command: "systemctl restart app", missing: "COMMON", why: "server non registrato" });
  assert.equal(r.ok, true, r.error);
  assert.equal(task.pending.kind, "credentials");
  assert.equal(task.steps[step].status, "blocked");
  // non c'è nulla da autorizzare: approve lo dice e non tocca il pending
  const no = await op({ op: "approve", taskId: t.id });
  assert.equal(no.ok, false);
  assert.match(no.error, /a credential is missing:[\s\S]*\(there is nothing to authorize\)/);
  assert.equal(task.pending.kind, "credentials");
  daemon.stop();
});

test("guard con un nome di credenziale iniettato: rifiutato, nessun comando da lanciare", async () => {
  const { daemon, op } = await boot();
  const project = mkProject("iniezione");
  verdicts.COMMON = [];
  const t = await daemon.external.create({ project, title: "x", description: "y", team: "dev" });
  const task = daemon.tasks.get(t.id);
  const step = task.assignments.cto.step;
  const r = await op({ op: "guard", taskId: t.id, role: "cto", server: "COMMON", command: "uptime", missing: "X; touch /tmp/pwned", why: "server non registrato" });
  assert.equal(r.ok, false);
  assert.match(r.error, /invalid credential name:/);
  assert.equal(task.pending, undefined, "nessun pending creato");
  assert.equal(task.steps[step].status === "blocked", false, "il passo non va in pausa per un nome non valido");
  assert.ok(!JSON.stringify(task.history ?? []).includes("touch /tmp/pwned"));
  // un nome valido invece mette in pausa, come prima
  const ok = await op({ op: "guard", taskId: t.id, role: "cto", server: "COMMON", command: "uptime", missing: "COMMON", why: "server non registrato" });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(task.pending.kind, "credentials");
  daemon.stop();
});

test("recheck: appena la credenziale passa, il pending sparisce e il passo riparte", async () => {
  const { daemon } = await boot();
  const project = mkProject("riprende");
  verdicts.COMMON = [];
  const t = await daemon.external.create({ project, title: "x", description: "y", team: "dev" });
  const task = daemon.tasks.get(t.id);
  const step = task.assignments.cto.step;
  await daemon.external.create({ project: mkProject("altro"), title: "z", description: "y", team: "dev" });
  // pausa a metà task
  verdicts.COMMON = ["COMMON: controllo fallito (deploy missing) — yano server check COMMON"];
  const paused = engine.credentialsMissing(task, { step, names: ["COMMON"], why: "server non registrato", commands: ["yano server check COMMON"] });
  assert.ok(paused.ok);
  // il giro a credenziale ancora mancante non cambia nulla
  await daemon.recheck();
  assert.equal(task.pending.kind, "credentials");
  // appena passa, riparte da solo
  verdicts.COMMON = [];
  const resumed = await daemon.recheck();
  assert.ok(resumed.includes(t.id), `ripresi: ${resumed.join(', ')}`);
  assert.equal(task.pending, undefined);
  assert.notEqual(task.steps[step].status, "blocked");
  assert.ok(task.history.some((h) => h.type === "retry" && /credenziali pronte/.test(h.text ?? "")), "il diario dice quali credenziali si sono sbloccate");
  daemon.stop();
});

test("MCP create_task inoltra i nomi delle credenziali al motore", async () => {
  const { callTool } = await import("../src/mcp.mjs");
  let seen;
  const api = { create: async (args) => ((seen = args), { id: "t9" }) };
  await callTool(api, { name: "revisore" }, "dev", "create_task", { title: "x", description: "y", credentials: ["COMMON"] });
  assert.deepEqual(seen.credentials, ["COMMON"]);
  assert.equal(seen.team, "dev");
});

test("recheck non è un'operazione dei team: TEAM_OPS invariato", async () => {
  const { TEAM_OPS } = await import("../src/daemon.mjs");
  for (const op of ["submit", "consult", "consulted", "guard"]) assert.ok(TEAM_OPS.has(op), op);
  assert.ok(!TEAM_OPS.has("recheck"));
});

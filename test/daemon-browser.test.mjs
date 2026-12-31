// Op `browser` del motore (q82): un team misura solo i propri task, la foto va dove dice yano. Browser e box finti.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { playbookProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-bb-op-"));
delete process.env.YANO_TOPICS;
process.env.YANO_HOME = path.join(tmp, "home");

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");
const { HOME } = await import("../src/config.mjs");

// Tutto ciò che il motore chiede al container passa di qui: si registra, non si esegue.
const calls = [];
const boxes = {
  APP: "/opt/yano",
  AGENT_DIR: "/home/node/yano-agent",
  RUN_DIR: "/home/node/yano-run",
  boxName: (team) => `yano-${team}`,
  tmpDir: (id) => `/work/tmp/${id}`,
  ensureBox: () => {},
  createBoxWorktree: (_team, project, id) => ({ team: "dev", root: project, base: "main", worktree: `/work/tasks/${id}`, branch: `yano/${id}` }),
  writeFile: () => {},
  chownBoxWorktree: () => {}, // t171: fake, nessun docker
  copyIn: (_team, files) => files,
  killAgents: () => {},
  removeBoxWorktree: () => {},
  syncBase: () => {},
  publishBranch: () => {},
  worktreeGit: () => (...args) => (calls.push(args), ""),
  exec: (_team, args) => {
    calls.push(args);
    if (!args.includes("--json")) return "";
    return JSON.stringify({ commit: "a".repeat(40), status: "passed", command: "npm test", durationMs: 1, counts: { pass: 1, fail: 0 }, errors: "" });
  },
  execStatus: (_team, command, opts) => {
    calls.push([...command, JSON.stringify(opts)]);
    return { status: 0, stdout: "ok 1\n", stderr: "" };
  },
};

const scripts = [];
const herdr = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: ({ tab, script }) => (scripts.push(script), { tab: `w:${tab}` }),
  closeTab: () => {},
  alert: () => {},
  panes: () => [],
  reportAgent: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };

const mkProject = (name) => {
  const project = fs.mkdtempSync(path.join(tmp, `${name}-`));
  // Un repository vero: il motore legge l'elenco dei file del progetto dal Mac (contratto v37, B).
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-m", "init");
  return project;
};

const asked = [];
const browser = async ({ path: page }, options) => {
  asked.push({ path: page, options });
  return { results: [{ measure: "desktop-1280x800", png: Buffer.from("PNG").toString("base64") }], blocked: [] };
};
const clients = [];
const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => true, boxes, browser, herdr, health, log: () => {}, graceMs: 0, tickMs: 0 });
const client = connect();
clients.push(client);
await new Promise((r) => client.once("connect", r));
await new Promise((r) => setTimeout(r, 150));

const call = async (msg) => {
  const r = await request(client, msg, 20_000);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const create = async (project, title = "prova") => daemon.tasks.get((await call({ op: "create", project, title, team: "dev" })).id);

after(async () => {
  for (const c of clients) c.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});

test("browser: porta del task decisa dal motore, foto nel worktree, niente task altrui", async () => {
  const task = await create(mkProject("bb"), "misura");
  const written = [];
  boxes.writeFile = (_team, file, data) => written.push([file, data]);
  asked.length = 0;
  const out = await call({ op: "browser", taskId: task.id, path: "/x", port: 3200, container: "altro" });
  assert.deepEqual(asked, [{ path: "/x", options: { port: task.port, container: "yano-dev" } }]);
  const file = `${task.worktree}/.yano/browser/desktop-1280x800.png`;
  assert.equal(out.results[0].screenshot, file);
  assert.equal(out.results[0].png, undefined);
  assert.deepEqual(written.filter(([f]) => f.endsWith(".png")).map(([f, d]) => [f, String(d)]), [[file, "PNG"]]);
  assert.ok(calls.some((a) => a[0] === "rm" && a[2] === file));

  const asTeam = async (team) => {
    const reqId = `bb-${team}`;
    await client.subscribeAsync(`yano/teams/${team}/replies/${reqId}`);
    const reply = new Promise((resolve) => client.on("message", (t, p) => t.endsWith(`/replies/${reqId}`) && resolve(JSON.parse(p))));
    await client.publishAsync(`yano/teams/${team}/engine/inbox`, JSON.stringify({ op: "browser", taskId: task.id, path: "/", reqId }), { qos: 1 });
    return reply;
  };
  asked.length = 0;
  const other = await asTeam("ops");
  assert.equal(other.ok, false);
  assert.match(other.error, /cannot run browser/);
  assert.equal(asked.length, 0);
  assert.equal((await asTeam("dev")).ok, true);
  await assert.rejects(call({ op: "browser", taskId: "t999" }), /not running/);
});

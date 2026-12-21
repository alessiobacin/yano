import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { pbkdf2Sync } from "node:crypto";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-box-"));
process.env.YANO_HOME = path.join(tmp, "home");
// L'indirizzo del broker si legge al primo import: va deciso subito.
const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

test("broker: password nel formato di mosquitto e un ramo per team", async () => {
  const { passwordHash, acl } = await import("../src/broker.mjs");
  const [, kind, iterations, salt, hash] = passwordHash("segreta").split("$");
  assert.equal(kind, "7");
  assert.equal(pbkdf2Sync("segreta", Buffer.from(salt, "base64"), Number(iterations), 64, "sha512").toString("base64"), hash);
  assert.match(acl(["dev"]), /user team-dev\ntopic readwrite yano\/teams\/dev\/#\n$/);
});

test("container: nessuna cartella del Mac, niente socket docker, niente privilegi; segreti solo all'avvio", async () => {
  const { runArgs, boxEnv, APP, AGENT_DIR } = await import("../src/box.mjs");
  const args = runArgs("dev", { tag: "img:1", config: "c", envFile: "/tmp/e", container: { cpus: 6, memory: "8g" } });
  const volumes = args.filter((_a, i) => args[i - 1] === "-v");
  assert.ok(volumes.every((v) => !v.startsWith("/")), volumes.join());
  assert.ok(!args.join(" ").includes("docker.sock"));
  assert.ok(args.includes("--cap-drop") && args.includes("no-new-privileges"));
  assert.equal(args[args.indexOf("--memory") + 1], "8g");
  const envApi = await import("../src/env.mjs");
  const oldScope = process.env.OMNI_YANO_SCOPE;
  delete process.env.OMNI_YANO_SCOPE;
  envApi.set("OMNI_YANO_SCOPE", "scope-da-env");
  let env;
  try { env = boxEnv("dev", { mqtt: { dev: "m" }, gateway: { dev: "g" } }); } finally {
    envApi.remove("OMNI_YANO_SCOPE");
    if (oldScope !== undefined) process.env.OMNI_YANO_SCOPE = oldScope;
  }
  assert.equal(env.OMNI_YANO_SCOPE, "scope-da-env", "lo scope risolto dal motore da .env arriva nel container");
  assert.equal(env.YANO_TOPICS, "yano/teams/dev");
  assert.ok(!args.join(" ").includes(env.YANO_MQTT_PASSWORD + " "));
  assert.equal(env.YANO_CODE_URL, "http://host.docker.internal:7046/code");
  assert.equal(env.OMNI_CODE_KEY, undefined);
  assert.equal(env.OMNI_CODE_URL, undefined);
  for (const f of ["teams/base.Dockerfile", "teams/dev/Dockerfile", "teams/team-and-agent-builder/Dockerfile", "teams/yano-base.Dockerfile"]) {
    assert.match(fs.readFileSync(path.join(process.cwd(), f), "utf8"), /ln -sf \/opt\/yano\/bin\/yano\.mjs \/usr\/local\/bin\/yano/);
  }
  assert.ok(fs.statSync(path.join(process.cwd(), "bin/yano.mjs")).mode & 0o111, "bin/yano.mjs eseguibile");
  assert.match(fs.readFileSync(path.join(process.cwd(), "bin/yano.mjs"), "utf8"), /^#!\/usr\/bin\/env node/);

  const herdr = await import("../src/herdr.mjs");
  const cmd = herdr.agentCommand({ id: "t1.qa", role: "qa", cwd: "/work/tasks/t1", team: "dev", spec: { model: "group:kimi-k3.1-pro", skills: ["qa-and-release"] }, promptFile: "/home/node/yano-run/t1.qa.md", extensions: ["caveman"], box: { name: "yano-dev", root: APP, agentDir: AGENT_DIR } });
  const text = fs.readFileSync(herdr.launchScript(cmd), "utf8");
  assert.match(text, /exec docker exec -it .*-w '\/work\/tasks\/t1' 'yano-dev' pi-bolt/);
  assert.ok(text.includes("'/opt/yano/teams/dev/skills/qa-and-release'"));
  assert.ok(!text.includes(path.resolve("teams")), "percorsi del Mac nel comando del container");
  assert.ok(!/PASSWORD|YANO_BROKER|YANO_HOME/.test(text));
});

test("un team in container consegna solo i propri task e non comanda il motore", { timeout: 20_000 }, async () => {
  const project = path.join(tmp, "app");
  fs.mkdirSync(project);
  const git = (...a) => execFileSync("git", a, { cwd: project });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");

  const { startDaemon } = await import("../src/daemon.mjs");
  const { connect } = await import("../src/bus.mjs");
  const real = await import("../src/herdr.mjs");
  const reported = [];
  let n = 0;
  const herdr = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: () => ({ tab: `w:${++n}` }), closeTab: () => {}, alert: () => {}, reportAgent: (_ref, role, status) => reported.push(`${role} ${status}`) };
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr, health, log: () => {}, tickMs: 0 });
  const client = connect();
  await new Promise((r) => client.once("connect", r));
  await new Promise((r) => setTimeout(r, 200));
  let seq = 0;
  const ask = async (root, msg) => {
    const reqId = `r${++seq}`;
    await client.subscribeAsync(`${root}/replies/${reqId}`);
    const answer = new Promise((r) => client.on("message", (t, p) => t.endsWith(`/${reqId}`) && r(JSON.parse(p))));
    await client.send(`${root}/engine/inbox`, { ...msg, reqId });
    return answer;
  };
  const created = await ask("yano", { op: "create", project, title: "x", team: "dev" });
  assert.ok(created.data, `create fallita: ${created.error}`);
  const task = created.data;
  daemon.tasks.get(task.id).box = true;

  assert.match((await ask("yano/teams/dev", { op: "create", project, title: "y" })).error, /non può eseguire create/);
  assert.match((await ask("yano/teams/dev", { op: "close", taskId: task.id })).error, /non può eseguire close/);
  assert.match((await ask("yano/teams/altro", { op: "submit", taskId: task.id, role: "cto", result: {} })).error, /non può eseguire submit/);
  // Per il proprio team la richiesta arriva al motore (che poi la valuta).
  assert.doesNotMatch((await ask("yano/teams/dev", { op: "submit", taskId: task.id, role: "cto", result: { assignmentId: "no" } })).error, /non può eseguire/);

  await client.send(`yano/teams/dev/agents/${task.id}.qa/activity`, { at: Date.now(), busy: true });
  await client.send(`yano/teams/altro/agents/${task.id}.cto/activity`, { at: Date.now(), busy: true });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(reported, ["qa working"]);

  await client.endAsync();
  await daemon.stop();
  await new Promise((r) => aedes.close(r));
  server.close();
});

test("killArgs: la pulizia gira anche come uid dell'agente, con gruppo 2000 (come node non vede i loro processi)", async () => {
  const { killArgs } = await import("../src/box.mjs");
  const comeNode = killArgs("dev", "t1\\.qa$");
  assert.ok(!comeNode.includes("--user"));
  const comeAgente = killArgs("dev", "t1\\.qa$", 2005);
  assert.deepEqual(comeAgente.slice(0, 3), ["exec", "--user", "2005:2000"]);
  assert.ok(comeAgente.includes("yano-dev"));
});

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
  const env = boxEnv("dev", { mqtt: { dev: "m" }, gateway: { dev: "g" } });
  assert.equal(env.YANO_TOPICS, "yano/teams/dev");
  assert.ok(!args.join(" ").includes(env.YANO_MQTT_PASSWORD + " "));

  const herdr = await import("../src/herdr.mjs");
  const cmd = herdr.agentCommand({ id: "t1.qa", role: "qa", cwd: "/work/tasks/t1", team: "dev", spec: { skills: ["qa-and-release"] }, promptFile: "/home/node/yano-run/t1.qa.md", extensions: ["caveman"], box: { name: "yano-dev", root: APP, agentDir: AGENT_DIR } });
  const text = fs.readFileSync(herdr.launchScript(cmd), "utf8");
  assert.match(text, /exec docker exec -it .*-w '\/work\/tasks\/t1' 'yano-dev' pi-bolt/);
  assert.ok(text.includes("'/opt/yano/teams/dev/skills/qa-and-release'"));
  assert.ok(!text.includes(path.resolve("teams")), "percorsi del Mac nel comando del container");
  assert.ok(!/PASSWORD|YANO_BROKER|YANO_HOME/.test(text));
});

test("un utente di sistema per agente: uid, HOME e .gitconfig propri", async () => {
  const box = await import("../src/box.mjs");
  assert.equal(box.AGENTS_MAX, 16);
  const roles = box.agentSlots("dev");
  assert.deepEqual(roles, [...roles].sort(), "lo slot è l'ordine alfabetico dei ruoli");
  assert.deepEqual(box.agentUids("dev"), roles.map((_role, slot) => 2001 + slot));
  assert.deepEqual(box.agentIdentity("dev", "backend"), {
    uid: 2001, home: "/home/node/agents/a1", agentDir: "/home/node/agents/a1/pi", gitConfig: "/home/node/agents/.gitconfig",
  });
  assert.equal(box.agentHome(2003), "/home/node/agents/a3");
  assert.equal(box.agentIdentity("dev", "non-esiste"), null);
  assert.equal(box.agentUid("dev", "non-esiste"), null);
  // mai un uid riusato: oltre il sedicesimo si ferma
  assert.throws(() => box.slotUid(16), /al massimo 16 agenti per team/);
});

test("preparazione delle case: container usa-e-getta; il container degli agenti resta senza capability", async () => {
  const box = await import("../src/box.mjs");
  const args = box.provisionArgs("dev");
  assert.equal(args[0], "run", "la preparazione è un container nuovo, non un exec in quello degli agenti");
  assert.ok(args.includes("--rm") && !args.includes("exec"));
  assert.equal(args[args.indexOf("--user") + 1], "0");
  assert.deepEqual(args.filter((_a, i) => args[i - 1] === "-v"), ["yano-dev-work:/work", "yano-dev-home:/home/node"]);
  const script = args.at(-1);
  // volumi già esistenti (file di node): tornano scrivibili dagli agenti, senza perdere niente
  assert.match(script, /chgrp -R agents \/work/);
  assert.match(script, /chmod 2775/);
  assert.match(script, /g\+rwX/);
  assert.match(script, /chown -R \$\(\(2000\+slot\)\):agents/, "ogni casa è dell'agente");
  assert.match(script, /directory = \*/);
  assert.match(script, /\[user\]/);
  // il repo condiviso non deve eseguire codice di un agente quando ne committa un altro
  assert.match(script, /chmod 2755 "\$repo"/, 'il root del repo non si può svuotare dal gruppo');
  assert.match(script, /chmod 644 "\$repo\/config"/, 'la config del repo non è scrivibile dal gruppo');
  assert.match(script, /rm -rf "\$repo\/hooks"/);
  assert.match(script, /mkdir -p "\$repo\/hooks"/, 'cartella hooks ricreata vuota');
  // la stessa chiusura si applica al repo appena creato (nasce dopo la preparazione)
  const lock = box.lockRepoArgs('/work/repos/abc.git');
  assert.deepEqual(lock.slice(0, 4), ['sh', '-c', lock[2], 'sh']);
  assert.equal(lock.at(-1), '/work/repos/abc.git');
  for (const piece of ['chmod 2755', 'chmod 644', 'rm -rf', 'mkdir -p']) assert.ok(lock[2].includes(piece), piece);

  // il container degli agenti: nessuna capability in più, nessun root
  const run = box.runArgs("dev", { tag: "t", config: "c", envFile: "/tmp/e", container: {} });
  assert.equal(run[run.indexOf("--cap-drop") + 1], "ALL");
  assert.ok(run.includes("no-new-privileges"));
  assert.ok(!run.includes("--privileged") && !run.includes("--user") && !run.includes("--cap-add"));

  // il motore dentro il box gira come node con umask 0002: nessun comando vuole root
  const engine = box.engineExecArgs("dev", ["git", "-C", "/work/tasks/t1", "status"]);
  assert.deepEqual(engine.slice(0, 5), ["exec", "--user", "node", "yano-dev", "sh"]);
  assert.match(engine.join(" "), /umask 0002/);
  assert.deepEqual(engine.slice(-5), ["sh", "git", "-C", "/work/tasks/t1", "status"]);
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
  const daemon = startDaemon({ boxed: () => false, herdr, health, log: () => {}, tickMs: 0 });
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
  const task = (await ask("yano", { op: "create", project, title: "x", team: "dev" })).data;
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

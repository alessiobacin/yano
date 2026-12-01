// L'orchestratore in sandbox: ambiente senza segreti, modelli dal gateway, identità propria nel broker.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-orch-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
const HOME = process.env.YANO_HOME;

const env = await import("../src/env.mjs");
const herdr = await import("../src/herdr.mjs");
const secrets = await import("../src/secrets.mjs");
const vault = await import("../src/vault.mjs");
const gateway = await import("../src/gateway.mjs");
const daemon = await import("../src/daemon.mjs");

const KEY = ["fake", "gateway", "password"].join("-");
const TOKEN = ["fake", "broker", "token"].join("-");

const fakeSandbox = (enforced = true) => ({
  prepare: ({ runtime }) => {
    if (!enforced) throw new Error("sandbox non applicabile: il canary è leggibile");
    return { profile: path.join(runtime, "orchestrator.sb"), enforced: true, report: ["sandbox: chiusa"] };
  },
  wrap: (profile, argv) => ["/usr/bin/sandbox-exec", "-f", profile, ...argv],
});

test("ambiente: l'orchestratore non riceve alcun valore di .env", () => {
  env.set("TOKEN_FINTO", ["valore", "finto"].join("-"));
  try {
    assert.deepEqual(env.envFor("orchestrator"), {}, "un valore di .env è arrivato all'orchestratore");
  } finally {
    env.remove("TOKEN_FINTO");
  }
});

test("cassaforte: password propria dell'orchestratore sul gateway", () => {
  const s = secrets.ensureSecrets([]);
  assert.equal(typeof s.gateway.orchestrator, "string");
  assert.ok(s.gateway.orchestrator.length >= 16);
  assert.equal(fs.statSync(secrets.secretsFile).mode & 0o777, 0o600);
});

test("modelli dell'orchestratore: file generato che punta al gateway, nessun symlink", () => {
  const source = path.join(tmp, "pi-agent");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "models.json"), JSON.stringify({ providers: { llmproxy: { models: [{ id: "grande", contextWindow: 1000000 }] } } }));
  fs.writeFileSync(path.join(source, "auth.json"), "{}");
  const dir = path.join(tmp, "runtime", "agent");
  herdr.prepareAgentDirs({ source, orchestrator: { dir, baseUrl: "http://127.0.0.1:7046/llm", apiKey: KEY } });
  const models = path.join(dir, "models.json");
  assert.equal(fs.lstatSync(models).isSymbolicLink(), false, "models.json non deve essere un symlink");
  const parsed = JSON.parse(fs.readFileSync(models, "utf8"));
  assert.equal(parsed.providers.llmproxy.baseUrl, "http://127.0.0.1:7046/llm");
  assert.equal(parsed.providers.llmproxy.apiKey, KEY);
  assert.equal(parsed.providers.llmproxy.models[0].id, "grande");
  assert.equal(fs.existsSync(path.join(dir, "auth.json")), false, "auth.json non deve essere linkato");
  assert.equal(fs.existsSync(path.join(dir, "settings.json")), true);
  assert.equal(fs.existsSync(path.join(dir, "caveman.json")), true);
});

test("broker: l'orchestratore ha un token proprio su loopback e nessun permesso per default", () => {
  vault.grantOrchestrator(vault.dir, ["x"]);
  const { token } = vault.addOrchestratorToken(vault.dir);
  const e = vault.vaultEnv("orchestrator");
  assert.equal(e.YANO_VAULT_URL, `http://127.0.0.1:${vault.PORT}`);
  assert.equal(e.YANO_VAULT_TOKEN, token);
  assert.equal(vault.orchestratorToken(vault.dir), token);
  const host = vault.addHostToken(vault.dir);
  assert.notEqual(host.token, token);
});

test("gateway: la password dell'orchestratore apre l'inferenza e non la memoria", async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const server = await gateway.startGateway({ port: 0, tokens: () => ({ orchestrator: KEY }), llm: () => ({ base, key: "vera" }), memory: () => ({ base, key: "vera" }) });
  const port = server.address().port;
  try {
    const llm = await fetch(`http://127.0.0.1:${port}/llm/v1/messages`, { method: "POST", headers: { "x-api-key": KEY, "content-type": "application/json" }, body: "{}" });
    assert.equal(llm.status, 200, await llm.clone().text());
    const mem = await fetch(`http://127.0.0.1:${port}/memory/utente/search`, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: "{}" });
    assert.equal(mem.status, 403, "l'orchestratore non deve leggere la memoria");
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test("avvio: prompt, script e profilo vivono nel runtime, non in ~/.yano", () => {
  const runtime = path.join(tmp, "orch-runtime");
  const promptSource = path.join(tmp, "prompt.md");
  fs.writeFileSync(promptSource, "sei l'orchestratore di {{owner}}");
  const plan = daemon.prepareOrchestrator({
    runtime, promptSource, owner: "tizio", model: "llmproxy",
    gatewayUrl: "http://127.0.0.1:7046/llm", gatewayKey: KEY,
    mqttUser: "yano", mqttPassword: "pw-bus",
    vault: { url: "http://127.0.0.1:3200", token: TOKEN },
    sandbox: fakeSandbox(),
  });
  assert.ok(plan.script.startsWith(runtime), "lo script deve stare nel runtime");
  assert.equal(fs.existsSync(path.join(HOME, "run", "orchestrator.md")), false, "prompt rimasto in ~/.yano");
  assert.equal(fs.readFileSync(path.join(runtime, "orchestrator.md"), "utf8"), "sei l'orchestratore di tizio");
  const script = fs.readFileSync(plan.script, "utf8");
  assert.match(script, /sandbox-exec -f /);
  assert.ok(script.indexOf("sandbox-exec") < script.indexOf("pi-bolt"), "sandbox-exec deve precedere pi-bolt");
  assert.ok(!script.includes(KEY), "la chiave del gateway non deve comparire nel comando");
  for (const bad of ["LLMPROXY_API_KEY", "DOCKER_HOST", "SSH_AUTH_SOCK", "HERDR_SOCKET", "DOCKER_CONTEXT"]) assert.doesNotMatch(script, new RegExp(bad));
  assert.match(script, /YANO_VAULT_TOKEN/);
  assert.match(script, /PI_CODING_AGENT_DIR=/);
});

test("avvio senza sandbox: errore esplicito e nessuno script scritto", () => {
  const runtime = path.join(tmp, "orch-bloccato");
  const promptSource = path.join(tmp, "prompt2.md");
  fs.writeFileSync(promptSource, "prompt");
  assert.throws(
    () => daemon.prepareOrchestrator({ runtime, promptSource, model: "llmproxy", gatewayUrl: "http://127.0.0.1:7046/llm", gatewayKey: KEY, sandbox: fakeSandbox(false) }),
    /sandbox/,
  );
  assert.equal(fs.existsSync(path.join(runtime, "orchestrator.sh")), false, "nessuno script deve partire");
});

test("CLI: yano sandbox add/remove e yano sandbox stampa cosa è chiuso", () => {
  const bin = fileURLToPath(new URL("../bin/yano.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: process.env });
  const dir = path.join(tmp, "progetto-negato");
  const add = run("sandbox", "add", dir);
  assert.equal(add.status, 0, add.stderr);
  assert.ok(JSON.parse(fs.readFileSync(path.join(HOME, "sandbox.json"), "utf8")).dirs.includes(dir));
  const show = run("sandbox");
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /percorsi negati/);
  assert.match(show.stdout, /sandbox: (chiusa|NON CHIUSA)/);
  assert.ok(show.stdout.includes(dir), "la cartella aggiunta deve comparire fra i percorsi negati");
  const rm = run("sandbox", "remove", dir);
  assert.equal(rm.status, 0, rm.stderr);
  assert.ok(!JSON.parse(fs.readFileSync(path.join(HOME, "sandbox.json"), "utf8")).dirs.includes(dir));
});

test("daemon: base la home utente e sandbox.json nel profilo dell'orchestratore", () => {
  const extra = path.join(tmp, "riservato-daemon");
  fs.writeFileSync(path.join(HOME, "sandbox.json"), JSON.stringify({ dirs: [extra] }));
  const runtime = path.join(tmp, "orch-sbjson");
  const promptSource = path.join(tmp, "prompt-sbjson.md");
  fs.writeFileSync(promptSource, "p");
  const plan = daemon.prepareOrchestrator({ runtime, promptSource, model: "llmproxy", gatewayUrl: "http://127.0.0.1:7046/llm", gatewayKey: KEY, platform: "linux" });
  const text = fs.readFileSync(plan.profile, "utf8");
  assert.ok(text.includes(JSON.stringify(extra)), "sandbox.json non arriva al daemon");
  assert.ok(text.includes(JSON.stringify(path.join(os.homedir(), ".ssh"))), "base sbagliata: serve la home utente");
  assert.ok(!text.includes(JSON.stringify(path.join(HOME, ".ssh"))), "base sbagliata: YANO_HOME/.ssh");
  assert.match(text, /remote ip "localhost:\*"/);
  // .git/hooks è negato: lo script punta a template di git vuoti, altrimenti `git init` muore
  assert.ok(fs.readFileSync(plan.script, "utf8").includes(`GIT_TEMPLATE_DIR='${path.join(runtime, "git-templates")}'`), "manca GIT_TEMPLATE_DIR nello script");
  assert.equal(fs.readdirSync(path.join(runtime, "git-templates")).length, 0, "template di git non vuoti");
});

test("permessi del runtime dell'orchestratore: dir 0700 e file 0600", () => {
  const source = path.join(tmp, "pi-agent-perm");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "models.json"), JSON.stringify({ providers: { llmproxy: { models: [] } } }));
  const dir = path.join(tmp, "runtime-perm", "agent");
  herdr.prepareAgentDirs({ source, orchestrator: { dir, baseUrl: "http://127.0.0.1:7046/llm", apiKey: KEY } });
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700, "la cartella agent deve essere 0700");
  for (const f of ["models.json", "settings.json", "caveman.json"]) {
    assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, `${f} deve essere 0600`);
  }
});

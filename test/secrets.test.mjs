// Variabili dalla CLI e risposte da Telegram.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-sec-"));
process.env.YANO_HOME = path.join(tmp, "home");
const server = createServer();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;
const env = await import("../src/env.mjs");
const herdr = await import("../src/herdr.mjs");
const { handleUpdate } = await import("../src/telegram.mjs");
const bin = fileURLToPath(new URL("../bin/yano.mjs", import.meta.url));

test("variabili: un file solo, a ogni team le sue, nomi pericolosi rifiutati", () => {
  for (const bad of ["token", "PATH", "YANO_AGENT", "NODE_OPTIONS", "DYLD_X"]) assert.throws(() => env.set(bad, "a"));
  assert.throws(() => env.set("TOKEN_X", "a\nb"), /riga/);
  env.set("TOKEN_X", "uno");
  env.set("ALTRA", " con spazi ");
  env.set("LLMPROXY_API_KEY", "chiave-vera");
  const team = { name: "t", agents: { a: { mcp: { x: { headers: { k: "${TOKEN_X}" } } } } }, mcpAvailable: { y: { needs: ["LLMPROXY_API_KEY"] } } };
  assert.deepEqual(env.envFor("t", team), { TOKEN_X: "uno" });
  // l'orchestratore non riceve valori di .env: le credenziali passano dal broker
  assert.deepEqual(env.envFor("orchestrator"), {});
  env.grant("t", "ALTRA");
  assert.equal(env.envFor("t", team).ALTRA, " con spazi ");
  assert.equal(fs.statSync(env.file).mode & 0o777, 0o600);
  env.writeTemplate([{ name: "futuro", variables: [{ name: "CHIAVE_FUTURA", description: "per dopo" }] }]);
  assert.equal(env.read().TOKEN_X, "uno");
  assert.equal(env.read().ALTRA, " con spazi ");
  assert.match(fs.readFileSync(env.file, "utf8"), /per dopo \[futuro\]\nCHIAVE_FUTURA=\n/);
  for (const k of ["TOKEN_X", "ALTRA", "LLMPROXY_API_KEY"]) env.remove(k);
  assert.deepEqual(env.envFor("orchestrator"), {});
});

test("variabili: il vecchio vault passa nel .env", () => {
  fs.writeFileSync(path.join(process.env.YANO_HOME, "vault.json"), JSON.stringify([{ name: "VECCHIA", value: "v", scope: "dev" }]));
  assert.equal(env.migrateVault(), 1);
  assert.equal(env.envFor("dev").VECCHIA, "v");
  env.remove("VECCHIA");
});

test("MCP senza le variabili richieste restano spenti, negli indirizzi si sostituiscono", () => {
  const mcp = { a: { url: "https://x/${KEY_A}", requires: ["KEY_A"] }, b: { command: "npx", requires: ["MANCA"] } };
  assert.deepEqual(herdr.usableMcp(mcp, { KEY_A: "z" }), { a: { url: "https://x/z" } });
});

test("segreti: arrivano all'agente senza comparire nello script di lancio", () => {
  const value = "v'a l$(echo no)\"x";
  const script = herdr.launchScript({ id: "t1.qa", env: { YANO_AGENT: "t1.qa" }, cwd: tmp, args: [], secrets: { MIO: value } });
  const text = fs.readFileSync(script, "utf8");
  assert.ok(!text.includes("echo no"));
  const file = script.replace(/\.sh$/, ".secrets");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(execFileSync("bash", ["-c", `. "$1"; printf %s "$MIO"`, "_", file], { encoding: "utf8" }), value);
  const boxed = herdr.launchScript({ id: "t1.cto", env: {}, cwd: "/work", args: [], container: "yano-dev", secrets: { MIO: value } });
  assert.match(fs.readFileSync(boxed, "utf8"), /exec docker exec -it --env-file /);
  assert.equal(fs.readFileSync(boxed.replace(/\.sh$/, ".secrets"), "utf8"), `MIO=${value}\n`);
  herdr.launchScript({ id: "t1.qa", env: {}, cwd: tmp, args: [] });
  assert.ok(!fs.existsSync(file), "tolto il segreto, il file sparisce");
});

test("yano env: il valore arriva da stdin, mai come argomento, mai stampato", () => {
  const yano = (args, input = "") => spawnSync(process.execPath, [bin, "env", ...args], { input, encoding: "utf8", env: process.env });
  const ok = yano(["set", "GITHUB_TOKEN", "--team", "dev"], "ghp_segretissimo\n");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(env.envFor("dev").GITHUB_TOKEN, "ghp_segretissimo");
  const listed = yano([]).stdout;
  assert.match(listed, /✓ GITHUB_TOKEN/);
  assert.ok(!(ok.stdout + listed).includes("segretissimo"));
  assert.notEqual(yano(["set", "ALTRO", "valore-in-chiaro"]).status, 0);
  assert.notEqual(yano(["set", "ALTRO", "--team", "inesistente"], "x").status, 0);
  assert.equal(yano(["rm", "GITHUB_TOKEN"]).status, 0);
});

test("chiave llmProxy: salvata solo se funziona, anche per supermemory", async () => {
  const home = path.join(tmp, "user");
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(path.join(home, ".supermemory"));
  const models = path.join(home, ".pi", "agent", "models.json");
  const memory = path.join(home, ".supermemory", "env");
  fs.writeFileSync(models, JSON.stringify({ providers: { llmproxy: { baseUrl: "http://10.0.0.1:7045", apiKey: "vecchia" }, altro: { apiKey: "z" } } }), { mode: 0o600 });
  fs.writeFileSync(memory, "OPENAI_BASE_URL=http://10.0.0.1:7045/v1\nOPENAI_API_KEY=vecchia\nX=1\n", { mode: 0o600 });
  await assert.rejects(env.applyLlmProxy({ key: "sbagliata", home, fetcher: async () => ({ ok: false, status: 401 }) }), /non salvata/);
  assert.match(fs.readFileSync(memory, "utf8"), /OPENAI_API_KEY=vecchia/);
  const changed = await env.applyLlmProxy({ key: "nuova$&", home, fetcher: async () => ({ ok: true }) });
  assert.equal(changed.length, 2);
  const after = JSON.parse(fs.readFileSync(models, "utf8"));
  assert.equal(after.providers.llmproxy.apiKey, "nuova$&");
  assert.equal(after.providers.altro.apiKey, "z");
  assert.equal(fs.readFileSync(memory, "utf8"), "OPENAI_BASE_URL=http://10.0.0.1:7045/v1\nOPENAI_API_KEY=nuova$&\nX=1\n");
  assert.equal(fs.statSync(models).mode & 0o777, 0o600);
  // Macchina nuova: il provider si crea da zero.
  const fresh = path.join(tmp, "nuovo");
  await env.applyLlmProxy({ url: "http://10.0.0.2:7045/v1/", key: "k", home: fresh, fetcher: async () => ({ ok: true }) });
  const made = JSON.parse(fs.readFileSync(path.join(fresh, ".pi", "agent", "models.json"), "utf8")).providers.llmproxy;
  assert.equal(made.baseUrl, "http://10.0.0.2:7045");
  assert.equal(made.models[0].id, "llmproxy");
});

test("Telegram: solo la tua chat, niente messaggi vecchi", async () => {
  const got = [];
  const replies = [];
  const now = () => 1_000_000_000;
  const ctx = { chatId: 7, api: { telegram: async (t) => got.push(t) }, reply: async (t) => replies.push(t), now, log: () => {} };
  const message = (over = {}) => ({ message: { chat: { type: "private", id: 7 }, from: { id: 7 }, date: 1_000_000, text: "sì procedi", ...over } });
  await handleUpdate(message({ chat: { type: "private", id: 9 }, from: { id: 9 } }), ctx);
  await handleUpdate(message({ chat: { type: "group", id: 7 } }), ctx);
  await handleUpdate(message({ from: { id: 9 } }), ctx);
  assert.deepEqual([got, replies], [[], []]);
  await handleUpdate(message({ date: 1_000_000 - 3600 }), ctx);
  await handleUpdate(message({ text: undefined, photo: [] }), ctx);
  assert.equal(got.length, 0);
  assert.equal(replies.length, 2);
  await handleUpdate(message(), ctx);
  assert.deepEqual(got, ["sì procedi"]);
});

test("motore: dopo un messaggio da Telegram le risposte tornano lì finché scrivi al Mac", { timeout: 30_000 }, async () => {
  const { Aedes } = await import("aedes");
  const aedes = await Aedes.createBroker();
  server.on("connection", aedes.handle);
  const { startDaemon } = await import("../src/daemon.mjs");
  const { connect, request, T } = await import("../src/bus.mjs");
  const raised = [];
  const sent = [];
  const got = [];
  const notifier = { raise: (k) => raised.push(k), clear: () => {}, keepOnly: () => {}, flush: async () => {} };
  const daemon = startDaemon({ tests: { sandbox: false }, herdr: {}, health: { startBroker: async () => {} }, log: () => {}, tickMs: 0, notifier, deliver: async (t) => sent.push(t) });
  const orch = connect();
  const wait = () => new Promise((r) => setTimeout(r, 200));
  await new Promise((r) => orch.once("connect", r));
  orch.on("message", (t, p) => t === T.inbox("orchestrator") && got.push(JSON.parse(p)));
  await orch.subscribeAsync(T.inbox("orchestrator"), { qos: 1 });
  await assert.rejects(daemon.external.telegram("ciao"), /non è collegato/);
  await orch.send(T.presence("orchestrator"), { online: true });
  await wait();
  const say = (text) => request(orch, { op: "said", text }, 5000);
  await daemon.external.telegram("come va?");
  await say("Tutto bene.");
  await say("Procedo?");
  await request(orch, { op: "answered" }, 5000);
  await say("Altra domanda?");
  assert.deepEqual(sent, ["Tutto bene.", "Procedo?"]);
  assert.deepEqual(raised, ["question"]);
  assert.deepEqual(got.map((m) => m.type), ["telegram"]);
  await daemon.stop();
  await orch.endAsync();
  aedes.close();
  server.close();
});

test("MCP con la variabile in cassaforte: instradato al broker; generic senza uso resta spento", () => {
  const vault = {
    url: "http://host.docker.internal:3200",
    token: "tok-team-finto",
    secrets: [
      { name: "FAKE_TOKEN", use: { mode: "mcp", env: "FAKE_TOKEN" } },
      { name: "CUSTODITO", use: null },
    ],
  };
  const mcp = { gh: { command: "fake-mcp", args: [], requires: ["FAKE_TOKEN"] }, cust: { command: "x", requires: ["CUSTODITO"] } };
  assert.deepEqual(herdr.usableMcp(mcp, {}, { vault }), {
    gh: {
      url: "http://host.docker.internal:3200/v1/mcp/FAKE_TOKEN",
      headers: { authorization: "Bearer tok-team-finto" },
      exposure: "deferred",
    },
  });
  // la variabile è ancora in .env: resta come oggi
  assert.deepEqual(herdr.usableMcp({ a: { url: "https://x/${FAKE_TOKEN}", requires: ["FAKE_TOKEN"] } }, { FAKE_TOKEN: "v" }, { vault }), { a: { url: "https://x/v" } });
  // un generic senza modo d'uso non ha un MCP: resta spento
  assert.deepEqual(herdr.usableMcp({ cust: { command: "x", requires: ["CUSTODITO"] } }, {}, { vault }), {});
  // senza cassaforte, comportamento invariato
  assert.deepEqual(herdr.usableMcp(mcp, {}), {});
});

test("MCP con requires misto (una variabile in .env, una in cassaforte) resta spento", () => {
  const vault = {
    url: "http://host.docker.internal:3200",
    token: "tok",
    secrets: [
      { name: "FAKE_TOKEN", use: { mode: "mcp", env: "FAKE_TOKEN" } },
      { name: "ALTRO", use: { mode: "mcp", env: "ALTRO" } },
    ],
  };
  // metà da .env, metà dalla cassaforte: né l'agente né il broker può darle tutte
  assert.deepEqual(herdr.usableMcp({ misto: { command: "x", requires: ["ALTRA", "FAKE_TOKEN"] } }, { ALTRA: "v" }, { vault }), {});
  // due segreti diversi: un solo programma broker non li riceve entrambi
  assert.deepEqual(herdr.usableMcp({ due: { command: "x", requires: ["FAKE_TOKEN", "ALTRO"] } }, {}, { vault }), {});
});

test("Celeris: la chiave sta nel catalogo come segreto e non arriva a nessun agente", () => {
  // Valore finto costruito a pezzi: nel sorgente non resta una stringa che somigli a una chiave.
  env.set("CELERIS_API_KEY", ["celeris", "finta", "segreto"].join("-"));
  try {
    const entry = env.catalog().find((v) => v.name === "CELERIS_API_KEY");
    assert.ok(entry, "voce nel catalogo yano env");
    assert.equal(entry.secret, true);
    assert.match(entry.description, /solo motore/i);
    // ENGINE_ONLY: né all'orchestratore né a un team che la dichiara.
    assert.equal(env.envFor("orchestrator").CELERIS_API_KEY, undefined);
    const team = { name: "t", agents: {}, variables: [{ name: "CELERIS_API_KEY", description: "x" }] };
    assert.equal(env.envFor("t", team).CELERIS_API_KEY, undefined);
  } finally {
    env.remove("CELERIS_API_KEY");
  }
});

test("om code: la chiave di scrittura resta al motore, mai a un team o all'orchestratore", () => {
  // Valori finti a pezzi: mai una chiave intera nel sorgente.
  const key = ["om", "finta", "scrittura"].join("-");
  env.set("OMNI_CODE_KEY", key);
  env.set("OMNI_CODE_URL", "http://om.finto:8080");
  try {
    const team = { name: "dev", agents: {}, variables: [{ name: "OMNI_CODE_KEY", description: "x" }, { name: "OMNI_CODE_URL", description: "x" }] };
    assert.equal(env.envFor("dev", team).OMNI_CODE_KEY, undefined);
    assert.equal(env.envFor("dev", team).OMNI_CODE_URL, undefined);
    assert.equal(env.envFor("orchestrator").OMNI_CODE_KEY, undefined);
  } finally {
    env.remove("OMNI_CODE_KEY");
    env.remove("OMNI_CODE_URL");
  }
});

test("telefono Android: il server MCP c'è solo per il ruolo che ha il grant", () => {
  const spec = { 'android-phone': { url: 'http://100.64.0.7:8080/mcp', requires: ['ANDROID_PHONE'] } };
  // ruolo senza grant: il segreto non è nel suo perimetro, quindi nessun server
  assert.deepEqual(herdr.usableMcp(spec, {}, { vault: { url: 'http://broker', token: 'tok-finto', secrets: [] } }), {});
  // ruolo autorizzato: il server passa dal broker, senza indirizzo né token diretti
  assert.deepEqual(herdr.usableMcp(spec, {}, { vault: { url: 'http://broker', token: 'tok-finto', secrets: [{ name: 'ANDROID_PHONE', kind: 'api' }] } }), {
    'android-phone': { url: 'http://broker/v1/mcp-http/ANDROID_PHONE', headers: { authorization: 'Bearer tok-finto' }, exposure: 'deferred' },
  });
});

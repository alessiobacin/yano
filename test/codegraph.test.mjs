import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { codeOverview, codeFind, codeCallers, codeImpact, codeIndex, reindexCode } from "../src/omcode.mjs";
import { usableMcp } from "../src/herdr.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-codegraph-"));
const FAKE_KEY = ["sk", "finta", "codegraph"].join("-");
const ENV_KEYS = ["OMNI_CODE_URL", "OMNI_CODE_KEY", "OMNI_YANO_SCOPE"];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const setEnv = (v) => { for (const k of ENV_KEYS) { if (v[k] === undefined) delete process.env[k]; else process.env[k] = v[k]; } };
const restore = () => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };

const gitCmd = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const repo = path.join(tmp, "repo");
fs.mkdirSync(repo, { recursive: true });
gitCmd(repo, "init", "-q");
gitCmd(repo, "config", "user.email", "test@example.invalid");
gitCmd(repo, "config", "user.name", "test");
fs.writeFileSync(path.join(repo, "a.txt"), "uno\n");
gitCmd(repo, "add", "a.txt");
gitCmd(repo, "commit", "-qm", "primo");
const firstSha = gitCmd(repo, "rev-parse", "HEAD");

test("omcode: le quattro letture chiamano /v1/code_* con scopeId, chiave e parametri", async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ result: { ok: true } }) };
  };
  setEnv({ OMNI_CODE_URL: "http://om.test/", OMNI_CODE_KEY: FAKE_KEY, OMNI_YANO_SCOPE: "scope-prova" });
  const oldFetch = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    assert.deepEqual(await codeOverview({ query: "q" }), { ok: true });
    assert.deepEqual(await codeFind({ name: "fn" }), { ok: true });
    assert.deepEqual(await codeCallers({ symbol: "fn" }), { ok: true });
    assert.deepEqual(await codeImpact({ symbol: "fn" }), { ok: true });
    assert.deepEqual(await codeIndex({ commit: "abc" }), { ok: true });
  } finally { globalThis.fetch = oldFetch; restore(); }
  assert.deepEqual(calls.map((c) => c.url), [
    "http://om.test/v1/code_overview", "http://om.test/v1/code_find", "http://om.test/v1/code_callers", "http://om.test/v1/code_impact", "http://om.test/v1/code_index",
  ]);
  for (const c of calls) {
    assert.equal(c.auth, `Bearer ${FAKE_KEY}`);
    assert.equal(c.body.scopeId, "scope-prova");
  }
  assert.equal(calls[0].body.query, "q");
  assert.equal(calls[1].body.name, "fn");
  assert.equal(calls[2].body.symbol, "fn");
  assert.equal(calls[3].body.symbol, "fn");
  assert.equal(calls[4].body.commit, "abc");
});

test("omcode: senza configurazione o con errore HTTP, errore leggibile col nome dello strumento", async () => {
  setEnv({ OMNI_CODE_URL: undefined, OMNI_CODE_KEY: undefined, OMNI_YANO_SCOPE: undefined });
  const oldDir = process.env.OMNI_CONFIG_DIR;
  process.env.OMNI_CONFIG_DIR = path.join(tmp, "nessuna-config");
  try { await assert.rejects(() => codeOverview(), /omni-memory non configurato/); } finally {
    if (oldDir === undefined) delete process.env.OMNI_CONFIG_DIR; else process.env.OMNI_CONFIG_DIR = oldDir;
  }
  // Senza OMNI_YANO_SCOPE lo scope si legge da .om/config.json della radice: una radice vuota non ne ha.
  const oldRoot = process.env.YANO_ROOT;
  process.env.YANO_ROOT = path.join(tmp, "radice-senza-om");
  setEnv({ OMNI_CODE_URL: "http://om.test", OMNI_CODE_KEY: FAKE_KEY, OMNI_YANO_SCOPE: undefined });
  try {
    await assert.rejects(() => codeOverview(), /scope del progetto mancante/);
    setEnv({ OMNI_CODE_URL: "http://om.test", OMNI_CODE_KEY: FAKE_KEY, OMNI_YANO_SCOPE: "${OMNI_YANO_SCOPE}" });
    await assert.rejects(() => codeOverview(), /scope del progetto mancante/);
  } finally { if (oldRoot === undefined) delete process.env.YANO_ROOT; else process.env.YANO_ROOT = oldRoot; }
  setEnv({ OMNI_CODE_URL: "http://om.test", OMNI_CODE_KEY: FAKE_KEY, OMNI_YANO_SCOPE: "scope-prova" });
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => "{}" });
  try { await assert.rejects(() => codeFind({ name: "x" }), /code_find: HTTP 503/); } finally { globalThis.fetch = oldFetch; restore(); }
});

test("reindexCode: indicizza il commit corrente una volta, salta se già fatto, rifà dopo un nuovo commit o un merge", async () => {
  const stateFile = path.join(tmp, "state", "indexed.json");
  const done = [];
  let fail = null;
  const call = async (op, params) => { if (fail) throw fail; assert.equal(op, "code_index"); done.push(params); return { ok: true }; };
  setEnv({ OMNI_CODE_URL: "http://om.test", OMNI_CODE_KEY: FAKE_KEY, OMNI_YANO_SCOPE: "github.com/alessiobacin/yano" });
  try {
    const r1 = await reindexCode(repo, { stateFile, call });
    assert.equal(r1.indexed, true);
    assert.equal(r1.commit, firstSha);
    assert.equal(done.at(-1).root, repo);
    assert.equal(done.at(-1).commit, firstSha);
    const r2 = await reindexCode(repo, { stateFile, call });
    assert.equal(r2.indexed, false);
    assert.equal(done.length, 1, "stesso commit: nessuna seconda chiamata");
    setEnv({ OMNI_CODE_URL: "http://om.test", OMNI_CODE_KEY: FAKE_KEY, OMNI_YANO_SCOPE: "altro-scope" });
    const r2b = await reindexCode(repo, { stateFile, call });
    assert.equal(r2b.indexed, true, "stesso commit ma scope diverso: reindicizza per il nuovo scope");
    assert.equal(done.length, 2);
    setEnv({ OMNI_CODE_URL: "http://om.test", OMNI_CODE_KEY: FAKE_KEY, OMNI_YANO_SCOPE: "github.com/alessiobacin/yano" });

    // nuovo commit
    fs.writeFileSync(path.join(repo, "b.txt"), "due\n");
    gitCmd(repo, "add", "b.txt");
    gitCmd(repo, "commit", "-qm", "secondo");
    const secondSha = gitCmd(repo, "rev-parse", "HEAD");
    const r3 = await reindexCode(repo, { stateFile, call });
    assert.equal(r3.indexed, true);
    assert.equal(r3.commit, secondSha);
    assert.equal(done.length, 3);

    // merge di un ramo: nuovo commit di merge
    gitCmd(repo, "checkout", "-qb", "ramo");
    fs.writeFileSync(path.join(repo, "c.txt"), "tre\n");
    gitCmd(repo, "add", "c.txt");
    gitCmd(repo, "commit", "-qm", "ramo");
    gitCmd(repo, "checkout", "-q", "-");
    gitCmd(repo, "merge", "--no-ff", "-m", "merge", "ramo");
    const mergeSha = gitCmd(repo, "rev-parse", "HEAD");
    const r4 = await reindexCode(repo, { stateFile, call });
    assert.equal(r4.indexed, true);
    assert.equal(r4.commit, mergeSha);
    assert.equal(done.length, 4);

    // om giù: non lancia, non segna il commit come fatto
    fs.writeFileSync(path.join(repo, "d.txt"), "quattro\n");
    gitCmd(repo, "add", "d.txt");
    gitCmd(repo, "commit", "-qm", "quarto");
    const fourthSha = gitCmd(repo, "rev-parse", "HEAD");
    fail = new Error("code_index: HTTP 502");
    const r5 = await reindexCode(repo, { stateFile, call, log: () => {} });
    assert.equal(r5.indexed, false);
    assert.equal(r5.commit, fourthSha);
    assert.match(r5.error, /HTTP 502/);
    fail = null;
    const r6 = await reindexCode(repo, { stateFile, call });
    assert.equal(r6.indexed, true);
    assert.equal(r6.commit, fourthSha);
    assert.equal(done.length, 5, "dopo un errore riprova lo stesso commit");
  } finally { restore(); }
});

test("team dev e team builder: strumenti code_* in sola lettura a tutti i ruoli e regola nel prompt", () => {
  for (const team of ["dev", "team-and-agent-builder"]) {
    const t = JSON.parse(fs.readFileSync(path.join(process.cwd(), "teams", team, "team.json"), "utf8"));
    for (const [n, agent] of Object.entries(t.agents)) {
      const cfg = agent.mcp?.code;
      assert.ok(cfg, `${team}/${n}: manca mcp code`);
      assert.equal(cfg.command, "yano");
      assert.deepEqual(cfg.args, ["code-mcp"]);
      assert.equal(cfg.exposure, "deferred");
      assert.ok(cfg.requires.includes("OMNI_CODE_URL") && cfg.requires.includes("OMNI_CODE_KEY"));
      assert.equal(cfg.env.OMNI_CODE_URL, "${OMNI_CODE_URL}");
      assert.equal(cfg.env.OMNI_CODE_KEY, "${OMNI_CODE_KEY}");
      assert.equal(cfg.env.OMNI_YANO_SCOPE, "${OMNI_YANO_SCOPE}");
      const prompt = fs.readFileSync(path.join(process.cwd(), "teams", team, "prompts", agent.prompt), "utf8");
      for (const tool of ["code_overview", "code_find", "code_callers", "code_impact"]) assert.match(prompt, new RegExp(tool));
      assert.match(prompt, /grep/i);
      assert.match(prompt, /\brg\b/i);
      assert.match(prompt, /grafo/i);
    }
    for (const v of ["OMNI_CODE_URL", "OMNI_CODE_KEY", "OMNI_YANO_SCOPE"]) assert.ok(t.variables?.some((x) => x.name === v), `${team}: manca variabile ${v}`);
  }
});

test("usableMcp: code resta acceso con URL e chiave, spento senza", () => {
  const mcp = { code: { command: "yano", args: ["code-mcp"], exposure: "deferred", requires: ["OMNI_CODE_URL", "OMNI_CODE_KEY"], env: { OMNI_CODE_URL: "${OMNI_CODE_URL}", OMNI_CODE_KEY: "${OMNI_CODE_KEY}" } } };
  assert.deepEqual(Object.keys(usableMcp(mcp, { OMNI_CODE_URL: "http://om.local", OMNI_CODE_KEY: FAKE_KEY })), ["code"]);
  assert.deepEqual(usableMcp(mcp, {}), {});
  assert.deepEqual(usableMcp(mcp, { OMNI_CODE_URL: "http://om.local" }), {});
});

test("codemcp: il server MCP stdio elenca solo i quattro strumenti di lettura e non muore sugli errori", async () => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* scarta */ }
    requests.push(req.url);
    if (req.url === "/v1/code_find") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: { matches: [{ file: "src/a.mjs", line: 3 }] } }));
      return;
    }
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "boom" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const child = spawn(process.execPath, ["bin/yano.mjs", "code-mcp"], {
    cwd: process.cwd(),
    env: { ...process.env, OMNI_CODE_URL: `http://127.0.0.1:${port}`, OMNI_CODE_KEY: FAKE_KEY, OMNI_YANO_SCOPE: "scope-prova" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiters = [];
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.findIndex((x) => x.id === msg.id);
      if (w >= 0) waiters.splice(w, 1)[0].resolve(msg);
    }
  });
  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout ${method}`)), 10000);
    waiters.push({ id, resolve: (m) => { clearTimeout(t); resolve(m); } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    const init = await rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.ok(init.result.capabilities.tools);
    const list = await rpc(2, "tools/list", {});
    const tools = list.result.tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["code_callers", "code_find", "code_impact", "code_overview"]);
    for (const t of list.result.tools) {
      assert.equal(t.inputSchema.type, "object");
      assert.doesNotMatch(t.name, /write|remember|index|delete/i);
    }
    const found = await rpc(3, "tools/call", { name: "code_find", arguments: { name: "a" } });
    assert.equal(found.result.isError, undefined);
    assert.match(found.result.content[0].text, /src\/a\.mjs/);
    const bad = await rpc(4, "tools/call", { name: "code_overview", arguments: {} });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /code_overview/);
    const bogus = await rpc(5, "tools/call", { name: "code_write", arguments: {} });
    assert.equal(bogus.result.isError, true);
    const pong = await rpc(6, "ping", {});
    assert.deepEqual(pong.result ?? {}, {});
    assert.ok(requests.includes("/v1/code_find"));
  } finally {
    child.kill();
    server.close();
  }
});

test("misura: yano usage --days N --json espone avgReadPerInference per backend, cto, reviewer", () => {
  const home = path.join(tmp, "home-usage");
  fs.mkdirSync(path.join(home, "tasks"), { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(home, "tasks", "t1.json"), JSON.stringify({
    id: "t1", status: "running", createdAt: at, history: [
      { role: "backend", since: at, usage: { inferences: 4, input: 100, output: 50, cacheRead: 300, cacheWrite: 0 } },
      { role: "cto", since: at, usage: { inferences: 2, input: 150, output: 10, cacheRead: 50, cacheWrite: 0 } },
      { role: "reviewer", since: at, usage: { inferences: 5, input: 500, output: 0, cacheRead: 500, cacheWrite: 0 } },
    ],
  }));
  const r = spawnSync(process.execPath, ["bin/yano.mjs", "usage", "--days", "7", "--json"], { cwd: process.cwd(), env: { ...process.env, YANO_HOME: home }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const roles = JSON.parse(r.stdout).roles;
  const avg = (role) => roles.find((x) => x.role === role)?.avgReadPerInference;
  assert.equal(avg("backend"), 100);
  assert.equal(avg("cto"), 100);
  assert.equal(avg("reviewer"), 200);
});

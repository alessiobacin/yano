import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { codeOverview, codeFind, codeCallers, codeImpact, codeIndex, reindexCode } from "../src/omcode.mjs";
import { usableMcp, launchScript } from "../src/herdr.mjs";
import { commitStep } from "../src/daemon.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-codegraph-"));
const FAKE_KEY = ["sk", "finta", "codegraph"].join("-");
// L'ambiente del box espone il gateway vero: i test usano solo i finti om qui sotto.
delete process.env.YANO_CODE_URL;
delete process.env.YANO_TEAM_TOKEN;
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

// omCall usa node:http, non fetch: qui risponde un server vero su una porta locale.
const fakeOm = async (reply) => {
  const srv = http.createServer((req, res) => {
    let raw = ""; req.on("data", (d) => { raw += d; });
    req.on("end", () => { const [status, body] = reply(req, JSON.parse(raw)); res.statusCode = status; res.end(JSON.stringify(body)); });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${srv.address().port}`, close: () => { srv.closeAllConnections(); srv.close(); } };
};

test("omcode: le quattro letture chiamano /v1/code_* con scopeId, chiave e parametri", async () => {
  const calls = [];
  const om = await fakeOm((req, body) => { calls.push({ url: req.url, auth: req.headers.authorization, body }); return [200, { result: { ok: true } }]; });
  setEnv({ OMNI_CODE_URL: `${om.url}/`, OMNI_CODE_KEY: FAKE_KEY, OMNI_YANO_SCOPE: "scope-prova" });
  try {
    assert.deepEqual(await codeOverview({ query: "q" }), { ok: true });
    assert.deepEqual(await codeFind({ name: "fn" }), { ok: true });
    assert.deepEqual(await codeCallers({ symbol: "fn" }), { ok: true });
    assert.deepEqual(await codeImpact({ symbol: "fn" }), { ok: true });
    assert.deepEqual(await codeIndex({ commit: "abc" }), { ok: true });
  } finally { om.close(); restore(); }
  assert.deepEqual(calls.map((c) => c.url), [
    "/v1/code_overview", "/v1/code_find", "/v1/code_callers", "/v1/code_impact", "/v1/code_index",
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
  const om = await fakeOm(() => [503, {}]);
  setEnv({ OMNI_CODE_URL: om.url, OMNI_CODE_KEY: FAKE_KEY, OMNI_YANO_SCOPE: "scope-prova" });
  try { await assert.rejects(() => codeFind({ name: "x" }), /code_find: HTTP 503/); } finally { om.close(); restore(); }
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

test("reindexCode: chiamate concorrenti serializzate, una sola code_index, stato all'ultimo commit", async () => {
  const stateFile = path.join(tmp, "state", "concurrent.json");
  const sha = gitCmd(repo, "rev-parse", "HEAD");
  setEnv({ OMNI_CODE_URL: "http://om.test", OMNI_CODE_KEY: FAKE_KEY, OMNI_YANO_SCOPE: "scope-concorrente" });
  let active = 0, maxActive = 0;
  const calls = [];
  const call = async (op, params) => {
    assert.equal(op, "code_index");
    active += 1; maxActive = Math.max(maxActive, active);
    calls.push(params);
    await new Promise((r) => setTimeout(r, 50));
    active -= 1;
    return { ok: true };
  };
  try {
    const [a, b] = await Promise.all([
      reindexCode(repo, { stateFile, call }),
      reindexCode(repo, { stateFile, call }),
    ]);
    assert.equal(maxActive, 1, "nessuna chiamata in parallelo");
    assert.equal(calls.length, 1, "una sola code_index per lo stesso commit");
    assert.deepEqual([a.indexed, b.indexed].sort(), [false, true]);
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(state.scopes["scope-concorrente"], sha);
  } finally { restore(); }
});

test("reindexCode: root non git risponde indexed falso e logga il motivo", async () => {
  const nonGit = fs.mkdtempSync(path.join(tmp, "non-git-"));
  const stateFile = path.join(tmp, "state", "non-git.json");
  const logs = [];
  let called = false;
  const call = async () => { called = true; return { ok: true }; };
  const r = await reindexCode(nonGit, { stateFile, call, log: (m) => logs.push(m) });
  assert.equal(r.indexed, false);
  assert.match(r.error, /commit corrente non leggibile/);
  assert.equal(called, false);
  assert.match(logs.join("\n"), /\[code-index\] .*commit corrente non leggibile/);
});

test("commit del passo: committed è solo l'esito di commitFiles, reindex solo se committa davvero", async () => {
  const work = path.join(tmp, "commit-step");
  fs.mkdirSync(work, { recursive: true });
  gitCmd(work, "init", "-q");
  gitCmd(work, "config", "user.email", "test@example.invalid");
  gitCmd(work, "config", "user.name", "test");
  fs.writeFileSync(path.join(work, "a.txt"), "uno\n");
  gitCmd(work, "add", "a.txt");
  gitCmd(work, "commit", "-qm", "primo");
  const before = gitCmd(work, "rev-parse", "HEAD");
  const indexed = [];
  const index = async (root) => { indexed.push(root); return { indexed: true }; };
  const task = { title: "prova", root: work, worktree: work };

  // Albero pulito: commitFiles ritorna false, nessun commit nuovo e nessuna reindicizzazione.
  const clean = await commitStep(task, "backend", ["a.txt"], { reindex: index, log: () => {} });
  assert.equal(clean, false);
  assert.equal(gitCmd(work, "rev-parse", "HEAD"), before);
  assert.equal(indexed.length, 0, "nessun code_index con working tree pulito");

  // Modifica presente: il commit c'è e parte la reindicizzazione.
  fs.writeFileSync(path.join(work, "a.txt"), "due\n");
  const dirty = await commitStep(task, "backend", ["a.txt"], { reindex: index, log: () => {} });
  assert.equal(dirty, true);
  assert.notEqual(gitCmd(work, "rev-parse", "HEAD"), before);
  assert.deepEqual(indexed, [work]);

  // In container il commit resta nel container: nessun indice finché non c'è il merge.
  const boxIndexed = [];
  fs.writeFileSync(path.join(work, "a.txt"), "tre\n");
  const boxTask = { ...task, box: true };
  const boxed = await commitStep(boxTask, "backend", ["a.txt"], { boxes: { worktreeGit: () => undefined }, reindex: async (root) => { boxIndexed.push(root); }, log: () => {} });
  assert.equal(boxed, true);
  assert.equal(boxIndexed.length, 0, "task in container: niente indice del worktree interno");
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
      assert.ok(cfg.requires.includes("YANO_CODE_URL") && cfg.requires.includes("YANO_TEAM_TOKEN"));
      assert.ok(!cfg.requires.includes("OMNI_CODE_KEY"));
      assert.equal(cfg.env.OMNI_CODE_URL, "${YANO_CODE_URL}");
      assert.equal(cfg.env.OMNI_CODE_KEY, "${YANO_TEAM_TOKEN}");
      assert.equal(cfg.env.OMNI_YANO_SCOPE, "${OMNI_YANO_SCOPE}");
      const prompt = fs.readFileSync(path.join(process.cwd(), "teams", team, "prompts", agent.prompt), "utf8");
      for (const tool of ["code_overview", "code_find", "code_callers", "code_impact"]) assert.match(prompt, new RegExp(tool));
      assert.match(prompt, /grep/i);
      assert.match(prompt, /\brg\b/i);
      assert.match(prompt, /grafo/i);
    }
    assert.ok(t.variables?.some((x) => x.name === "OMNI_YANO_SCOPE"), `${team}: manca OMNI_YANO_SCOPE`);
    for (const v of ["OMNI_CODE_URL", "OMNI_CODE_KEY"]) assert.ok(!t.variables?.some((x) => x.name === v), `${team}: chiave di scrittura esposta`);
  }
});

test("herdr: sul Mac il lancio dell'agente non eredita OMNI_CODE_KEY e OMNI_CODE_URL", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "host-env-"));
  const bin = path.join(dir, "bin");
  const runDir = path.join(dir, "run");
  fs.mkdirSync(bin, { recursive: true });
  const fake = path.join(bin, "pi-bolt");
  fs.writeFileSync(fake, '#!/bin/bash\nprintf "%s|%s|%s|%s\\n" "${OMNI_CODE_URL-}" "${OMNI_CODE_KEY-}" "${YANO_CODE_URL-}" "${YANO_TEAM_TOKEN-}"\n', { mode: 0o755 });
  const script = launchScript({ id: "t1.qa", env: { YANO_CODE_URL: "http://gw.local/code", YANO_TEAM_TOKEN: "tok-team" }, cwd: dir, args: [], runDir });
  const r = spawnSync("bash", [script], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, OMNI_CODE_URL: "http://om.test", OMNI_CODE_KEY: FAKE_KEY },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "||http://gw.local/code|tok-team");
});

test("usableMcp: code resta acceso con URL e chiave, spento senza", () => {
  const mcp = { code: { command: "yano", args: ["code-mcp"], exposure: "deferred", requires: ["YANO_CODE_URL", "YANO_TEAM_TOKEN"], env: { OMNI_CODE_URL: "${YANO_CODE_URL}", OMNI_CODE_KEY: "${YANO_TEAM_TOKEN}" } } };
  assert.deepEqual(Object.keys(usableMcp(mcp, { YANO_CODE_URL: "http://gw.local/code", YANO_TEAM_TOKEN: "tok" })), ["code"]);
  assert.deepEqual(usableMcp(mcp, {}), {});
  assert.deepEqual(usableMcp(mcp, { YANO_CODE_URL: "http://gw.local/code" }), {});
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

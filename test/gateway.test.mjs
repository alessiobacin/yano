import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startGateway, memoryAccess } from "../src/gateway.mjs";

test("gateway code: il token del team legge il grafo ma non può scrivere o reindicizzare", { timeout: 10_000 }, async (t) => {
  const seen = [];
  const up = http.createServer(async (req, res) => {
    for await (const _ of req) { /* scarta */ }
    seen.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: { ok: true } }));
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${up.address().port}`;
  let called = 0;
  const gw = await startGateway({ port: 0, code: () => { called++; return { base, key: "CHIAVE-MAC" }; }, tokens: () => ({ dev: "pw-dev" }) });
  t.after(() => { gw.closeAllConnections(); gw.close(); up.closeAllConnections(); up.close(); });
  const post = (p, body = "{}") => fetch(`http://127.0.0.1:${gw.address().port}${p}`, { method: "POST", headers: { "x-api-key": "pw-dev", "content-type": "application/json" }, body });
  for (const op of ["code_overview", "code_find", "code_callers", "code_impact"]) {
    const r = await post(`/code/v1/${op}`);
    assert.equal(r.status, 200, op);
  }
  assert.equal(seen.length, 4);
  assert.ok(seen.every((x) => x.auth === "Bearer CHIAVE-MAC" && x.url.startsWith("/v1/code_")));
  const write = await post("/code/v1/code_index");
  assert.equal(write.status, 403);
  assert.equal((await post("/v1/code_index")).status, 404);
  assert.equal(called >= 4, true);
  assert.equal(seen.some((x) => x.url === "/v1/code_index"), false);
});

test("namespace: i propri in scrittura, quelli comuni in lettura, gli altri no", () => {
  assert.equal(memoryAccess("dev", "ruolo_dev_qa"), "rw");
  assert.equal(memoryAccess("dev", "team_dev"), null, "team_* non lo usa nessuno: permesso morto, via");
  assert.equal(memoryAccess("dev", "progetto_app-1"), "r");
  assert.equal(memoryAccess("dev", "utente"), "r");
  assert.equal(memoryAccess("dev", "ruolo_marketing_seo"), null);
  assert.equal(memoryAccess("dev", "team_devops"), null);
});

test("il gateway controlla la password, aggiunge la chiave, limita le rotte e passa in streaming", { timeout: 10_000 }, async () => {
  const seen = [];
  let finish;
  const up = http.createServer((req, res) => {
    seen.push([req.url, req.headers["x-api-key"] ?? req.headers.authorization, req.headers["x-project-path"]]);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("primo");
    if (req.url !== "/v1/messages") return res.end();
    finish = () => res.end("secondo");
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${up.address().port}`;
  const gw = await startGateway({ port: 0, llm: () => ({ base, key: "VERA" }), memory: () => ({ base, key: "MEM" }), tokens: () => ({ dev: "pw-dev" }) });
  const call = (path, key = "pw-dev", method = "POST") => fetch(`http://127.0.0.1:${gw.address().port}${path}`, { method, headers: { "x-api-key": key, "x-project-path": "/etc", "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });

  assert.equal((await call("/llm/v1/messages", "sbagliata")).status, 401);
  assert.equal((await call("/llm/api/config")).status, 403);
  assert.equal((await call("/memory/ruolo_marketing_seo/search")).status, 403);
  assert.equal((await call("/memory/utente/document")).status, 403);
  assert.equal(seen.length, 0);

  const r = await call("/llm/v1/messages");
  const reader = r.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "primo"); // arriva prima della fine
  finish();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "secondo");
  assert.deepEqual(seen.at(-1), ["/v1/messages", "VERA", undefined]);

  await (await call("/memory/ruolo_dev_qa/document")).text();
  assert.deepEqual(seen.at(-1).slice(0, 2), ["/ns/ruolo_dev_qa/document", "Bearer MEM"]);
  gw.closeAllConnections();
  gw.close();
  up.closeAllConnections();
  up.close();
});

test("il gateway inoltra solo un x-opencode-session valido, e nessun altro header del client", { timeout: 10_000 }, async (t) => {
  const seen = [];
  const up = http.createServer((req, res) => {
    seen.push({ ...req.headers });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${up.address().port}`;
  const gw = await startGateway({ port: 0, llm: () => ({ base, key: "VERA" }), tokens: () => ({ dev: "pw-dev" }) });
  t.after(() => { gw.closeAllConnections(); gw.close(); up.closeAllConnections(); up.close(); });
  const call = (session) =>
    fetch(`http://127.0.0.1:${gw.address().port}/llm/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "pw-dev", "content-type": "application/json", "x-project-path": "/etc", ...(session === undefined ? {} : { "x-opencode-session": session }) },
      body: "{}",
    });

  assert.equal((await call("yano-t15-backend-work")).status, 200);
  assert.equal(seen.at(-1)["x-opencode-session"], "yano-t15-backend-work");
  assert.equal(seen.at(-1)["x-project-path"], undefined);
  assert.equal(seen.at(-1)["x-api-key"], "VERA");

  // Valore non conforme: header omesso, richiesta comunque servita.
  assert.equal((await call("../../../etc/passwd")).status, 200);
  assert.equal(seen.at(-1)["x-opencode-session"], undefined);
  assert.equal(seen.at(-1)["x-project-path"], undefined);
  assert.equal(seen.at(-1)["x-api-key"], "VERA");

  assert.equal((await call("sessione con spazi")).status, 200);
  assert.equal(seen.at(-1)["x-opencode-session"], undefined);
  assert.equal(seen.at(-1)["x-api-key"], "VERA");
});

test("il gateway inoltra x-llmproxy-strict-model solo se vale true o false", { timeout: 10_000 }, async (t) => {
  const seen = [];
  const up = http.createServer((req, res) => {
    seen.push({ ...req.headers });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${up.address().port}`;
  const gw = await startGateway({ port: 0, llm: () => ({ base, key: "VERA" }), tokens: () => ({ dev: "pw-dev" }) });
  t.after(() => { gw.closeAllConnections(); gw.close(); up.closeAllConnections(); up.close(); });
  const call = (strict) =>
    fetch(`http://127.0.0.1:${gw.address().port}/llm/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "pw-dev", "content-type": "application/json", ...(strict === undefined ? {} : { "x-llmproxy-strict-model": strict }) },
      body: "{}",
    });

  assert.equal((await call("true")).status, 200);
  assert.equal(seen.at(-1)["x-llmproxy-strict-model"], "true");
  assert.equal((await call("false")).status, 200);
  assert.equal(seen.at(-1)["x-llmproxy-strict-model"], "false");
  // Valore diverso: scartato e sostituito dal default del gateway (modello vincolato).
  for (const bad of ["1", "TRUE", "yes", "0"]) {
    assert.equal((await call(bad)).status, 200);
    assert.equal(seen.at(-1)["x-llmproxy-strict-model"], "true", bad);
  }
  assert.equal((await call(undefined)).status, 200);
  assert.equal(seen.at(-1)["x-llmproxy-strict-model"], "true", "senza header: il gateway impone il modello");
  // Spento da YANO_STRICT_MODEL=0: nessun header se il client non lo chiede.
  process.env.YANO_STRICT_MODEL = "0";
  try {
    assert.equal((await call(undefined)).status, 200);
    assert.equal(seen.at(-1)["x-llmproxy-strict-model"], undefined);
    assert.equal((await call("true")).status, 200);
    assert.equal(seen.at(-1)["x-llmproxy-strict-model"], "true");
  } finally {
    delete process.env.YANO_STRICT_MODEL;
  }
});

test("il gateway scrive nel log quando llmProxy serve un modello sostituito", { timeout: 10_000 }, async (t) => {
  const up = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "x-llmproxy-model-substituted": "true", "x-llmproxy-model": "altro/modello" });
    res.end("{}");
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${up.address().port}`;
  const lines = [];
  const gw = await startGateway({ port: 0, llm: () => ({ base, key: "VERA" }), tokens: () => ({ dev: "pw-dev" }), log: (m) => lines.push(m) });
  t.after(() => { gw.closeAllConnections(); gw.close(); up.closeAllConnections(); up.close(); });
  const r = await fetch(`http://127.0.0.1:${gw.address().port}/llm/v1/messages`, { method: "POST", headers: { "x-api-key": "pw-dev", "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 200);
  assert.ok(lines.some((l) => /SOSTITUZIONE modello per dev: servito altro\/modello/.test(l)), lines.join("|"));
});

test("il gateway inoltra il documento tal quale e riporta il rifiuto del server vero", { timeout: 10_000 }, async (t) => {
  // Upstream severo come supermemory 0.0.9: accetta solo content+metadata.
  const seen = [];
  const up = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      seen.push({ url: req.url, body });
      const extra = Object.keys(body).filter((k) => k !== "content" && k !== "metadata");
      res.writeHead(extra.length ? 400 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(extra.length ? { error: "unrecognized_keys", keys: extra } : { id: "d1", status: "queued" }));
    });
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${up.address().port}`;
  const gw = await startGateway({ port: 0, llm: () => ({ base, key: "VERA" }), memory: () => ({ base, key: "MEM" }), tokens: () => ({ dev: "pw-dev" }) });
  t.after(() => { gw.closeAllConnections(); gw.close(); up.closeAllConnections(); up.close(); });
  const post = (body) => fetch(`http://127.0.0.1:${gw.address().port}/memory/ruolo_dev_qa/document`, { method: "POST", headers: { "x-api-key": "pw-dev", "content-type": "application/json" }, body: JSON.stringify(body) });

  const ok = await post({ content: "[fallito] corpo accettato", metadata: { kind: "fallito", task: "t43" } });
  assert.equal(ok.status, 200);
  assert.equal(seen.at(-1).url, "/ns/ruolo_dev_qa/document", "la rotta resta quella");
  assert.deepEqual(Object.keys(seen.at(-1).body).sort(), ["content", "metadata"], "il corpo passa tal quale");
  // Una chiave in più (il vecchio `text`) è rifiutata a monte e il gateway lo riporta.
  const bad = await post({ content: "x", metadata: {}, text: "x" });
  assert.equal(bad.status, 400);
  assert.equal(seen.at(-1).body.text, "x", "il gateway non toglie chiavi: il rifiuto si vede");
});

test("il gateway dice nome, commit e pid su /version, senza password e senza segreti", { timeout: 10_000 }, async (t) => {
  const gw = await startGateway({ port: 0, tokens: () => ({}) });
  t.after(() => { gw.closeAllConnections(); gw.close(); });
  const base = `http://127.0.0.1:${gw.address().port}`;
  const res = await fetch(`${base}/version`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /application\/json/);
  const body = await res.json();
  assert.equal(body.name, "gateway");
  assert.equal(body.pid, process.pid, "è il processo del motore");
  assert.match(body.rev, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(body).sort(), ["name", "pid", "rev"], "niente di più: nessun segreto");
  // /ping resta com'era: i client vecchi non cambiano.
  assert.equal(await (await fetch(`${base}/ping`)).text(), "yano-gateway");
});

test("gateway celeris: il team chiede decisioni con la sua password, la chiave vera resta sul Mac", { timeout: 10_000 }, async (t) => {
  const seen = [];
  const up = http.createServer(async (req, res) => {
    for await (const _ of req) { /* scarta */ }
    seen.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: "celeris-1.1-decision", answers: {} }));
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${up.address().port}`;
  const gw = await startGateway({ port: 0, celeris: () => ({ base, key: "CELERIS-VERA" }), tokens: () => ({ dev: "pw-dev" }) });
  t.after(() => { gw.closeAllConnections(); gw.close(); up.closeAllConnections(); up.close(); });
  const at = (p, init) => fetch(`http://127.0.0.1:${gw.address().port}${p}`, init);
  const ok = await at("/celeris/v1/systemone", { method: "POST", headers: { "x-api-key": "pw-dev", "content-type": "application/json" }, body: "{}" });
  assert.equal(ok.status, 200);
  assert.deepEqual(seen, [{ url: "/v1/systemone", auth: "Bearer CELERIS-VERA" }]);
  assert.equal((await at("/celeris/v1/systemone", { method: "POST", body: "{}" })).status, 401, "senza password del team niente");
  assert.equal((await at("/celeris/v1/systemone", { method: "GET", headers: { "x-api-key": "pw-dev" } })).status, 403);
  assert.equal((await at("/celeris/v1/altro", { method: "POST", headers: { "x-api-key": "pw-dev" }, body: "{}" })).status, 404);
  const gw2 = await startGateway({ port: 0, celeris: () => null, tokens: () => ({ dev: "pw-dev" }) });
  t.after(() => { gw2.closeAllConnections(); gw2.close(); });
  assert.equal((await fetch(`http://127.0.0.1:${gw2.address().port}/celeris/v1/systemone`, { method: "POST", headers: { "x-api-key": "pw-dev" }, body: "{}" })).status, 503);
});

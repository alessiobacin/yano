import test from "node:test";
import http from "node:http";
import assert from "node:assert/strict";
import { formatHits, omCall, omSearch, startOmShim } from "../src/omshim.mjs";

// Le stesse rotte di supermemory, con omni-memory dietro (simulato): scrivere e rileggere per namespace.
const store = [];
const call = async (_cfg, op, body) => {
  if (op === "memory_remember") { const m = { id: `m${store.length}`, statement: body.statement, subject: body.subject, type: body.type, recordedAt: "2026-12-11T00:00:00Z" }; store.push(m); return m; }
  if (op === "memory_search") return { hits: store.map((memory) => ({ memory })) };
  if (op === "memory_recent") return { memories: store };
  if (op === "whoami") return {};
  throw new Error(op);
};

async function withShim(fn, opts = {}) {
  const server = startOmShim({ port: 0, config: () => ({ url: "x", key: "k" }), scope: () => "prj_x", call, ...opts });
  await new Promise((r) => server.once("listening", r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}
const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: await r.json() }));

test("shim memoria su omni: scrive e cerca per namespace, senza mescolare gli spazi", async () => {
  store.length = 0;
  await withShim(async (base) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const w = await post(`${base}/ns/ruolo_dev_cto/document`, { content: "il merge si ferma sui test rossi", metadata: { kind: "decision" } });
    assert.equal(w.status, 200);
    await post(`${base}/ns/utente/document`, { content: "preferisce risposte brevi" });
    const s = await post(`${base}/ns/ruolo_dev_cto/search`, { query: "merge test", limit: 5 });
    assert.equal(s.data.results.length, 1);
    assert.equal(s.data.results[0].content, "il merge si ferma sui test rossi");
    assert.equal(store[0].type, "decision");
    const p = await post(`${base}/ns/utente/profile`, {});
    assert.deepEqual(p.data.profile.static, ["preferisce risposte brevi"]);
  });
});

test("shim: senza omni-memory configurato dice 503, contenuto vuoto 400, errore a monte 502", async () => {
  await withShim(async (base) => { assert.equal((await fetch(`${base}/health`)).status, 503); }, { config: () => null });
  await withShim(async (base) => { assert.equal((await post(`${base}/ns/utente/document`, { content: "" })).status, 400); });
  await withShim(async (base) => { assert.equal((await post(`${base}/ns/utente/document`, { content: "a" })).status, 502); }, { call: async () => { throw new Error("giù"); } });
});

test("omCall: otto ricerche insieme arrivano insieme al server, non una alla volta", async () => {
  let now = 0, max = 0;
  const srv = http.createServer((req, res) => {
    req.resume(); now++; max = Math.max(max, now);
    setTimeout(() => { now--; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ result: { op: req.url, auth: req.headers.authorization } })); }, 80);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const cfg = { url: `http://127.0.0.1:${srv.address().port}`, key: "prova" };
    const out = await Promise.all(Array.from({ length: 8 }, () => omCall(cfg, "memory_search", { query: "x" })));
    assert.equal(max, 8);
    assert.deepEqual(out[0], { op: "/v1/memory_search", auth: "Bearer prova" });
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("omCall: errore HTTP con lo stato, e tempo scaduto", async () => {
  const srv = http.createServer((req, res) => { req.resume(); if (req.url.endsWith("whoami")) { res.statusCode = 502; res.end("proxy"); } /* le altre non rispondono mai */ });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const cfg = { url: `http://127.0.0.1:${srv.address().port}`, key: "prova" };
    await assert.rejects(omCall(cfg, "whoami", {}), (e) => e.status === 502 && /HTTP 502/.test(e.message));
    await assert.rejects(omCall(cfg, "memory_search", {}, 60), (e) => e.name === "TimeoutError");
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("ricerca su tutta la memoria: `infra` limita a server e rete, il nome al progetto, niente a tutto", async () => {
  const seen = [];
  const fake = async (_cfg, op, body) => {
    if (op === "scope_list") return [{ id: "col_i", name: "infra-tailscale" }, { id: "prj_m", name: "my-infra" }, { id: "prj_y", name: "yano" }];
    if (body.types) return { hits: [] };
    seen.push(body.scopes);
    return { hits: [{ memory: { scopeId: "col_i", type: "fact", statement: "backup: 100.0.0.1", validFrom: "2026-12-10T00:00:00Z" } }, { memory: { scopeId: "prj_m", type: "artifact", subject: "fleet.md", statement: "x".repeat(5000), recordedAt: "2026-12-09T00:00:00Z" } }] };
  };
  const opts = { config: () => ({ url: "x", key: "k" }), call: fake };
  const hits = await omSearch({ query: "server", about: "infra" }, opts);
  assert.deepEqual(seen[0], ["col_i", "prj_m"]);
  assert.equal(hits[1].text.length, 900);
  assert.match(formatHits(hits), /^\[infra-tailscale · fact · 2026-12-10\] backup: 100\.0\.0\.1\n\[my-infra · fleet\.md · 2026-12-09\]/);
  await omSearch({ query: "q", about: "Yano" }, opts);
  assert.deepEqual(seen[1], ["prj_y"]);
  await omSearch({ query: "q" }, opts);
  assert.equal(seen[2], undefined);
  await assert.rejects(omSearch({ query: "q", about: "boh" }, opts), /no memory named/);
  await assert.rejects(omSearch({ query: " " }, opts), /search text is required/);
  await assert.rejects(omSearch({ query: "q" }, { config: () => null, call: fake }), /not configured/);
});

test("shim: /health dice 503 se om non risponde, anche se è configurato", async () => {
  await withShim(async (base) => {
    const r = await fetch(`${base}/health`);
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error, "omni-memory does not answer");
  }, { call: async () => { throw new Error("giù"); } });
});

test("domande sui server: la mappa della flotta arriva sempre per prima", async () => {
  const fake = async (_cfg, op, body) => {
    if (op === "scope_list") return [{ id: "col_i", name: "infra-tailscale" }, { id: "prj_y", name: "yano" }];
    if (body.types) return { hits: [{ memory: { id: "m2", scopeId: "col_i", type: "fact", subject: "altro", statement: "altro" } }, { memory: { id: "m1", scopeId: "col_i", type: "fact", subject: "Flotta server", predicate: "mappa", statement: "Mappa della flotta: BACKUP 100.0.0.1", validFrom: "2026-12-26T00:00:00Z" } }] };
    return { hits: [{ memory: { id: "m3", scopeId: "prj_y", type: "fact", statement: "un fatto" } }, { memory: { id: "m1", scopeId: "col_i", type: "fact", statement: "Mappa della flotta: BACKUP 100.0.0.1" } }] };
  };
  const opts = { config: () => ({ url: "x", key: "k" }), call: fake };
  for (const [query, about] of [["llmProxy", "infra"], ["quali server ho?", undefined]]) {
    const hits = await omSearch({ query, about }, opts);
    assert.deepEqual(hits.map((h) => h.text), ["Mappa della flotta: BACKUP 100.0.0.1", "un fatto"]);
  }
  assert.equal((await omSearch({ query: "quali server ho?", about: "yano" }, opts))[0].text, "un fatto");
});

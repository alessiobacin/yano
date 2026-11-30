// Comandi `yano memory` (contratto v19, F): indice locale anche offline, ricerca vera, rm e stats.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/yano.mjs", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-memory-cli-"));
const home = path.join(tmp, "yano");
const user = path.join(tmp, "user");
fs.mkdirSync(path.join(home, "tasks"), { recursive: true });
fs.mkdirSync(user, { recursive: true });

// supermemory finto SEVERO (contratto v26, A): corpo con solo content+metadata, delete solo su /v3.
const docs = [];
let refuseDelete = false;
let nextId = 1;
const json = { "content-type": "application/json" };
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = {};
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}; } catch { body = {}; }
    const ns = /\/ns\/([a-z0-9_-]+)\//.exec(req.url)?.[1];
    if (req.url === "/health") return res.end("ok");
    if (req.method === "DELETE") {
      if (!req.url.startsWith("/v3/documents/")) return res.writeHead(404, json).end(JSON.stringify({ error: "not found" }));
      if (refuseDelete) return res.writeHead(403, json).end(JSON.stringify({ error: "non supportato" }));
      const id = decodeURIComponent(req.url.slice("/v3/documents/".length));
      const at = docs.findIndex((d) => d.id === id);
      if (at < 0) return res.writeHead(404, json).end(JSON.stringify({ error: "not found" }));
      docs.splice(at, 1);
      return res.writeHead(200, json).end(JSON.stringify({ deleted: true }));
    }
    if (req.url.endsWith("/document")) {
      const extra = Object.keys(body).filter((k) => k !== "content" && k !== "metadata");
      if (extra.length) return res.writeHead(400, json).end(JSON.stringify({ error: "unrecognized_keys", keys: extra }));
      const doc = { id: `d${nextId++}`, ns, content: body.content, metadata: body.metadata };
      docs.push(doc);
      return res.writeHead(200, json).end(JSON.stringify({ id: doc.id, status: "queued" }));
    }
    if (req.url.endsWith("/search")) {
      const found = docs.filter((d) => d.ns === ns).map((d) => ({ id: d.id, content: d.content, metadata: d.metadata }));
      res.writeHead(200, json);
      return res.end(JSON.stringify({ results: found }));
    }
    res.writeHead(404, json).end("{}");
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const MEM = `http://127.0.0.1:${server.address().port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

const env = (over = {}) => ({ ...process.env, YANO_HOME: home, HOME: user, YANO_MEMORY_URL: MEM, ...over });
// Asincrono: il supermemory finto vive in questo processo e deve poter rispondere.
const spawnYano = (args, over = {}) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "memory", ...args], { env: env(over) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
const yano = (...args) => spawnYano(args);

const taskFile = (id, enabled, bare = false) => {
  const task = {
    id,
    title: `prova ${id}`,
    team: "dev",
    root: "/work/app",
    status: "done",
    playbook: { steps: [{ id: "backend" }] },
    steps: bare ? {} : { backend: { status: "done", round: 1, usage: { input: enabled ? 1000 : 100, output: enabled ? 500 : 50 }, ...(enabled ? { memory: { used: 2, chars: 300 } } : {}) } },
    history: bare ? [] : [{ type: "deliver", step: "backend" }],
    memory: {
      enabled,
      written: enabled ? [{ ns: "progetto_app", id: `id-${id}`, hash: `h-${id}`, kind: "fallito", at: "2024-01-01T00:00:00.000Z" }] : [],
      deleted: [],
    },
  };
  fs.writeFileSync(path.join(home, "tasks", `${id}.json`), JSON.stringify(task, null, 2));
  return path.join(home, "tasks", `${id}.json`);
};
const on = taskFile("t1", true);
const off = taskFile("t2", false);
docs.push({ id: "id-t1", ns: "progetto_app", content: "[fallito] review backend: manca il caso limite", metadata: { task: "t1", kind: "fallito" } });

test("list legge l'indice locale anche a servizio fermo", async () => {
  const dead = await spawnYano(["list"], { YANO_MEMORY_URL: "http://127.0.0.1:1" });
  assert.equal(dead.status, 0, dead.stderr);
  assert.match(dead.stdout, /id-t1/);
  assert.match(dead.stdout, /fallito/);
  assert.match(dead.stdout, /progetto_app/);
  assert.match(dead.stdout, /salvato/, "una voce con id è salvata davvero");
  // --ns e --task filtrano
  assert.doesNotMatch((await yano("list", "--ns", "capitale")).stdout, /id-t1/);
  assert.match((await yano("list", "--task", "t1")).stdout, /id-t1/);
});

test("status dice se la memoria è attiva, quanti ricordi ha e quali non sono salvati", async () => {
  // Un task con una voce in attesa e una fallita: il guasto si vede, non sparisce.
  fs.writeFileSync(path.join(home, "tasks", "t4.json"), JSON.stringify({ id: "t4", status: "done", steps: {}, memory: { enabled: true, written: [], queue: [
    { ns: "progetto_altro", hash: "h4", kind: "fallito", at: "2024-06-01T00:00:00.000Z", text: "[fallito] in attesa", attempts: 1, status: "pending", error: "POST /ns/progetto_altro/document → HTTP 500" },
    { ns: "progetto_altro", hash: "h5", kind: "consulenza", at: "2024-05-01T00:00:00.000Z", text: "non recuperabile", attempts: 3, status: "failed", error: "testo non recuperabile" },
  ], deleted: [] } }));
  const up = await yano();
  assert.equal(up.status, 0, up.stderr);
  assert.match(up.stdout, /memoria: attiva/);
  assert.match(up.stdout, /progetto_app: 1/);
  assert.match(up.stdout, /salvati: 1 · in attesa: 1 · falliti: 1/);
  assert.match(up.stdout, /ultimo errore: progetto_altro fallito — POST \/ns\/progetto_altro\/document → HTTP 500/);
  assert.match((await yano("list", "--task", "t4")).stdout, /in attesa/);
  assert.match((await yano("list", "--task", "t4")).stdout, /fallito \(testo non recuperabile\)/);
  const down = await spawnYano([], { YANO_MEMORY_URL: "http://127.0.0.1:1" });
  assert.match(down.stdout, /memoria: ferma/);
});

test("search interroga supermemory; se è fermo lo dice e esce 1", async () => {
  const r = await yano("search", "caso limite");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /manca il caso limite/);
  const dead = await spawnYano(["search", "x"], { YANO_MEMORY_URL: "http://127.0.0.1:1" });
  assert.equal(dead.status, 1);
  assert.match(dead.stderr, /memoria non disponibile/);
});

test("rm cancella a monte (DELETE /v3/documents) e dall'indice: sparisce dalle letture", async () => {
  const r = await yano("rm", "id-t1", "--ns", "progetto_app");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cancellato: id-t1/);
  assert.equal(docs.some((d) => d.id === "id-t1"), false, "cancellato a monte");
  const saved = JSON.parse(fs.readFileSync(on, "utf8"));
  assert.deepEqual(saved.memory.written, []);
  assert.deepEqual(saved.memory.deleted, ["id-t1"]);
  assert.doesNotMatch((await yano("list")).stdout, /id-t1/);
});

test("rm: se /v3 rifiuta, in locale non cambia niente e l'uscita è 1 (niente falso successo)", async () => {
  taskFile("t3", true, true);
  docs.push({ id: "id-t3", ns: "progetto_app", content: "[fallito] tentativo", metadata: { task: "t3", kind: "fallito" } });
  refuseDelete = true;
  const r = await yano("rm", "id-t3");
  refuseDelete = false;
  assert.equal(r.status, 1);
  assert.match(r.stderr, /non cancellato: DELETE \/v3\/documents\/id-t3 → HTTP 403/);
  assert.doesNotMatch(r.stderr, /non supportato/, "il corpo della risposta non esce");
  const saved = JSON.parse(fs.readFileSync(path.join(home, "tasks", "t3.json"), "utf8"));
  assert.equal(saved.memory.written.length, 1, "la voce resta: non è stata cancellata");
  assert.deepEqual(saved.memory.deleted, []);
  assert.ok(docs.some((d) => d.id === "id-t3"), "a monte c'è ancora");
});

test("stat: un ricordo sconosciuto è un errore, non un silenzio", async () => {
  const r = await yano("rm", "non-esiste");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ricordo sconosciuto/);
});

test("start: già attivo non avvia niente", async () => {
  const r = await yano("start");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /memoria: già attivo/);
});

test("stats: token e giri medi con e senza memoria, anche --json", async () => {
  const r = await yano("stats");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /con memoria: 1 passi, 1500 token medi, 3 giri medi, 300 caratteri/);
  assert.match(r.stdout, /senza memoria: 1 passi, 150 token medi, 3 giri medi, 0 caratteri/);
  const j = await yano("stats", "--json");
  const data = JSON.parse(j.stdout);
  assert.equal(data.on.tokens, 1500);
  assert.equal(data.off.tokens, 150);
  assert.equal(data.on.steps, 1);
});

test("retry: recupera il testo noto dallo history e lo riscrive; senza sorgente è non recuperabile", async () => {
  const memory = await import("../src/memory.mjs");
  const root = "/work/app";
  const ns = memory.projectSpace(root);
  const task = {
    id: "t5", title: "prova t5", team: "dev", root, status: "done",
    design: { choice: { library: "react" } },
    playbook: { steps: [{ id: "plan", allowSkip: true, role: "backend" }] },
    steps: { plan: { paths: ["src/"] } },
    history: [],
    memory: { enabled: true, written: [], queue: [], deleted: [] },
  };
  const planned = memory.entries.plan(task, { id: "plan", paths: ["src/"] })[0];
  const norm = { ...planned, text: planned.text.replace(/\s+/g, " ").trim() };
  task.memory.written = [
    { ns, id: null, hash: memory.hashKey(norm), kind: "convenzione", at: "2024-01-02T00:00:00.000Z" },
    { ns, id: null, hash: "ffffffffffffffff", kind: "fallito", at: "2024-01-01T00:00:00.000Z" },
  ];
  const file = path.join(home, "tasks", "t5.json");
  fs.writeFileSync(file, JSON.stringify(task));
  const r = await yano("retry", "--task", "t5");
  assert.equal(r.status, 1, "resta un testo non recuperabile");
  assert.match(r.stdout, /recuperati: 1 · riscritti: 1 · non recuperabili: 1/);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.memory.written.length, 1);
  assert.match(saved.memory.written[0].id, /^d\d+$/, "riscritta a monte con l'id");
  assert.ok(docs.some((d) => d.content === norm.text), "il testo recuperato è quello giusto");
  assert.equal(saved.memory.queue.length, 1);
  assert.equal(saved.memory.queue[0].status, "failed");
  assert.equal(saved.memory.queue[0].error, "testo non recuperabile");
});

// Memoria degli agenti (contratto v19): namespace, eventi, filtro dei segreti, ordine e tetti.
// supermemory è finto: un server HTTP su porta effimera, come quello vero sul Mac.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-memory-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.HOME = path.join(tmp, "home");
// Un valore noto che sembra un segreto: sta in .env, quindi il filtro lo conosce.
const NOTO = ["valore", "noto", "123456"].join("-");
fs.mkdirSync(process.env.YANO_HOME, { recursive: true });
fs.writeFileSync(path.join(process.env.YANO_HOME, ".env"), `FINTA_API_KEY=${NOTO}\n`);

const memory = await import("../src/memory.mjs");
const { redact, secretLike } = await import("../src/diary.mjs");

// --- supermemory finto: document, search, health, delete ---
const docs = [];
const searchCalls = [];
const paths = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const ns = /\/ns\/([a-z0-9_-]+)\//.exec(req.url)?.[1];
    if (req.url === "/health") return res.end("ok");
    if (req.method === "DELETE") {
      const id = decodeURIComponent(req.url.split("/").pop());
      const at = docs.findIndex((d) => d.id === id);
      if (at >= 0) docs.splice(at, 1);
      return res.end(JSON.stringify({ deleted: at >= 0 }));
    }
    if (req.url.endsWith("/document")) {
      const doc = { id: `d${docs.length + 1}`, ns, ...body };
      docs.push(doc);
      res.writeHead(201, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id: doc.id }));
    }
    if (req.url.endsWith("/search")) {
      paths.push(req.url);
      searchCalls.push({ ns, query: body.query });
      const found = docs.filter((d) => d.ns === ns).map((d) => ({ id: d.id, content: d.content, metadata: d.metadata }));
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ results: found }));
    }
    res.writeHead(404).end("{}");
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_MEMORY_URL = `http://127.0.0.1:${server.address().port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

const newTask = (over = {}) => ({
  id: "t30",
  title: "prova memoria",
  team: "dev",
  root: "/work/progetti/My-Project",
  steps: { backend: { round: 0, feedback: [] }, qa: { round: 0, feedback: [] } },
  history: [],
  memory: { enabled: true, written: [], deleted: [] },
  ...over,
});
const A = { id: "t30-1", role: "backend", step: "backend", kind: "work" };

test("namespace: progetto normalizzato come il diario, ruoli e spazi ammessi", () => {
  assert.equal(memory.projectSpace("/work/Progetti/My-Project"), "progetto_my-project");
  assert.match(memory.projectSpace("/"), /^progetto_[a-z0-9-]+$/);
  assert.equal(memory.roleSpace("dev", "Backend"), "ruolo_dev_backend");
  assert.match(memory.roleSpace("dev", "backend"), /^ruolo_dev_[a-z0-9-]+$/);
  // Spazi di un agente: il proprio ruolo, il progetto, l'utente. Mai un namespace che nessuno scrive.
  const task = newTask();
  const author = memory.spaces(task, "backend");
  assert.deepEqual(author.sort(), [memory.projectSpace(task.root), "ruolo_dev_backend", "utente"].sort());
  assert.ok(!author.some((s) => s.startsWith("team_")), "team_ non lo usa questa versione: non si dichiara");
  // Chi controlla non riceve il ruolo dell'autore: solo il proprio, il progetto e l'utente.
  const checker = memory.spaces(task, "qa");
  assert.deepEqual(checker.sort(), [memory.projectSpace(task.root), "ruolo_dev_qa", "utente"].sort());
  assert.ok(!checker.some((s) => s.includes("backend")), `il controllore non deve vedere il ruolo dell'autore: ${checker}`);
});

test("eventi: ogni evento deterministico produce il kind giusto e il fallito è marcato", () => {
  const task = newTask();
  const plan = memory.entries.plan(task, { id: "plan", paths: ["src/", "test/"] });
  assert.equal(plan[0].kind, "convenzione");
  assert.equal(plan[0].ns, memory.projectSpace(task.root));
  assert.equal(plan[0].step, "plan", "il ricordo del piano porta il passo: serve al dedup e all'ordine");

  const review = memory.entries.reviewFailed(task, { step: "backend", role: "reviewer", summary: "manca il test" });
  assert.deepEqual(review.map((e) => e.kind), ["fallito", "fallito"]);
  assert.deepEqual(review.map((e) => e.ns), [memory.projectSpace(task.root), "ruolo_dev_reviewer"]);
  assert.ok(review.every((e) => e.text.startsWith("[fallito]")), "il fallimento è marcato nel testo");

  const defects = memory.entries.defects(task, [{ step: "backend", role: "backend", text: "404 sul caso limite" }]);
  assert.ok(defects.every((e) => e.kind === "fallito" && e.text.startsWith("[fallito]")));

  assert.equal(memory.entries.consult(task, { step: "backend", role: "backend", reason: "bocciato due volte", advice: "usa una mappa" })[0].kind, "consulenza");
  assert.equal(memory.entries.resolved(task, { step: "backend", summary: "fatto" })[0].kind, "risolto");
  assert.equal(memory.entries.testsFailed(task, { step: "backend", role: "backend", command: "npm test", errors: "1 fail" })[0].kind, "fallito");
  assert.equal(memory.entries.testsPassed(task, { step: "backend", pass: 3, fail: 0 })[0].text, "[risolto] la suite passa (3/0)");
  assert.equal(memory.entries.mergeConflict(task, { step: "merge", detail: "a.txt" })[0].kind, "fallito");
  assert.equal(memory.entries.merged(task, { summary: "ok" })[0].kind, "risolto");
  assert.equal(memory.entries.decision(task, { what: "autorizzato", text: "yano approve t30" })[0].ns, "utente");
  assert.equal(memory.entries.cancelled(task, { step: "backend" })[0].kind, "tentato");
});

test("scrittura: testo redatto, cap 700, niente doppioni, entry corte scartate", async () => {
  const task = newTask();
  const before = docs.length;
  const long = `[fallito] ${"x".repeat(900)}`;
  const r = memory.remember(task, [
    { ns: memory.projectSpace(task.root), kind: "fallito", text: long, step: "backend" },
    { ns: memory.projectSpace(task.root), kind: "fallito", text: "corto", step: "backend" },
    { ns: memory.projectSpace(task.root), kind: "decisione", text: `chiave ${NOTO} nel testo`, step: "backend" },
  ]);
  assert.equal(r.written, 2, "il testo corto non si scrive");
  await new Promise((r) => setTimeout(r, 200));
  const written = docs.slice(before);
  assert.equal(written.length, 2);
  assert.ok(written.every((d) => d.content.length <= memory.MAX_TEXT), "cap di scrittura");
  assert.ok(written.every((d) => d.content.split("\n").length === 1), "una sola riga logica");
  assert.equal(JSON.stringify(written).includes(NOTO), false, "il valore noto è stato redatto");
  assert.match(JSON.stringify(written), /\*\*\*/);
  assert.ok(written.every((d) => d.metadata.task === task.id && d.metadata.kind));

  // Stesso evento: un ricordo solo.
  const again = memory.remember(task, [{ ns: memory.projectSpace(task.root), kind: "fallito", text: long, step: "backend" }]);
  assert.equal(again.written, 0);
  assert.equal(task.memory.written.length, 2);
  // La chiave del doppione è hash(ns|kind|text|step).
  assert.equal(task.memory.written[0].hash.length, 16);
});

test("filtro: il testo con un segreto riconoscibile resta fuori", async () => {
  // Segreti costruiti a pezzi: nessuna stringa da credenziale nei sorgenti.
  const shapes = [["sk", "ant", "x".repeat(30)].join("-"), ["ghp", "y".repeat(30)].join("_"), ["yano", "z".repeat(30)].join("_")];
  for (const s of shapes) {
    assert.equal(secretLike(s), true, "forma riconosciuta");
    assert.equal(secretLike(redact(s)), false, "dopo la redazione non resta niente");
  }
  assert.equal(secretLike("una lezione normale sul codice"), false);
  // Ciò che resta dopo la redazione non contiene più il segreto: si scrive solo il testo pulito.
  const task = newTask();
  const before = docs.length;
  memory.remember(task, [{ ns: memory.projectSpace(task.root), kind: "risolto", text: `chiave ${shapes[0]}`, step: "backend" }]);
  await new Promise((r) => setTimeout(r, 150));
  const written = docs.slice(before);
  assert.equal(written.length, 1);
  assert.equal(written[0].content.includes(shapes[0]), false);
  assert.match(written[0].content, /chiave \*\*\*/);
});

test("lettura: ordine fisso, falliti per primi, tetti 5/350/1200", () => {
  const task = newTask();
  const long = "parola ".repeat(120);
  const found = [
    { ns: "utente", group: "user", kind: "decisione", text: "preferenza utente", meta: { task: "t1" }, at: "2024-01-01T00:00:00Z" },
    { ns: memory.projectSpace(task.root), group: "project", kind: "convenzione", text: "convenzione del progetto", meta: { task: "t2" }, at: "2024-02-01T00:00:00Z" },
    { ns: "ruolo_dev_backend", group: "role", kind: "consulenza", text: "lezione di ruolo", meta: { task: "t3", role: "backend" }, at: "2024-03-01T00:00:00Z" },
    { ns: memory.projectSpace(task.root), group: "project", kind: "fallito", text: "[fallito] review backend: manca il test", meta: { task: task.id, step: "backend" }, at: "2024-04-01T00:00:00Z" },
    { ns: memory.projectSpace(task.root), group: "project", kind: "risolto", text: "[risolto] dopo la consulenza: fatto", meta: { task: task.id, step: "backend" }, at: "2024-05-01T00:00:00Z" },
    { ns: memory.projectSpace(task.root), group: "project", kind: "fallito", text: long, meta: { task: "t9" }, at: "2024-06-01T00:00:00Z" },
  ];
  const out = memory.select(found, task, A);
  assert.equal(out[0].kind, "fallito", "i falliti prima di tutto");
  assert.equal(out[1].kind, "risolto");
  assert.ok(out.length <= memory.MAX_ITEMS, "al massimo 5 ricordi");
  assert.ok(out.every((m) => m.text.length <= memory.MAX_ITEM), "ognuno entro 350 caratteri");
  assert.ok(out.reduce((n, m) => n + m.text.length, 0) <= memory.MAX_TOTAL, "totale entro 1200");
  // Lo stesso task viene prima del progetto, che viene prima del ruolo e dell'utente.
  const firstProjectOnly = out.findIndex((m) => m.task === "t2");
  const user = out.findIndex((m) => m.ns === "utente");
  assert.ok(firstProjectOnly >= 0 && user === -1 || user > firstProjectOnly);
});

test("task ripreso: i falliti dello stesso task sono i primi caratteri del blocco", () => {
  const task = newTask({ steps: { backend: { round: 1, feedback: ["Review: manca il test"] }, qa: { round: 0, feedback: [] } } });
  const found = [
    { ns: "utente", group: "user", kind: "decisione", text: "preferenza utente", meta: { task: "t1" }, at: "2024-09-01T00:00:00Z" },
    { ns: memory.projectSpace(task.root), group: "project", kind: "fallito", text: "[fallito] backend: errore del giro prima", meta: { task: task.id, step: "backend" }, at: "2024-01-01T00:00:00Z" },
    { ns: memory.projectSpace(task.root), group: "project", kind: "convenzione", text: "convenzione recente", meta: { task: task.id, step: "backend" }, at: "2024-10-01T00:00:00Z" },
  ];
  const out = memory.select(found, task, A);
  assert.equal(out[0].kind, "fallito");
  assert.match(memory.section(out)[0], /indicazioni: possono essere vecchie, il codice prevale/);
  assert.match(memory.section(out)[1], /^- \[fallito · t30 · backend\]/);
});

test("blocco: intestazione fissa, riga sola se il servizio è fermo, niente se spenta", () => {
  assert.deepEqual(memory.section([]), []);
  assert.deepEqual(memory.section({ unavailable: true }), ["# Memoria degli agenti: non disponibile (il servizio non risponde). Prosegui con il codice."]);
  const lines = memory.section([{ kind: "consulenza", task: "t1", role: "qa", text: "prova prima il caso limite" }]);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /\[consulenza · t1 · qa\] prova prima il caso limite/);
});

test("deleted: un ricordo cancellato non entra più nelle letture", () => {
  const task = newTask({ memory: { enabled: true, written: [], deleted: ["d1"] } });
  const found = [
    { id: "d1", ns: memory.projectSpace(task.root), group: "project", kind: "fallito", text: "cancellato", meta: { task: task.id, step: "backend" }, at: null },
    { id: "d2", ns: memory.projectSpace(task.root), group: "project", kind: "risolto", text: "resta qui", meta: { task: task.id, step: "backend" }, at: null },
  ];
  assert.deepEqual(memory.select(found, task, A).map((m) => m.text), ["resta qui"]);
});

test("indirizzi: /ns non si raddoppia, il gateway /memory si usa tal quale", async () => {
  const base = process.env.YANO_MEMORY_URL;
  paths.length = 0;
  process.env.YANO_MEMORY_URL = `${base}/ns`;
  assert.equal((await memory.search("utente", "x")).ok, true);
  assert.deepEqual(paths, ["/ns/utente/search"], "un solo /ns");
  paths.length = 0;
  process.env.YANO_MEMORY_URL = `${base}/memory`;
  assert.equal((await memory.search("utente", "x")).ok, true);
  assert.deepEqual(paths, ["/memory/utente/search"], "la rotta del gateway resta quella");
  process.env.YANO_MEMORY_URL = base;
});

test("lettura dall'incarico: max 5, solo i namespace del contratto", async () => {
  const task = newTask();
  const ns = memory.projectSpace(task.root);
  docs.push({ id: "s1", ns, content: "[fallito] backend: primo tentativo fallito", metadata: { task: task.id, step: "backend", kind: "fallito", at: "2024-01-01T00:00:00Z" } });
  docs.push({ id: "s2", ns: "utente", content: "[decisione] usa i test prima del codice", metadata: { task: "t1", kind: "decisione" } });
  docs.push({ id: "s3", ns: "ruolo_dev_reviewer", content: "lezione di un altro ruolo", metadata: { task: "t2", role: "reviewer" } });
  const out = await memory.recall(task, A);
  assert.ok(Array.isArray(out) && out.length >= 1 && out.length <= memory.MAX_ITEMS);
  assert.equal(out[0].kind, "fallito", "il fallito dello stesso task viene prima");
  assert.ok(searchCalls.some((c) => c.ns === ns));
  assert.ok(!searchCalls.some((c) => c.ns === "ruolo_dev_reviewer"), "il ruolo dell'autore non si legge da chi controlla");
  // Il controllore legge il proprio ruolo (non quello dell'autore): né nell'elenco né nella ricerca.
  searchCalls.length = 0;
  await memory.recall(task, { ...A, role: "qa", kind: "gate" });
  assert.ok(searchCalls.some((c) => c.ns === "ruolo_dev_qa"), "il controllore ha le memorie del suo ruolo");
  assert.ok(!searchCalls.some((c) => c.ns.includes("backend")));
});

test("servizio fermo: write e search ritornano {ok:false} senza lanciare entro il timeout", async () => {
  const url = process.env.YANO_MEMORY_URL;
  // Porta chiusa: connessione rifiutata subito, nessuna eccezione.
  process.env.YANO_MEMORY_URL = "http://127.0.0.1:1";
  const started = Date.now();
  const s = await memory.search("utente", "qualsiasi", { timeoutMs: 1000 });
  assert.equal(s.ok, false);
  assert.equal(s.items.length, 0);
  const task = newTask();
  assert.doesNotThrow(() => memory.remember(task, memory.entries.merged(task, { summary: "fatto" })));
  const rec = await memory.recall(task, A, { timeoutMs: 800 });
  assert.deepEqual(rec, { unavailable: true });
  assert.equal((await memory.ping()).ok, false);
  assert.ok(Date.now() - started < 10_000);
  process.env.YANO_MEMORY_URL = url;
});

test("YANO_MEMORY=off: nessuna scrittura e nessun blocco", async () => {
  process.env.YANO_MEMORY = "off";
  const task = newTask();
  const before = task.memory.written.length;
  assert.equal(memory.enabled(), false);
  assert.equal(memory.remember(task, memory.entries.merged(task, { summary: "fatto" })).written, 0);
  assert.equal(task.memory.written.length, before);
  assert.deepEqual(await memory.recall(task, A), []);
  delete process.env.YANO_MEMORY;
});

test("stats: token e giri divisi tra task con e senza memoria", () => {
  const on = newTask({ history: [{ type: "deliver", step: "backend" }] });
  on.steps.backend.usage = { input: 1000, output: 500 };
  on.steps.backend.round = 1;
  on.steps.backend.memory = { used: 3, chars: 400 };
  const off = newTask({ id: "t31", memory: { enabled: false } });
  off.steps.backend.usage = { input: 100, output: 50 };
  const s = memory.stats([on, off]);
  assert.equal(s.on.steps, 2);
  assert.equal(s.off.steps, 2);
  assert.equal(s.on.tokens, 750, "token = input + output");
  assert.equal(s.off.tokens, 75);
  // giri = round + 1 + consegne, mediati sui passi: backend 1+1+1=3, qa 1
  assert.equal(s.on.rounds, 2);
  assert.equal(s.on.chars, 200);
});

test("avvio: già attivo, comando esplicito, comando che non risponde", async () => {
  const url = process.env.YANO_MEMORY_URL;
  const cmd = process.env.YANO_MEMORY_CMD;
  // Già attivo: non si avvia niente.
  const a = await memory.start({ timeoutMs: 500 });
  assert.deepEqual([a.started, a.reason], [false, "già attivo"]);
  // Comando esplicito (YANO_MEMORY_CMD): il servizio parte e risponde. Esce da solo dopo poco.
  const free = http.createServer(() => {});
  await new Promise((r) => free.listen(0, "127.0.0.1", r));
  const port = free.address().port;
  free.closeAllConnections();
  await new Promise((r) => free.close(r));
  const script = path.join(tmp, "start.mjs");
  fs.writeFileSync(script, `import http from "node:http";
http.createServer((req, res) => (req.url === "/health" ? res.end("ok") : res.writeHead(404).end("{}"))).listen(${port}, "127.0.0.1");
setTimeout(() => process.exit(0), 5000);
`);
  process.env.YANO_MEMORY_URL = `http://127.0.0.1:${port}`;
  process.env.YANO_MEMORY_CMD = `${process.execPath} ${script}`;
  const b = await memory.start({ timeoutMs: 8000 });
  assert.equal(b.started, true, b.reason);
  // Un comando che esce senza aprire la porta: nessuna eccezione, solo "non risponde".
  const second = http.createServer(() => {});
  await new Promise((r) => second.listen(0, "127.0.0.1", r));
  const port2 = second.address().port;
  second.closeAllConnections();
  await new Promise((r) => second.close(r));
  process.env.YANO_MEMORY_URL = `http://127.0.0.1:${port2}`;
  process.env.YANO_MEMORY_CMD = `${process.execPath} -e "setTimeout(() => {}, 30)"`;
  const c = await memory.start({ timeoutMs: 600 });
  assert.deepEqual([c.started, c.reason], [false, "non risponde"]);
  process.env.YANO_MEMORY_URL = url;
  if (cmd === undefined) delete process.env.YANO_MEMORY_CMD;
  else process.env.YANO_MEMORY_CMD = cmd;
});

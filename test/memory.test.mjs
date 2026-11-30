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

// --- supermemory finto SEVERO: come il server vero 0.0.9 (contratto v26, A) ---
// `document` accetta solo content+metadata (400 unrecognized_keys per ogni altra chiave),
// DELETE esiste solo su /v3/documents/<id> (404 su /ns/.../document/<id>).
const docs = [];
const searchCalls = [];
const paths = [];
const calls = [];
let refuseWrites = 0;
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
      calls.push({ method: req.method, url: req.url });
      if (!req.url.startsWith("/v3/documents/")) return res.writeHead(404, json).end(JSON.stringify({ error: "not found" }));
      const id = decodeURIComponent(req.url.slice("/v3/documents/".length));
      const at = docs.findIndex((d) => d.id === id);
      if (at < 0) return res.writeHead(404, json).end(JSON.stringify({ error: "not found" }));
      docs.splice(at, 1);
      res.writeHead(200, json);
      return res.end(JSON.stringify({ deleted: true }));
    }
    if (req.url.endsWith("/document")) {
      calls.push({ method: req.method, url: req.url, body });
      const extra = Object.keys(body).filter((k) => k !== "content" && k !== "metadata");
      if (extra.length) return res.writeHead(400, json).end(JSON.stringify({ error: "unrecognized_keys", keys: extra }));
      if (refuseWrites > 0) { refuseWrites -= 1; return res.writeHead(500, json).end(JSON.stringify({ error: "guasto finto" })); }
      if (typeof body.content !== "string" || !body.content) return res.writeHead(400, json).end(JSON.stringify({ error: "content mancante" }));
      const doc = { id: `d${docs.length + 1}`, ns, content: body.content, metadata: body.metadata };
      docs.push(doc);
      res.writeHead(200, json);
      return res.end(JSON.stringify({ id: doc.id, status: "queued" }));
    }
    if (req.url.endsWith("/search")) {
      paths.push(req.url);
      searchCalls.push({ ns, query: body.query });
      const found = docs.filter((d) => d.ns === ns).map((d) => ({ id: d.id, content: d.content, metadata: d.metadata }));
      res.writeHead(200, json);
      return res.end(JSON.stringify({ results: found }));
    }
    res.writeHead(404, json).end("{}");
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
  await memory.flush(task);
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

test("document: corpo con solo content e metadata, id a monte e coda che si svuota", async () => {
  const task = newTask();
  const before = docs.length;
  const at = calls.length;
  memory.remember(task, [{ ns: memory.projectSpace(task.root), kind: "risolto", text: "[risolto] corpo accettato dal server vero", step: "backend" }]);
  await memory.flush(task);
  const post = calls.slice(at).find((c) => c.url.endsWith("/document"));
  assert.deepEqual(Object.keys(post.body).sort(), ["content", "metadata"], "niente `text`: il server vero lo rifiuta");
  assert.equal(post.body.content, "[risolto] corpo accettato dal server vero");
  assert.equal(docs.length - before, 1);
  assert.equal(task.memory.queue.length, 0, "la coda si svuota");
  assert.equal(task.memory.written.length, 1);
  assert.match(task.memory.written[0].id, /^d\d+$/, "salvato solo con l'id del servizio");
});

test("guasto: voce in coda, un onError per tentativo sanzionato, traffico fermo a 3", async () => {
  const task = newTask();
  const reasons = [];
  refuseWrites = 99;
  const r = memory.remember(task, [{ ns: memory.projectSpace(task.root), kind: "fallito", text: "[fallito] guasto da registrare", step: "backend" }], { onError: (m) => reasons.push(m) });
  assert.equal(r.written, 1);
  await memory.flush(task);
  assert.equal(task.memory.written.length, 0, "rifiutata: non è scritta");
  assert.equal(task.memory.queue.length, 1, "resta in coda");
  assert.equal(task.memory.queue[0].attempts, 1);
  assert.equal(reasons.length, 1, "una riga di registro per tentativo fallito");
  assert.match(reasons[0], /^POST \/ns\/[a-z0-9_-]+\/document → HTTP 500$/);
  assert.equal(reasons[0].includes("guasto da registrare"), false, "mai il testo del ricordo");
  await memory.flush(task, { onError: (m) => reasons.push(m) });
  await memory.flush(task, { onError: (m) => reasons.push(m) });
  assert.equal(task.memory.queue[0].attempts, 3);
  assert.equal(task.memory.queue[0].status, "failed");
  assert.equal(reasons.length, 3);
  // Al limite non si ritenta da sola: nessun altro tentativo, nessun'altra riga.
  await memory.flush(task);
  assert.equal(task.memory.queue[0].attempts, 3);
  assert.equal(reasons.length, 3);
  refuseWrites = 0;
});

test("recover: ricostruisce i testi dagli eventi, gli altri restano non recuperabili", async () => {
  const task = newTask({
    design: { choice: { library: "react" } },
    playbook: { steps: [{ id: "plan", allowSkip: true, role: "backend" }, { id: "backend", role: "backend" }, { id: "qa", role: "qa" }] },
    steps: { plan: { paths: ["src/", "test/"] }, backend: { paths: ["src/"], advisorModels: ["advisor"] }, qa: { round: 0, feedback: [] } },
    history: [
      { type: "deliver", step: "backend", kind: "review", role: "reviewer", verdict: "changes_requested", summary: "manca il caso limite" },
      { type: "deliver", step: "qa", kind: "gate", role: "qa", verdict: "failed", summary: "difetti", defects: [{ step: "backend", text: "404 sul caso limite" }] },
      { type: "deliver", step: "backend", kind: "work", role: "backend", verdict: "done", summary: "fatto" },
      { type: "merge", step: "merge" },
    ],
    consults: [{ step: "backend", role: "backend", reason: "bocciato due volte", advice: "usa una mappa", ok: true }],
    approvals: [{ command: "yano approve t30", ok: true }],
  });
  const plan = memory.entries.plan(task, { id: "plan", paths: ["src/", "test/"] })[0];
  const review = memory.entries.reviewFailed(task, { step: "backend", role: "backend", summary: "manca il caso limite" })[0];
  const consult = memory.entries.consult(task, { step: "backend", role: "backend", reason: "bocciato due volte", advice: "usa una mappa" })[0];
  const decision = memory.entries.decision(task, { what: "autorizzato", text: "yano approve t30" })[0];
  const norm = (e) => ({ ...e, text: e.text.replace(/\s+/g, " ").trim() });
  task.memory.written = [plan, review, consult, decision].map((e) => ({ ns: e.ns, id: null, hash: memory.hashKey(norm(e)), kind: e.kind, at: "2024-01-01T00:00:00.000Z" }));
  task.memory.written.push({ ns: "progetto_app", id: null, hash: "0123456789abcdef", kind: "fallito", at: "2024-01-01T00:00:00.000Z" });
  const r = memory.recover(task);
  assert.equal(task.memory.written.length, 0, "le voci senza id non sono salvate");
  assert.equal(r.recovered, 4, "il piano e gli eventi conservati si ricostruiscono");
  assert.equal(r.unrecoverable, 1, "uno senza sorgente certa");
  const bad = task.memory.queue.find((q) => q.hash === "0123456789abcdef");
  assert.equal(bad.status, "failed");
  assert.equal(bad.error, "testo non recuperabile");
  assert.ok(task.memory.queue.filter((q) => q.status === "pending").every((q) => typeof q.text === "string" && q.text.length >= 8), "nessun testo inventato");
  // Riscritte davvero, poi salvate.
  await memory.flush(task);
  assert.equal(task.memory.written.length, 4);
  assert.ok(task.memory.written.every((w) => w.id));
  assert.equal(task.memory.queue.length, 1, "la non recuperabile resta, e non si ritenta");
});

test("index: salvato, in attesa e fallito, letti dalla coda e dai salvati", () => {
  const dir = path.join(process.env.YANO_HOME, "tasks");
  fs.mkdirSync(dir, { recursive: true });
  const task = newTask({ id: "tidx", memory: { enabled: true, written: [{ ns: "progetto_app", id: "d9", hash: "h9", kind: "risolto", at: "2024-03-01T00:00:00.000Z" }], queue: [
    { ns: "progetto_app", hash: "h1", kind: "fallito", at: "2024-02-01T00:00:00.000Z", text: "[fallito] in attesa", attempts: 1, status: "pending", error: "POST /ns/progetto_app/document → HTTP 500" },
    { ns: "ruolo_dev_backend", hash: "h2", kind: "consulenza", at: "2024-01-01T00:00:00.000Z", text: "non recuperabile", attempts: 3, status: "failed", error: "testo non recuperabile" },
  ], deleted: [] } });
  fs.writeFileSync(path.join(dir, "tidx.json"), JSON.stringify(task));
  const rows = memory.index({ taskId: "tidx", limit: 10 });
  assert.deepEqual(rows.map((r) => r.status), ["salvato", "pending", "failed"]);
  assert.equal(rows[0].id, "d9");
  assert.equal(rows[1].error, "POST /ns/progetto_app/document → HTTP 500");
  // health conta i non salvati: letti dalla HOME a runtime.
  const u = memory.unsaved();
  assert.equal(u.count, 2);
  assert.equal(u.last.ns, "ruolo_dev_backend");
});

test("remove: solo DELETE /v3/documents/<id>, la rotta per namespace non esiste", async () => {
  docs.push({ id: "drm", ns: "progetto_app", content: "da cancellare" });
  const ok = await memory.remove({ ns: "progetto_app", id: "drm" });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(docs.some((d) => d.id === "drm"), false);
  assert.ok(calls.some((c) => c.url === "/v3/documents/drm"), "la rotta giusta");
  const missing = await memory.remove({ ns: "progetto_app", id: "non-esiste" });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /^DELETE \/v3\/documents\/non-esiste → HTTP 404$/);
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
  await memory.flush(task);
  const written = docs.slice(before);
  assert.equal(written.length, 1);
  assert.equal(written[0].content.includes(shapes[0]), false);
  assert.match(written[0].content, /chiave \*\*\*/);
});

test("filtro: AWS, Slack e chiavi private non finiscono in memoria in chiaro", async () => {
  // Formati finti, costruiti a pezzi: nessuna credenziale vera nei sorgenti.
  const aws = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
  const slack = ["xoxb", "1234567890", "abcdefghijkl"].join("-");
  const begin = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
  const end = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
  const pem = `${begin}\nMIIEpAIBAAKCAQEAfinta\n${end}`;
  for (const s of [aws, slack, begin]) assert.equal(secretLike(s), true, `forma non riconosciuta: ${s.slice(0, 12)}…`);
  const task = newTask();
  const before = docs.length;
  memory.remember(task, [
    { ns: memory.projectSpace(task.root), kind: "fallito", text: `[fallito] deploy con ${aws}`, step: "backend" },
    { ns: memory.projectSpace(task.root), kind: "fallito", text: `[fallito] slack ${slack}`, step: "backend" },
    { ns: memory.projectSpace(task.root), kind: "risolto", text: `[risolto] la chiave ${pem}`, step: "backend" },
  ]);
  await memory.flush(task);
  const written = JSON.stringify(docs.slice(before));
  assert.equal(docs.length - before, 3);
  for (const s of [aws, slack, "MIIEpAIBAAKCAQEAfinta", begin]) assert.equal(written.includes(s), false, `segreto in chiaro in memoria: ${s.slice(0, 12)}…`);
  assert.match(written, /\*\*\*/);
});

test("ambiente dell'agente: gateway col token del team, oppure spento in modo esplicito", () => {
  const on = memory.agentEnv({ token: "tok-dev", port: 7046 });
  assert.deepEqual(on, { YANO_MEMORY_URL: "http://127.0.0.1:7046/memory", YANO_TEAM_TOKEN: "tok-dev" });
  // Senza token non si dichiara né acceso né spento: niente URL, e l'errore esplicito arriva
  // dalla ricerca. Un `YANO_MEMORY=off` qui nasconderebbe lo strumento all'agente.
  assert.deepEqual(memory.agentEnv({ token: null, port: 7046 }), {});
  // Il motivo si scrive una volta sola, e solo quando il token manca.
  assert.match(memory.agentWarning("dev"), /nessun token per il team dev: l'agente parte senza memoria/);
  assert.match(memory.agentWarning("dev", "file illeggibile"), /\(file illeggibile\)/);
});

test("YANO_AGENT ereditato senza incarico: è il motore, la chiave resta disponibile", async () => {
  const task = newTask();
  const before = paths.length;
  // YANO_AGENT senza YANO_TASK_ID (né token): non è un agente al lavoro, è il motore che ha
  // ereditato la variabile. Deve poter chiamare come sempre, senza blocchi.
  process.env.YANO_AGENT = "t30.backend";
  delete process.env.YANO_TEAM_TOKEN;
  delete process.env.YANO_TASK_ID;
  try {
    const r = await memory.search("utente", "x");
    assert.equal(r.ok, true, r.error);
    assert.ok(paths.length > before, "la richiesta è partita");
  } finally {
    delete process.env.YANO_AGENT;
  }
});

test("spazi dello strumento: ci sono anche senza URL, spariscono solo con la memoria spenta", () => {
  const spaces = ["ruolo_dev_backend", "progetto_app", "utente"];
  // Token mancante: nessun YANO_MEMORY_URL, ma lo strumento deve esistere e rispondere con l'errore.
  assert.deepEqual(memory.toolSpaces(spaces, {}), spaces);
  assert.deepEqual(memory.toolSpaces(spaces, { YANO_MEMORY: "on" }), spaces);
  // Solo lo spegnimento esplicito lo toglie: `null`, non una lista vuota (che sembrerebbe «niente tool»).
  assert.equal(memory.toolSpaces(spaces, { YANO_MEMORY: "off" }), null);
  // Elenco vuoto (incarico vecchio senza YANO_MEMORY_SPACES): il tool c'è e rifiuta ogni namespace.
  assert.deepEqual(memory.toolSpaces([], {}), []);
  assert.deepEqual(memory.toolSpaces(undefined, {}), []);
});

test("token del team: si legge una volta, un errore non si memorizza", () => {
  let reads = 0;
  const get = memory.tokenMemo((team) => {
    reads += 1;
    return team === "rotto" ? { token: null, error: "secrets.json illeggibile" } : { token: `tok-${team}` };
  });
  assert.deepEqual(get("dev"), { token: "tok-dev" });
  assert.deepEqual(get("dev"), { token: "tok-dev" });
  assert.equal(reads, 1, "la seconda volta non si rilegge");
  assert.deepEqual(get("qa"), { token: "tok-qa" });
  assert.equal(reads, 2, "un altro team è un'altra lettura");
  assert.deepEqual(get("rotto"), { token: null, error: "secrets.json illeggibile" });
  assert.deepEqual(get("rotto"), { token: null, error: "secrets.json illeggibile" });
  assert.equal(reads, 4, "un errore non si tiene in cache: si riprova");
});

test("token del team: la cache si azzera alla rotazione (clear e sigillo del file)", () => {
  let reads = 0;
  let stamp = "1";
  const get = memory.tokenMemo(
    (team) => (reads += 1, { token: `tok-${team}-${reads}` }),
    () => stamp,
  );
  assert.deepEqual(get("dev"), { token: "tok-dev-1" });
  assert.deepEqual(get("dev"), { token: "tok-dev-1" });
  assert.equal(reads, 1);
  // `yano vault token --rotate` riscrive secrets.json: cambia il sigillo e si rilegge.
  stamp = "2";
  assert.deepEqual(get("dev"), { token: "tok-dev-2" });
  assert.equal(reads, 2, "dopo la rotazione il vecchio token non resta in cache");
  // clear esplicito: chi ruota dentro lo stesso processo non deve aspettare il sigillo.
  get.clear("dev");
  assert.deepEqual(get("dev"), { token: "tok-dev-3" });
  assert.equal(reads, 3);
  get.clear();
  get("qa");
  get("dev");
  assert.equal(reads, 5, "clear() senza argomento azzera tutti i team");
});

test("finestra del sigillo: 2 s dichiarati, e senza finestra si controlla sempre", () => {
  // Il valore è parte del contratto: si può allungare, ma va cambiato qui e nel documento.
  assert.equal(memory.TOKEN_RECHECK_MS, 2000);
  let stamps = 0;
  const every = memory.tokenMemo((team) => ({ token: `tok-${team}` }), () => (stamps += 1, "s"));
  every("dev");
  every("dev");
  assert.equal(stamps, 2, "senza intervalMs il sigillo si controlla a ogni lettura");
});

test("finestra del sigillo: jitter, così i team non ricontrollano tutti insieme", () => {
  const run = (r, at) => {
    let now = 0;
    let stamps = 0;
    const get = memory.tokenMemo((team) => ({ token: team }), () => (stamps += 1, "s"), { intervalMs: 2000, now: () => now, random: () => r });
    get("dev");
    now = at;
    get("dev");
    return stamps;
  };
  // random 0 → finestra corta (metà), random 1 → finestra piena: altrimenti tutti rileggerebbero insieme.
  assert.equal(run(0, 1499), 2, "finestra corta: dopo 1,5 s si ricontrolla");
  assert.equal(run(1, 1499), 1, "finestra piena: a 1,5 s non ancora");
  assert.equal(run(1, 2000), 2, "alla fine della finestra piena si ricontrolla");
});

test("token del team: il sigillo non si controlla a ogni lettura", () => {
  let reads = 0;
  let stamps = 0;
  let now = 0;
  const get = memory.tokenMemo(
    (team) => (reads += 1, { token: `tok-${team}` }),
    () => (stamps += 1, "sigillo-1"),
    { intervalMs: 2000, now: () => now },
  );
  get("dev");
  get("dev");
  get("qa");
  assert.equal(reads, 2, "un token per team");
  assert.equal(stamps, 1, "dentro la finestra non si rifà stat di secrets.json");
  now = 2500;
  get("dev");
  assert.equal(stamps, 2, "passata la finestra il sigillo si ricontrolla");
  assert.equal(reads, 2, "sigillo invariato: il token resta quello");
  // clear() obbliga il controllo subito, senza aspettare la finestra.
  get.clear("dev");
  get("dev");
  assert.equal(stamps, 3);
});

test("la ricerca dell'agente con elenco vuoto rifiuta con un motivo, non sparisce", () => {
  // Nessuno spazio in questo incarico: lo strumento c'è (toolSpaces → []) e la richiesta è rifiutata.
  assert.deepEqual(memory.toolSpaces([], {}), []);
  const none = memory.toolQuery([], "ruolo_dev_backend");
  assert.match(none.error, /namespace non consentito: ruolo_dev_backend \(ammessi: nessuno\)/);
  assert.equal(none.ns, undefined);
  // Anche senza namespace esplicito non si inventa niente.
  assert.match(memory.toolQuery([], undefined).error, /\(ammessi: nessuno\)/);
  // Con gli spazi: il primo è il predefinito, e un namespace fuori elenco è rifiutato.
  const spaces = ["ruolo_dev_backend", "progetto_app", "utente"];
  assert.deepEqual(memory.toolQuery(spaces), { ns: "ruolo_dev_backend" });
  assert.deepEqual(memory.toolQuery(spaces, "utente"), { ns: "utente" });
  assert.match(memory.toolQuery(spaces, "ruolo_altro_qa").error, /ammessi: ruolo_dev_backend, progetto_app, utente/);
});

test("YANO_MEMORY=off allinea anche i task già creati: la misura non dice «con memoria»", () => {
  const task = newTask();
  const other = newTask({ id: "t31", memory: { enabled: false, written: [], deleted: [] } });
  const legacy = newTask({ id: "t32", memory: undefined });
  assert.deepEqual(memory.alignMemory([task, other, legacy], true), [], "acceso: nessuna modifica");
  assert.equal(task.memory.enabled, true);
  assert.deepEqual(memory.alignMemory([task, other, legacy], false), ["t30"]);
  assert.equal(task.memory.enabled, false);
  assert.equal(other.memory.enabled, false);
  assert.equal(legacy.memory, undefined, "un task senza il campo resta com'era");
});

test("agente al lavoro senza token: errore esplicito, nessuna richiesta senza credenziale", async () => {
  const before = paths.length;
  process.env.YANO_AGENT = "t30.backend";
  process.env.YANO_TASK_ID = "t30";
  delete process.env.YANO_TEAM_TOKEN;
  try {
    const r = await memory.search("utente", "x");
    assert.equal(r.ok, false);
    assert.match(r.error, /token del team/);
    assert.equal(paths.length, before, "non si prova nemmeno: 401 silenzioso no");
    assert.match((await memory.ping()).detail, /token del team/);
  } finally {
    delete process.env.YANO_AGENT;
  }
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
  // Un motivo diverso (token del team mancante) si legge nel brief: l'agente non deve scoprirlo dal tool.
  assert.deepEqual(memory.section({ unavailable: true, reason: "manca il token del team" }), ["# Memoria degli agenti: non disponibile (manca il token del team). Prosegui con il codice."]);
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
  // Porta chiusa davvero: connessione rifiutata subito, nessuna eccezione.
  const free = http.createServer(() => {});
  await new Promise((r) => free.listen(0, "127.0.0.1", r));
  const dead = free.address().port;
  free.closeAllConnections();
  await new Promise((r) => free.close(r));
  process.env.YANO_MEMORY_URL = `http://127.0.0.1:${dead}`;
  const started = Date.now();
  const s = await memory.search("utente", "qualsiasi", { timeoutMs: 1000 });
  assert.equal(s.ok, false);
  assert.equal(s.items.length, 0);
  const task = newTask();
  assert.doesNotThrow(() => memory.remember(task, memory.entries.merged(task, { summary: "fatto" })));
  await memory.flush(task);
  // Il servizio fermo non fa «scritto»: la voce resta in coda con il motivo.
  assert.equal(task.memory.written.length, 0);
  assert.equal(task.memory.queue.length, 1);
  assert.match(task.memory.queue[0].error, /^POST \/ns\/[a-z0-9_-]+\/document → rete: ECONNREFUSED$/);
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

// `yano queue list`: solo le voci non concluse, `--all` per tutte. Broker aedes finto su 127.0.0.1:3100.
// YANO_HOME temporaneo: mai ~/.yano vero.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const PORT = 3100;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-queue-list-"));
// Prima di ogni import di src/: config.mjs legge YANO_HOME e YANO_BROKER una volta sola.
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_BROKER = `mqtt://127.0.0.1:${PORT}`;
fs.mkdirSync(process.env.YANO_HOME, { recursive: true });

// Broker vero e motore finto: il motore risponde all'op `queue` con il payload del test corrente.
const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

const queue = await import("../src/queue.mjs");
const { connect, T } = await import("../src/bus.mjs");
let payload = null;
const engineClient = connect({ reconnectPeriod: 0 });
await new Promise((r) => engineClient.once("connect", r));
await engineClient.subscribeAsync(T.engine, { qos: 1 });
engineClient.on("message", (topic, raw) => {
  if (topic !== T.engine) return;
  const msg = JSON.parse(raw);
  engineClient.send(T.reply(msg.reqId), { ok: true, data: payload });
});
after(async () => {
  engineClient.end(true);
  await new Promise((r) => server.close(r));
  aedes.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const yano = (...args) => run(process.execPath, ["bin/yano.mjs", ...args], { cwd: path.join(import.meta.dirname, ".."), env: process.env });
const list = (items, extra = {}) => (payload = { max: 2, items, update: null, blocked: null, ...extra });
const doneLine = (n) => `${n} concluse: yano queue list --all`;
// La stampa non deve mai scrivere sulla coda: si confronta il file prima e dopo.
const queueFile = path.join(process.env.YANO_HOME, "queue.json");
const snap = () => (fs.existsSync(queueFile) ? fs.readFileSync(queueFile, "utf8") : null);

const base = { project: "/tmp/app", title: "le note non si salvano", team: "dev", playbook: "feature", taskId: "t2" };
const item = (id, status, extra = {}) => ({ ...base, id, status, reason: null, after: [], ...extra });

test("listing nasconde le concluse e tiene tutti gli stati aperti", () => {
  const items = [
    item("q1", "pending"),
    item("q2", "starting"),
    item("q3", "started"),
    item("q4", "waiting_user"),
    item("q5", "waiting_after", { after: ["q1"] }),
    item("q6", "stopped"),
    item("q7", "done"),
  ];
  const { lines, concluded } = queue.listing(items);
  assert.equal(concluded, 1);
  assert.deepEqual(lines.map((l) => l.split(/\s+/)[0]), ["q1", "q2", "q3", "q4", "q5", "q6"]);
});

test("listing con all restituisce tutte le voci, stesso conteggio", () => {
  const items = [item("q1", "pending"), item("q2", "done"), item("q3", "done")];
  const { lines, concluded } = queue.listing(items, { all: true });
  assert.equal(concluded, 2);
  assert.equal(lines.length, 3);
});

test("uno stato futuro si vede senza --all", () => {
  const { lines } = queue.listing([item("q1", "to_verify")]);
  assert.equal(lines.length, 1);
});

test("riga: id, stato, titolo prima di percorso e dettagli", () => {
  const [row] = queue.listing([item("q1", "waiting", { waiting: { reason: "progetto occupato", by: "t1" } })]).lines;
  assert.ok(row.startsWith("q1   "), row);
  assert.ok(/^q1\s+waiting\s+le note non si salvano — \/tmp\/app \(dev\/feature, t2\)/.test(row), row);
  assert.ok(row.endsWith("— fermo: progetto occupato da t1"), row);

  const cases = [
    [item("q2", "waiting", { waiting: { reason: "dichiarazione mancante", by: "t3" } }), "fermo: t3 non ha ancora chiuso il piano (dichiarazione mancante)"],
    [item("q3", "waiting", { waiting: { reason: "sovrapposizione", by: "t4", paths: ["a.js", "b.js"] } }), "fermo: sovrapposizione con t4 (a.js, b.js)"],
    [item("q4", "waiting_after", { after: ["q1"] }), "dopo q1"],
    [item("q5", "waiting_user"), "aspetta te"],
    [item("q6", "stopped", { reason: "task t6 annullato" }), "task t6 annullato"],
  ];
  for (const [it, detail] of cases) assert.ok(queue.listing([it]).lines[0].endsWith(`— ${detail}`), queue.listing([it]).lines[0]);
});

test("queue list mostra le non concluse e la riga finale", async () => {
  list([item("q1", "pending"), item("q2", "started"), item("q3", "done")]);
  const before = snap();
  const { stdout } = await yano("queue", "list");
  assert.equal(snap(), before, "la stampa non tocca queue.json");
  assert.ok(stdout.includes("q1   pending"), stdout);
  assert.ok(stdout.includes("q2   started"), stdout);
  assert.ok(!stdout.includes("q3 "), stdout);
  assert.ok(stdout.trimEnd().endsWith(doneLine(1)), stdout);
});

test("queue list --all e queue --all mostrano tutto senza riga finale", async () => {
  list([item("q1", "pending"), item("q3", "done"), item("q4", "done")]);
  for (const args of [["queue", "list", "--all"], ["queue", "--all"]]) {
    const { stdout } = await yano(...args);
    assert.ok(stdout.includes("q3   done"), stdout);
    assert.ok(stdout.includes("q4   done"), stdout);
    assert.ok(!stdout.includes("concluse:"), stdout);
  }
});

test("coda vuota e coda di sole concluse", async () => {
  list([]);
  assert.ok((await yano("queue", "list")).stdout.includes("la coda è vuota"));
  list([item("q1", "done")]);
  const { stdout } = await yano("queue", "list");
  assert.ok(!stdout.includes("la coda è vuota"), stdout);
  assert.ok(stdout.trimEnd().endsWith(doneLine(1)), stdout);
});

test("intestazioni esistenti restano, motivo del fermo intero", async () => {
  const reason = "llmproxy non risponde (HTTP 503)\nseconda riga del motivo";
  list([item("q1", "pending")], { update: { phase: "tests_failed", reason: "suite rossa" }, blocked: { reason } });
  const { stdout } = await yano("queue", "list");
  assert.ok(stdout.includes("massimo 2 task alla volta"), stdout);
  assert.ok(stdout.includes("aggiornamento di yano: tests_failed — suite rossa"), stdout);
  assert.ok(stdout.includes(`coda ferma: ${reason}`), stdout);
});

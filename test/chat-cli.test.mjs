// `yano chat send/read`: CLI vero, broker aedes finto e motore finto.
// YANO_HOME temporaneo: mai ~/.yano vero.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = path.join(import.meta.dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-chat-cli-"));
process.env.YANO_HOME = path.join(tmp, "home");
delete process.env.YANO_TOPICS;
fs.mkdirSync(process.env.YANO_HOME, { recursive: true });

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { connect, T } = await import("../src/bus.mjs");
const engineClient = connect({ reconnectPeriod: 0 });
await new Promise((r) => engineClient.once("connect", r));
await engineClient.subscribeAsync(T.engine, { qos: 1 });
let seen = [];
let respond = () => ({ ok: true, data: null });
engineClient.on("message", (topic, raw) => {
  if (topic !== T.engine) return;
  const msg = JSON.parse(raw);
  seen.push(msg);
  engineClient.send(T.reply(msg.reqId), respond(msg));
});
after(async () => {
  engineClient.end(true);
  await new Promise((r) => server.close(r));
  aedes.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  seen = [];
  respond = () => ({ ok: true, data: null });
});

const chat = (...args) => run(process.execPath, ["bin/yano.mjs", "chat", ...args], { cwd: root, env: process.env, timeout: 15_000 });
const chatFails = (...args) => chat(...args).then(
  () => { throw new Error("doveva fallire"); },
  (err) => err,
);

test("chat: argomenti non validi rifiutati prima di parlare col motore", async () => {
  const cases = [
    [],
    ["boh"],
    ["send"],
    ["send", "   "],
    ["send", "ciao", "--boh"],
    ["read", "extra"],
    ["read", "--after", "-1"],
    ["read", "--after", "1.5"],
    ["read", "--wait", "-1"],
    ["read", "--wait", "x"],
  ];
  for (const args of cases) {
    const err = await chatFails(...args);
    assert.equal(err.code, 1, `doveva uscire 1: ${args.join(" ")}`);
    assert.match(err.stderr, /yano: usage: /, args.join(" "));
  }
  assert.equal(seen.length, 0, "nessun messaggio al motore");
});

test("chat send: usa op request e stampa la risposta JSON", async () => {
  respond = () => ({ ok: true, data: { sent: true, after: 4, hint: "leggi con after" } });
  const { stdout } = await chat("send", "ciao dallo studio");
  assert.deepEqual(JSON.parse(stdout), { sent: true, after: 4, hint: "leggi con after" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].op, "request");
  assert.equal(seen[0].text, "ciao dallo studio");
});

test("chat read: formato umano, --json, vuoto e attesa", async () => {
  const messages = [
    { seq: 3, at: "2026-01-02T03:04:05.000Z", text: "prima" },
    { seq: 4, at: "2026-01-02T03:04:06.000Z", text: "seconda" },
  ];
  respond = () => ({ ok: true, data: messages });
  const human = await chat("read", "--after", "2");
  assert.equal(human.stdout, "#3 2026-01-02T03:04:05.000Z\nprima\n\n#4 2026-01-02T03:04:06.000Z\nseconda\n");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].op, "replies");
  assert.equal(seen[0].after, 2);
  assert.equal(seen[0].wait, 0);

  seen = [];
  const json = await chat("read", "--json", "--wait", "90");
  assert.deepEqual(JSON.parse(json.stdout), messages);
  assert.equal(seen[0].wait, 60, "wait oltre 60 resta a 60");

  respond = () => ({ ok: true, data: [] });
  const empty = await chat("read");
  assert.equal(empty.stdout, "");
});

test("chat: errore del motore su stderr ed exit 1", async () => {
  respond = () => ({ ok: false, error: "l'orchestratore non è collegato, riprova tra poco" });
  const err = await chatFails("send", "ci sono?");
  assert.equal(err.code, 1);
  assert.match(err.stderr, /orchestratore non è collegato/);
});

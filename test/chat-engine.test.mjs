// Operazioni motore `request` e `replies`: MQTT e motore veri, oracolo/orchestratore finti.
// YANO_HOME temporaneo con outbox.json già presente: mai ~/.yano vero.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-chat-engine-"));
process.env.YANO_HOME = path.join(tmp, "home");
delete process.env.YANO_TOPICS;
process.env.YANO_WORK = path.join(tmp, "work");
fs.mkdirSync(process.env.YANO_HOME, { recursive: true });
const seeded = { seq: 1, at: "2026-01-01T00:00:00.000Z", text: "messaggio già presente", extra: "da ignorare" };
fs.writeFileSync(path.join(process.env.YANO_HOME, "outbox.json"), JSON.stringify([seeded]));

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.mjs");
const { connect, request, T, teamTopics } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");

const fakeHerdr = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: () => ({ tab: "w:1" }), closeTab: () => {}, alert: () => {}, ensureWorkspaces: () => {}, panes: () => [] };
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
const daemon = startDaemon({
  tests: { sandbox: false }, boxed: () => false, herdr: fakeHerdr, health,
  deliver: async () => {}, log: () => {}, graceMs: 0, tickMs: 0,
  watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 0, maxRestarts: 0 },
});

const clients = [];
const newClient = async () => {
  const c = connect({ reconnectPeriod: 0 });
  clients.push(c);
  await new Promise((r) => c.once("connect", r));
  return c;
};
const client = await newClient();
const orch = await newClient();
const inbox = [];
await orch.subscribeAsync(T.inbox("orchestrator"), { qos: 1 });
orch.on("message", (topic, raw) => {
  if (topic === T.inbox("orchestrator")) inbox.push(JSON.parse(raw));
});
await new Promise((r) => setTimeout(r, 100));

const call = async (msg) => request(client, { ...msg }, 10_000);
const fails = async (msg, re) => {
  const r = await call(msg);
  assert.equal(r.ok, false, `doveva fallire: ${JSON.stringify(msg)}`);
  assert.match(r.error, re);
  return r.error;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const latestSeq = async () => (await call({ op: "replies", after: 0 })).data.at(-1).seq;
const setOrchestrator = async (online) => {
  await client.send(T.presence("orchestrator"), { online });
  await sleep(150);
};
await setOrchestrator(true);

after(async () => {
  await daemon.stop();
  for (const c of clients) c.end(true);
  await new Promise((r) => server.close(r));
  aedes.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("replies legge l'outbox esistente e request parla all'orchestratore come studio", async () => {
  const existing = await call({ op: "replies", after: 0 });
  assert.equal(existing.ok, true);
  assert.deepEqual(existing.data, [{ seq: 1, at: seeded.at, text: seeded.text }]);
  assert.deepEqual(Object.keys(existing.data[0]).sort(), ["at", "seq", "text"]);

  const r = await call({ op: "request", text: "ciao orchestratore" });
  assert.equal(r.ok, true);
  assert.equal(r.data.sent, true);
  assert.equal(r.data.after, 1);
  assert.match(r.data.hint, /after/);
  for (let i = 0; i < 40 && !inbox.length; i++) await sleep(25);
  assert.deepEqual(inbox.at(-1), { type: "external", from: "studio", text: "ciao orchestratore" });

  const said = await call({ op: "said", text: "risposta dell'orchestratore" });
  assert.equal(said.ok, true);
  assert.equal(said.data.seq, 2);
  const got = await call({ op: "replies", after: 1 });
  assert.equal(got.ok, true);
  assert.equal(got.data.length, 1);
  assert.equal(got.data[0].seq, 2);
  assert.equal(got.data[0].text, "risposta dell'orchestratore");
  assert.ok(!Number.isNaN(Date.parse(got.data[0].at)));
  assert.deepEqual(Object.keys(got.data[0]).sort(), ["at", "seq", "text"]);
  assert.ok(JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, "outbox.json"), "utf8")).some((m) => m.seq === 2));
});

test("request: vuoto/assente rifiutato, testo tagliato a 20.000, orchestra assente", async () => {
  await fails({ op: "request" }, /messaggio vuoto/);
  await fails({ op: "request", text: "" }, /messaggio vuoto/);
  await fails({ op: "request", text: "   " }, /messaggio vuoto/);

  const long = "b".repeat(20_005);
  const r = await call({ op: "request", text: long });
  assert.equal(r.ok, true);
  for (let i = 0; i < 40 && inbox.at(-1)?.text !== "b".repeat(20_000); i++) await sleep(25);
  assert.equal(inbox.at(-1).text.length, 20_000);
  assert.equal(inbox.at(-1).from, "studio");

  await setOrchestrator(false);
  await fails({ op: "request", text: "ci sei?" }, /the orchestrator is not connected, try again shortly/);
  await setOrchestrator(true);
});

test("replies: valida after/wait e aspetta l'arrivo di un nuovo messaggio", async () => {
  await fails({ op: "replies", after: -1 }, /after/);
  await fails({ op: "replies", after: 1.5 }, /after/);
  await fails({ op: "replies", after: "2" }, /after/);
  await fails({ op: "replies", wait: -1 }, /wait/);
  await fails({ op: "replies", wait: "1" }, /wait/);
  await fails({ op: "replies", wait: null }, /wait/);

  const seq = await latestSeq();
  const pending = call({ op: "replies", after: seq, wait: 2 });
  await sleep(300);
  const t0 = Date.now();
  const req = await call({ op: "request", text: "ciao mentre aspetto" });
  assert.equal(req.ok, true);
  assert.ok(Date.now() - t0 < 1000, "request non resta in coda dietro replies");
  const said = await call({ op: "said", text: "arrivata dopo" });
  assert.equal(said.ok, true);
  const got = await pending;
  assert.equal(got.ok, true);
  assert.equal(got.data.length, 1);
  assert.equal(got.data[0].seq, said.data.seq);
  assert.equal(got.data[0].text, "arrivata dopo");

  // Oltre 60 secondi viene accettato (tetto lato motore) e torna col messaggio, senza aspettare il tetto.
  const seq2 = await latestSeq();
  const pending2 = call({ op: "replies", after: seq2, wait: 61 });
  await sleep(250);
  const said2 = await call({ op: "said", text: "oltre sessanta" });
  const got2 = await pending2;
  assert.equal(got2.ok, true);
  assert.equal(got2.data[0].text, "oltre sessanta");
  assert.equal(got2.data[0].seq, said2.data.seq);
});

test("un team non può eseguire request né replies", async () => {
  let n = 0;
  const teamCall = (msg) => new Promise((resolve, reject) => {
    const reqId = `team-chat-${++n}`;
    const topic = T.reply(reqId, teamTopics("dev"));
    const timer = setTimeout(async () => {
      client.off("message", on);
      await client.unsubscribeAsync(topic);
      reject(new Error("nessuna risposta dal team"));
    }, 5000);
    const on = (t, raw) => {
      if (t !== topic) return;
      clearTimeout(timer);
      client.off("message", on);
      client.unsubscribeAsync(topic).catch(() => {});
      resolve(JSON.parse(raw));
    };
    client.on("message", on);
    client.subscribeAsync(topic, { qos: 1 })
      .then(() => client.send(`${teamTopics("dev")}/engine/inbox`, { ...msg, reqId }))
      .catch((err) => { clearTimeout(timer); client.off("message", on); reject(err); });
  });

  for (const msg of [{ op: "request", text: "ciao" }, { op: "replies", after: 0, wait: 0 }]) {
    const r = await teamCall(msg);
    assert.equal(r.ok, false);
    assert.match(r.error, new RegExp(`team dev cannot run ${msg.op}`));
  }
});

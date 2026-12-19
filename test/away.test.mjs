// Richieste ricorrenti, avvisi quando sei assente, server MCP.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { createServer as createTcp } from "node:net";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-away-"));
process.env.YANO_HOME = path.join(tmp, "home");
// Stato e broker sono temporanei: l'ambiente del container non deve scegliere il topic del team.
delete process.env.YANO_TOPICS;
const mqttServer = createTcp();
await new Promise((r) => mqttServer.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${mqttServer.address().port}`;

const recurring = await import("../src/recurring.mjs");
const { createNotifier, isQuestion, parsePresence } = await import("../src/notify.mjs");
const mcp = await import("../src/mcp.mjs");

const at = (s) => new Date(s);

test("orari: HH:MM, cron, giorno del mese oppure della settimana", () => {
  assert.equal(recurring.normalize("09:30"), "30 9 * * *");
  assert.deepEqual(recurring.next("30 9 * * *", at("2026-11-28T10:00")), at("2026-11-29T09:30"));
  // 28/11/2026 è sabato: il lunedì successivo è il 30.
  assert.deepEqual(recurring.next("0 9 * * 1", at("2026-11-28T12:00")), at("2026-11-30T09:00"));
  assert.deepEqual(recurring.next("*/15 * * * *", at("2026-11-28T12:01")), at("2026-11-28T12:15"));
  assert.deepEqual(recurring.next("0 8 1 * 1", at("2026-11-30T09:00")), at("2026-12-01T08:00"));
  assert.deepEqual(recurring.next("0 0 * * 7", at("2026-11-28T00:00")), at("2026-11-29T00:00"));
  assert.equal(recurring.next("0 0 30 2 *", at("2026-11-28T00:00")), null);
  for (const bad of ["25:00", "ogni tanto", "* * * *", "61 * * * *", "*/0 * * * *"]) assert.throws(() => recurring.normalize(bad));
});

test("ricorrenti: aggiungi, scade una volta sola, modifica, sospendi, elimina", () => {
  const start = at("2026-11-28T08:00");
  const r = recurring.add("09:00", "controlla i backup", start);
  assert.equal(r.id, "r1");
  assert.equal(recurring.due(at("2026-11-28T08:59")).length, 0);
  // Mac spento per tre giorni: una sola esecuzione.
  const late = at("2026-12-01T10:00");
  assert.equal(recurring.due(late).length, 1);
  recurring.ran("r1", late);
  assert.equal(recurring.due(late).length, 0);
  recurring.edit("r1", { enabled: false });
  assert.equal(recurring.due(at("2027-01-01T10:00")).length, 0);
  recurring.runNow("r1");
  assert.equal(recurring.due().length, 1);
  recurring.ran("r1");
  // Riattivata il giorno dopo l'orario: non recupera il passato.
  recurring.edit("r1", { enabled: true, text: "nuovo testo" }, at("2026-12-05T10:00"));
  assert.equal(recurring.due(at("2026-12-05T10:01")).length, 0);
  assert.equal(recurring.list()[0].text, "nuovo testo");
  assert.equal(recurring.add("10:00", "altra").id, "r2");
  recurring.remove("r1");
  assert.deepEqual(recurring.list().map((x) => x.id), ["r2"]);
  assert.throws(() => recurring.remove("r9"), /sconosciuta/);
  recurring.remove("r2");
});

test("presenza dallo stato del Mac", () => {
  const hid = '"HIDIdleTime" = 400000000000';
  const unlocked = "<key>IOConsoleLocked</key>\n\t<false/>";
  assert.equal(parsePresence(hid, unlocked, 5).away, true);
  assert.equal(parsePresence('"HIDIdleTime" = 1000000000', unlocked, 5).away, false);
  assert.equal(parsePresence('"HIDIdleTime" = 0', "<key>IOConsoleLocked</key>\n\t<true/>", 5).away, true);
});

test("avvisi: solo da assente, non ripetuti, annullati se risolti", async () => {
  let away = false;
  let time = 0;
  const got = [];
  const n = createNotifier({ configured: () => true, away: () => away, deliver: async (t) => got.push(t), now: () => time, log: () => {} });
  await n.raise("question", "ok?");
  assert.equal(got.length, 0);
  away = true;
  await n.flush();
  assert.deepEqual(got, ["ok?"]);
  await n.raise("question", "ok?");
  assert.equal(got.length, 1);
  time += 31 * 60_000;
  await n.raise("question", "ok?");
  assert.equal(got.length, 2);
  away = false;
  await n.raise("service:x", "giù");
  n.clear("service:x");
  await n.raise("stuck:t1.a", "fermo");
  n.keepOnly("stuck:", new Set());
  assert.deepEqual(n.pending(), []);
  // Telegram giù: si riprova.
  let fail = true;
  const m = createNotifier({ configured: () => true, away: () => true, deliver: async (t) => { if (fail) throw new Error("rete"); got.push(t); }, log: () => {} });
  await m.raise("k", "uno");
  assert.deepEqual(m.pending(), ["k"]);
  fail = false;
  await m.flush();
  assert.deepEqual(m.pending(), []);
});

test("avvisi: Telegram giù, una riga sola e una alla ripresa", async () => {
  const logs = [];
  const got = [];
  let fail = true;
  let time = 0;
  const n = createNotifier({ configured: () => true, away: () => true, deliver: async (t) => { if (fail) throw new Error("Telegram sendMessage: timeout dopo 20s"); got.push(t); }, now: () => time, log: (l) => logs.push(l) });
  await n.raise("k", "uno");
  time += 60_000;
  await n.flush();
  // due tick falliti: una riga sola, avviso non perso
  assert.deepEqual(n.pending(), ["k"]);
  assert.equal(logs.filter((l) => l.includes("guasto (")).length, 1, logs.join("\n"));
  fail = false;
  await n.flush();
  assert.deepEqual(n.pending(), []);
  assert.deepEqual(got, ["uno"]);
  assert.equal(logs.filter((l) => l.includes("di nuovo raggiungibile dopo 60s")).length, 1, logs.join("\n"));
});

test("riconoscere una domanda", () => {
  assert.ok(isQuestion("Procedo con il merge?"));
  assert.ok(isQuestion("Va bene? Aspetto la tua risposta."));
  assert.ok(isQuestion("**Procedo?**"));
  assert.ok(!isQuestion("Fatto. Vedi https://x.it/a?b=1 e `a ?? b`."));
  assert.ok(!isQuestion("Task concluso."));
});

test("MCP: chiave obbligatoria, ambiti separati, niente browser", async () => {
  assert.equal(mcp.tailscaleAddress({ en0: [{ family: "IPv4", address: "192.168.1.2" }], utun: [{ family: "IPv4", address: "100.101.102.103" }] }), "100.101.102.103");
  assert.equal(mcp.tailscaleAddress({ en0: [{ family: "IPv4", address: "100.1.2.3" }] }), undefined);
  const mine = mcp.addKey("io");
  const dev = mcp.addKey("ci", "dev");
  assert.ok(!fs.readFileSync(mcp.configFile, "utf8").includes(mine));
  assert.equal(fs.statSync(mcp.configFile).mode & 0o777, 0o600);
  const calls = [];
  const api = {
    request: async (from, text) => (calls.push([from, text]), { sent: true }),
    replies: async () => [],
    status: async (id) => (id ? { id, team: id === "t1" ? "dev" : "altro" } : [{ id: "t1", team: "dev" }, { id: "t2", team: "altro" }]),
    cancel: async (id) => ({ id }),
    create: async (a) => a,
  };
  const server = createServer(mcp.handler(api, () => {}));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const rpc = async (route, key, method, params, headers = {}) => {
    const r = await fetch(url + route, { method: "POST", headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }), ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const call = async (route, key, name, args) => (await rpc(route, key, "tools/call", { name, arguments: args })).body.result;
  assert.equal((await rpc("/mcp", null, "tools/list")).status, 401);
  assert.equal((await rpc("/mcp", "yano_sbagliata", "tools/list")).status, 401);
  assert.equal((await rpc("/mcp", dev, "tools/list")).status, 403);
  assert.equal((await rpc("/mcp/team/dev", mine, "tools/list")).status, 403);
  assert.equal((await rpc("/mcp", mine, "tools/list", {}, { origin: "http://evil" })).status, 403);
  assert.deepEqual((await rpc("/mcp", mine, "tools/list")).body.result.tools.map((t) => t.name), ["send_request", "read_replies", "status", "cancel"]);
  await call("/mcp", mine, "send_request", { text: "ciao" });
  assert.deepEqual(calls, [["io", "ciao"]]);
  assert.deepEqual(JSON.parse((await call("/mcp/team/dev", dev, "status", {})).content[0].text), [{ id: "t1", team: "dev" }]);
  assert.equal((await call("/mcp/team/dev", dev, "cancel", { taskId: "t2" })).isError, true);
  assert.equal((await call("/mcp/team/dev", dev, "send_request", { text: "x" })).isError, true);
  assert.equal((await call("/mcp/team/dev", dev, "create_task", { project: "/etc", title: "x", description: "y" })).isError, true);
  mcp.removeKey("io");
  assert.equal((await rpc("/mcp", mine, "tools/list")).status, 401);
  server.close();
});

test("motore: la richiesta ricorrente arriva all'orchestratore e le domande diventano avvisi", { timeout: 30_000 }, async () => {
  const { Aedes } = await import("aedes");
  const aedes = await Aedes.createBroker();
  mqttServer.on("connection", aedes.handle);
  const { startDaemon } = await import("../src/daemon.mjs");
  const { connect, request, T } = await import("../src/bus.mjs");
  const got = [];
  const raised = [];
  const notifier = { raise: (k) => raised.push(k), clear: (k) => raised.push(`-${k}`), keepOnly: () => {}, flush: async () => {} };
  const health = { startBroker: async () => {} };
  const daemon = startDaemon({ tests: { sandbox: false }, herdr: {}, health, log: () => {}, tickMs: 0, notifier });
  const orch = connect();
  const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));
  await new Promise((r) => orch.once("connect", r));
  orch.on("message", (t, p) => t === T.inbox("orchestrator") && got.push(JSON.parse(p)));
  await orch.subscribeAsync(T.inbox("orchestrator"), { qos: 1 });
  await wait();
  const call = async (msg) => (await request(orch, msg, 5000)).data;
  const item = await call({ op: "recurring", action: "add", when: "09:00", text: "rapporto" });
  recurring.runNow(item.id);
  await daemon.schedule();
  assert.equal(recurring.list()[0].now, true, "senza orchestratore collegato resta in attesa");
  await orch.send(T.presence("orchestrator"), { online: true });
  await wait();
  await daemon.schedule();
  await wait();
  assert.deepEqual(got, [{ type: "recurring", id: item.id, text: "rapporto" }]);
  assert.equal(recurring.list()[0].now, undefined);
  const { after } = await daemon.external.request("io", "stato?");
  await call({ op: "said", text: "Tutto fermo. Procedo?" });
  await call({ op: "said", text: "Fatto." });
  await call({ op: "answered" });
  assert.deepEqual(raised, ["-question", "question", "-question"]);
  assert.deepEqual((await daemon.external.replies(after, 0)).map((m) => m.text), ["Tutto fermo. Procedo?", "Fatto."]);
  assert.equal(got.at(-1).type, "external");
  await daemon.stop();
  await orch.endAsync();
  aedes.close();
  mqttServer.close();
});

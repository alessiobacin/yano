// `whatsapp.step` nella catena del tick del motore (contratto t71, E/G): evento MQTT
// `whatsapp_limit`, macchina `limitWarn` none→pending→delivered, una voce per progetto per giro,
// un errore di un progetto non ferma gli altri. HOME temporanea, broker finto, nessun servizio vero.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";

// Nella suite `scrub-env` toglie le variabili YANO_*; qui il file si lancia anche da solo.
delete process.env.YANO_TOPICS;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-daemon-whatsapp-"));
process.env.YANO_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.YANO_HOME, { recursive: true, mode: 0o700 });

const { Aedes } = await import("aedes");
const aedes = await Aedes.createBroker();
const server = createServer(aedes.handle);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;

const wa = await import("../src/whatsapp.mjs");
const projectsApi = await import("../src/projects.mjs");
const { startDaemon } = await import("../src/daemon.mjs");
const { connect, T } = await import("../src/bus.mjs");
const real = await import("../src/herdr.mjs");

const EVO_SECRET = ["whatsapp", "finta", "evo"].join("-");
const EVO_TOKEN = ["sk", "finta", "evo"].join("-");
const secrets = { list: () => [{ name: EVO_SECRET, kind: "api" }], get: () => EVO_TOKEN };
const EVO_URL = "http://127.0.0.1:3100";

const configFile = path.join(process.env.YANO_HOME, "whatsapp", "config.json");
const writeProjects = (projects) => {
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, projects }));
};
const entry = (project, overrides = {}) => ({
  project, channel: "evolution", enabled: true, intervalSec: 1, dailyCap: 80, secret: EVO_SECRET,
  evolution: { baseUrl: EVO_URL, instance: "yano" }, cloud: null, ...overrides,
});
const makeProject = (name) => {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  projectsApi.add(dir);
  return dir;
};
const phone = "+393331234567";
const okEvolution = () => new Response(JSON.stringify({ key: { id: "prov-1" } }), { status: 200, headers: { "content-type": "application/json" } });

// Una voce approvata, pronta per l'invio.
async function queued(project, text) {
  await wa.consent(project, phone, { source: "modulo" }, { secrets });
  const { id } = await wa.enqueue(project, { to: phone, text }, { secrets });
  let telegram = "";
  await wa.approve(project, id, { by: "tizio" }, { deliver: async (t) => { telegram = t; } });
  const code = telegram.match(/codice ([A-Za-z0-9_-]{8,32}) per approvare/)?.[1];
  await wa.approve(project, id, { by: "tizio", code }, { secrets });
  return id;
}

const clockFrom = (iso) => {
  let ms = Date.parse(iso);
  return { now: () => ms, advance: (sec) => { ms += sec * 1000; } };
};

const herdr = {
  agentCommand: real.agentCommand,
  launchScript: real.launchScript,
  openTab: () => ({ tab: "w:1" }),
  closeTab: () => {},
  alert: () => {},
  panes: () => [],
  reportAgent: () => {},
};
const ok = async () => ({ name: "x", ok: true });
const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };

// Il broker si chiude alla fine: nessun timer appeso.
let daemon = null;
after(async () => {
  if (daemon) await daemon.stop();
  server.close();
});

test("il tick del motore chiama whatsapp.step con deliver, away, configured ed emit", async () => {
  writeProjects({});
  const delivered = [];
  const seen = [];
  daemon = startDaemon({
    tests: { sandbox: false }, boxed: () => false, herdr, health, log: () => {}, tickMs: 0,
    deliver: async () => {},
    whatsapp: { step: async (args) => { seen.push(args); } },
  });
  await daemon.whatsappTick();
  assert.equal(seen.length, 1);
  const args = seen[0];
  assert.equal(typeof args.now, "function");
  assert.equal(typeof args.fetch, "function");
  assert.equal(typeof args.deliver, "function", "la consegna dell'avviso è notify.send");
  assert.equal(typeof args.away, "function");
  assert.equal(typeof args.configured, "function");
  assert.equal(typeof args.emit, "function");
  assert.equal(typeof args.log, "function");
  assert.equal(delivered.length, 0);
});

test("evento MQTT whatsapp_limit con i campi di G e avviso none→pending→delivered", async () => {
  const project = makeProject("limite");
  writeProjects({ limite: entry(project, { dailyCap: 1 }) });
  const clock = clockFrom("2026-12-04T14:32:00");
  await queued(project, "uno");
  await queued(project, "due");
  const delivered = [];
  daemon = startDaemon({
    tests: { sandbox: false }, boxed: () => false, herdr, health, log: () => {}, tickMs: 0,
    deliver: async () => {},
    whatsapp: {
      step: (args) => wa.step({ ...args, secrets, now: clock.now, fetch: async () => okEvolution(), deliver: async (t) => delivered.push(t), away: () => true, configured: () => true }),
    },
  });
  // L'emit del motore pubblica solo a client connesso: si aspetta il broker.
  const deadlineConnect = Date.now() + 3000;
  while (!daemon.client.connected && Date.now() < deadlineConnect) await new Promise((r) => setTimeout(r, 20));
  assert.ok(daemon.client.connected, "motore connesso al broker finto");
  const client = connect();
  const events = [];
  await client.subscribeAsync(T.inbox("orchestrator"), { qos: 1 });
  client.on("message", (topic, payload) => {
    if (topic === T.inbox("orchestrator")) events.push(JSON.parse(payload));
  });
  await daemon.whatsappTick(); // w1 parte, il tetto si arma al giro dopo
  await daemon.whatsappTick();
  const deadline = Date.now() + 2000;
  while (events.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  const event = events.find((e) => e.event === "whatsapp_limit");
  assert.ok(event, "evento whatsapp_limit emesso");
  assert.deepEqual(
    { project: event.project, channel: event.channel, dailyCap: event.dailyCap, queued: event.queued, command: event.command, reason: event.reason },
    { project: "limite", channel: "evolution", dailyCap: 1, queued: 1, command: "yano whatsapp setup limite --channel cloud", reason: "tetto giornaliero raggiunto: passa al canale ufficiale" },
  );
  const q = wa.readQueue("limite", { now: clock.now });
  assert.equal(q.limitWarn.state, "delivered");
  assert.equal(delivered.length, 1);
  await client.endAsync();
});

test("una voce per giro, e un progetto guasto non ferma gli altri", async () => {
  const broken = makeProject("aa-guasto");
  const good = makeProject("bb-buono");
  writeProjects({
    "aa-guasto": entry(broken, { evolution: { baseUrl: "http://127.0.0.1:9", instance: "yano" } }),
    "bb-buono": entry(good),
  });
  const clock = clockFrom("2026-12-04T10:00:00");
  await queued(broken, "ko");
  await queued(good, "uno");
  await queued(good, "due");
  const fetch = async (url) => {
    if (String(url).includes("127.0.0.1:9/")) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    return okEvolution();
  };
  daemon = startDaemon({
    tests: { sandbox: false }, boxed: () => false, herdr, health, log: () => {}, tickMs: 0,
    deliver: async () => {},
    whatsapp: { step: (args) => wa.step({ ...args, secrets, now: clock.now, fetch, deliver: async () => {}, away: () => false, configured: () => false }) },
  });
  const results = await daemon.whatsappTick(); // una sola voce tentata in tutto il giro
  const brokenItem = wa.readQueue("aa-guasto", { now: clock.now }).items[0];
  assert.equal(brokenItem.status, "queued", "il 5xx/rete resta ritentabile");
  assert.equal(brokenItem.attempts, 1);
  assert.deepEqual(
    wa.readQueue("bb-buono", { now: clock.now }).items.map((i) => i.status),
    ["queued", "queued"],
    "la voce tentata chiude il giro: il progetto buono aspetta il giro dopo",
  );
  // Il retry del guasto e' differito: al giro dopo passa il progetto buono.
  clock.advance(1);
  await daemon.whatsappTick();
  assert.deepEqual(
    wa.readQueue("bb-buono", { now: clock.now }).items.map((i) => i.status),
    ["sent", "queued"],
    "il guasto non ferma gli altri: una voce per progetto per giro",
  );
  assert.ok(results.every((r) => !r.error));
});

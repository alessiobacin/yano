// WhatsApp (contratto t71): coda persistente, intervallo fisso, tetto, consenso/opt-out, adapter,
// avviso di tetto con consegna in proprio. HOME temporanea, orologio e fetch iniettati: nessun
// servizio vero, nessuna ~/.yano. Le chiavi finte si compongono a pezzi (la scansione le legge come
// segreti veri se scritte intere).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-whatsapp-"));
process.env.YANO_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.YANO_HOME, { recursive: true, mode: 0o700 });

const projectsApi = await import("../src/projects.mjs");
const wa = await import("../src/whatsapp.mjs");

const EVO_SECRET = ["whatsapp", "finta", "evo"].join("-");
const CLOUD_SECRET = ["whatsapp", "finta", "cloud"].join("-");
const EVO_TOKEN = ["sk", "finta", "evo"].join("-");
const CLOUD_TOKEN = ["sk", "finta", "cloud"].join("-");
const secrets = {
  list: () => [{ name: EVO_SECRET, kind: "api" }, { name: CLOUD_SECRET, kind: "api" }],
  get: (name) => (name === CLOUD_SECRET ? CLOUD_TOKEN : EVO_TOKEN),
};

const makeProject = (name) => {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  projectsApi.add(dir);
  return dir;
};

const clockFrom = (iso) => {
  let ms = Date.parse(iso);
  return { now: () => ms, advance: (sec) => { ms += sec * 1000; }, set: (next) => { ms = Date.parse(next); } };
};

const jsonResponse = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const okEvolution = () => jsonResponse({ key: { id: "prov-1" } });

// Un progetto già configurato, con un destinatario con consenso.
async function ready(name, { channel = "evolution", cap, interval, baseUrl = "http://127.0.0.1:3100", phone = "+393331234567", consentSource = "modulo sito" } = {}) {
  resetConfig();
  const project = makeProject(name);
  const setup = await wa.setup(project, {
    channel, secret: channel === "cloud" ? CLOUD_SECRET : EVO_SECRET,
    baseUrl, instance: "yano", phoneNumberId: "1234567890", interval, cap,
  }, { secrets });
  await wa.consent(project, phone, { source: consentSource, name: "Tizio" }, { secrets });
  return { project, key: setup.key, phone };
}

const queueOf = (key) => wa._internals.loadQueue(key, Date.now);

// Approvazione a due passi: il codice lo manda yano solo su Telegram (qui un deliver finto).
async function requestCode(project, target, opts = { by: "tizio" }, clock) {
  let telegram = "";
  const deliver = async (text) => { telegram = text; };
  const res = await wa.approve(project, target, opts, { deliver, now: clock?.now ?? Date.now });
  const code = telegram.match(/codice ([A-Za-z0-9_-]{8,32}) per approvare/)?.[1];
  return { res, telegram, code, deliver, clock };
}
async function confirmCode(project, target, code, opts = { by: "tizio" }, clock) {
  return wa.approve(project, target, { ...opts, code }, { now: clock?.now ?? Date.now });
}
async function approveAll(project, clock, opts = { by: "tizio" }) {
  const { code } = await requestCode(project, "--all", opts, clock);
  return confirmCode(project, "--all", code, opts, clock);
}
async function approveId(project, id, clock, opts = { by: "tizio" }) {
  const { code } = await requestCode(project, id, opts, clock);
  return confirmCode(project, id, code, opts, clock);
}

// Ogni test parte da una configurazione vuota: `step` lavora su TUTTI i progetti configurati.
const resetConfig = () => {
  const file = path.join(process.env.YANO_HOME, "whatsapp", "config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, projects: {} }));
};

test("configurazione: default evolution 80/60, tetto massimo 150, segreto noto, https", async () => {
  resetConfig();
  const project = makeProject("config");
  const r = await wa.setup(project, { channel: "evolution", secret: EVO_SECRET, baseUrl: "http://127.0.0.1:3100" }, { secrets });
  assert.match(r.line, /WhatsApp for/);
  await assert.rejects(wa.setup(project, { channel: "evolution", secret: EVO_SECRET, baseUrl: "http://127.0.0.1:3100", cap: 151 }, { secrets }), /invalid cap/);
  await assert.rejects(wa.setup(project, { channel: "evo", secret: EVO_SECRET, baseUrl: "http://127.0.0.1:3100" }, { secrets }), /invalid channel/);
  await assert.rejects(wa.setup(project, { channel: "evolution", secret: "manca", baseUrl: "http://127.0.0.1:3100" }, { secrets }), /unknown secret/);
  await assert.rejects(wa.setup(project, { channel: "evolution", secret: EVO_SECRET, baseUrl: "http://evil.example" }, { secrets }), /https/);
  await assert.rejects(wa.setup(project, { channel: "cloud", secret: CLOUD_SECRET, phoneNumberId: "12" }, { secrets }), /phone_number_id/);
  const cloud = await wa.setup(project, { channel: "cloud", secret: CLOUD_SECRET, phoneNumberId: "1234567890" }, { secrets });
  assert.match(cloud.line, /WhatsApp for/);
});

test("accodamento: nasce pending_approval, persistito e mai inviato senza approvazione", async () => {
  const { project, key, phone } = await ready("pending");
  const clock = clockFrom("2026-12-04T10:00:00");
  let calls = 0;
  const fetch = async () => { calls++; return okEvolution(); };
  const sent = await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets, now: clock.now });
  assert.equal(sent.id, "w1");
  assert.equal(queueOf(key).items[0].status, "pending_approval");
  await wa.step({ secrets, now: clock.now, fetch, deliver: async () => {}, away: () => true, configured: () => true });
  assert.equal(calls, 0, "nessuna POST prima di approve");
  assert.equal(queueOf(key).items[0].status, "pending_approval");
  // Riavvio: la voce resta pending_approval e non parte.
  const restarted = await import("../src/whatsapp.mjs");
  await restarted.step({ now: clock.now, fetch, deliver: async () => {}, away: () => true, configured: () => true });
  assert.equal(calls, 0);
});

test("approvazione: solo TTY, --all, e nessun invio senza approve", async () => {
  const { project, phone, key } = await ready("approve");
  const a = await wa.enqueue(project, { to: phone, text: "uno" }, { secrets });
  const b = await wa.enqueue(project, { to: phone, text: "due" }, { secrets });
  // Senza Telegram non c'è dove mandare il codice: nessuna approvazione.
  await assert.rejects(wa.approve(project, "--all", { by: "tizio" }), /Telegram/);
  const ok = await approveAll(project);
  assert.deepEqual(ok.ids, [a.id, b.id]);
  assert.equal(queueOf(key).items[0].status, "queued");
  assert.equal(queueOf(key).items[0].approvedBy, "tizio");
  await assert.rejects(approveId(project, a.id), /is not waiting for approval/);
});

test("concorrenza e idempotenza: 20 accodamenti danno w1..w20, stessa --key non duplica", async () => {
  const { project, phone, key } = await ready("concorrenza", { phone: "+393330000001" });
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => wa.enqueue(project, { to: phone, text: `messaggio ${i}` }, { secrets })));
  const ids = results.map((r) => r.id).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  assert.deepEqual(ids, Array.from({ length: 20 }, (_, i) => `w${i + 1}`));
  assert.equal(queueOf(key).items.length, 20);
  const one = await wa.enqueue(project, { to: phone, text: "ripetuto", key: "abc" }, { secrets });
  const two = await wa.enqueue(project, { to: phone, text: "ripetuto", key: "abc" }, { secrets });
  assert.equal(one.id, two.id);
  assert.equal(two.created, false);
  assert.equal(queueOf(key).items.filter((i) => i.idempotencyKey === "abc").length, 1);
});

test("consenso obbligatorio, testo validato, opt-out che annulla la coda", async () => {
  const { project, key } = await ready("consenso");
  await assert.rejects(wa.enqueue(project, { to: "+393339999999", text: "senza consenso" }, { secrets }), /without a recorded consent/);
  await assert.rejects(wa.enqueue(project, { to: "+393330000002", text: "" }, { secrets }), /testo mancante/);
  await assert.rejects(wa.consent(project, "+393330000003", {}, { secrets }), /consent source/);
  const consent = await wa.consent(project, "+393330000003", { source: "chat" }, { secrets });
  assert.equal(consent.phone, "+393330000003");
  await wa.enqueue(project, { to: "+393330000003", text: "ciao" }, { secrets });
  const out = await wa.optout(project, "+393330000003", { secrets });
  assert.equal(out.cancelled, 1);
  assert.equal(queueOf(key).items[0].status, "cancelled");
  await assert.rejects(wa.enqueue(project, { to: "+393330000003", text: "ancora" }, { secrets }), /opt-out/);
  await assert.rejects(wa.consent(project, "+393330000003", { source: "modulo" }, { secrets }), /re-consent/);
  const again = await wa.consent(project, "+393330000003", { source: "ri-consenso: modulo" }, { secrets });
  assert.equal(again.phone, "+393330000003");
});

test("opt-out dopo l'approvazione: approve rifiutato e nessuna POST", async () => {
  const { project, phone } = await ready("race-approve");
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  await wa.optout(project, phone, { secrets });
  await assert.rejects(approveId(project, id), /opt-out/);
});

test("intervallo minimo: invii a 60s esatti, nessun jitter", async () => {
  const { project, phone, key } = await ready("intervallo", { interval: 60 });
  const clock = clockFrom("2026-12-04T10:00:00");
  const times = [];
  const fetch = async () => { times.push(clock.now()); return okEvolution(); };
  for (const text of ["uno", "due", "tre"]) await wa.enqueue(project, { to: phone, text }, { secrets });
  await approveAll(project);
  const tick = () => wa.step({ secrets, now: clock.now, fetch, deliver: async () => {}, away: () => false, configured: () => true });
  await tick();
  clock.advance(30);
  await tick();
  assert.equal(queueOf(key).items.filter((i) => i.status === "sent").length, 1);
  clock.advance(30);
  await tick();
  clock.advance(60);
  await tick();
  assert.deepEqual(times.map((t) => (t - times[0]) / 1000), [0, 60, 120]);
  assert.ok(!fs.readFileSync(new URL("../src/whatsapp.mjs", import.meta.url), "utf8").includes("Math.random"));
});

test("intervallo rispettato anche sui ritentativi: 500 poi 200 a 60s, tetto conta solo i 200", async () => {
  const { project, phone, key } = await ready("retry", { interval: 60 });
  const clock = clockFrom("2026-12-04T10:00:00");
  const times = [];
  let n = 0;
  const fetch = async () => { times.push(clock.now()); n++; return n === 1 ? jsonResponse({}, 500) : okEvolution(); };
  await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  await approveAll(project);
  const tick = () => wa.step({ secrets, now: clock.now, fetch, deliver: async () => {}, away: () => false, configured: () => true });
  await tick();
  let item = queueOf(key).items[0];
  assert.equal(item.status, "queued");
  assert.equal(item.attempts, 1);
  clock.advance(30);
  await tick();
  assert.equal(times.length, 1, "il backoff di 30s non anticipa l'intervallo di 60s");
  clock.advance(30);
  await tick();
  item = queueOf(key).items[0];
  assert.equal(item.status, "sent");
  assert.equal(times.length, 2);
  assert.equal((times[1] - times[0]) / 1000, 60);
  assert.equal(queueOf(key).sentToday, 1);
});

test("tetto: due invii, il terzo resta queued, un solo avviso, riparte il giorno dopo", async () => {
  const { project, phone, key } = await ready("tetto", { cap: 2, interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  const events = [];
  const delivered = [];
  for (const text of ["uno", "due", "tre"]) await wa.enqueue(project, { to: phone, text }, { secrets });
  await approveAll(project);
  let away = false;
  const tick = () => wa.step({ secrets,
    now: clock.now, fetch: async () => okEvolution(), emit: async (m) => events.push(m),
    deliver: async (t) => { delivered.push(t); }, away: () => away, configured: () => true,
  });
  await tick();
  clock.advance(1);
  await tick();
  clock.advance(1);
  await tick(); // cap raggiunto: nulla parte, avviso armato
  let q = queueOf(key);
  assert.equal(q.sentToday, 2);
  assert.equal(q.items[2].status, "queued");
  assert.equal(q.limitWarn.state, "pending");
  assert.equal(events.length, 1);
  assert.deepEqual(
    { event: events[0].event, channel: events[0].channel, dailyCap: events[0].dailyCap, queued: events[0].queued, command: events[0].command },
    { event: "whatsapp_limit", channel: "evolution", dailyCap: 2, queued: 1, command: `yano whatsapp setup ${key} --channel cloud` },
  );
  assert.equal(delivered.length, 0);
  // assente: una consegna, poi silenzio
  away = true;
  await tick();
  await tick();
  assert.equal(delivered.length, 1);
  assert.equal(queueOf(key).limitWarn.state, "delivered");
  assert.equal(events.length, 1);
  assert.ok(wa.status(project, { now: clock.now }).some((l) => /today's cap reached: 1 queued/.test(l)));
  // il giorno dopo riparte
  clock.set("2026-12-05T09:00:00");
  await tick();
  q = queueOf(key);
  assert.equal(q.sentToday, 1);
  assert.equal(q.items[2].status, "sent");
  assert.equal(q.limitWarn.state, "none");
});

test("avviso di tetto: away falso→vero una sola consegna, errore poi successo, configured falso", async () => {
  const { project, phone, key } = await ready("warn", { cap: 1, interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  const delivered = [];
  let fail = false;
  for (const text of ["uno", "due"]) await wa.enqueue(project, { to: phone, text }, { secrets });
  await approveAll(project);
  const tick = (extra = {}) => wa.step({ secrets,
    now: clock.now, fetch: async () => okEvolution(), emit: async () => {},
    deliver: async (t) => { if (fail) { fail = false; throw new Error("telegram: giù"); } delivered.push(t); },
    away: () => true, configured: () => true, ...extra,
  });
  await tick(); // w1 inviata: il tetto e' raggiunto
  assert.equal(queueOf(key).limitWarn.state, "none");
  // al Mac (away falso): l'avviso si arma e resta pending, zero consegne
  await tick({ away: () => false });
  assert.equal(queueOf(key).limitWarn.state, "pending");
  assert.equal(delivered.length, 0);
  // configured falso: resta pending senza consumare tentativi
  await tick({ configured: () => false });
  assert.equal(queueOf(key).limitWarn.state, "pending");
  assert.equal(queueOf(key).limitWarn.attempts, 0);
  assert.equal(delivered.length, 0);
  // errore di consegna: attempts 1 e nextTryAt futuro
  fail = true;
  await tick();
  let warn = queueOf(key).limitWarn;
  assert.equal(warn.state, "pending");
  assert.equal(warn.attempts, 1);
  assert.ok(Date.parse(warn.nextTryAt) > clock.now());
  assert.equal(delivered.length, 0);
  // prima di nextTryAt: niente
  clock.advance(30);
  await tick();
  assert.equal(delivered.length, 0);
  // al momento giusto: una consegna, poi silenzio
  clock.advance(30);
  await tick();
  await tick();
  assert.equal(delivered.length, 1);
  assert.equal(queueOf(key).limitWarn.state, "delivered");
});

test("avviso di tetto: due emissioni legittime nello stesso giorno ⇒ due consegne", async () => {
  const { project, phone, key } = await ready("warn2", { cap: 1, interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  const delivered = [];
  for (const text of ["uno", "due"]) await wa.enqueue(project, { to: phone, text }, { secrets });
  await approveAll(project);
  const tick = () => wa.step({ secrets, now: clock.now, fetch: async () => okEvolution(), emit: async () => {}, deliver: async (t) => { delivered.push(t); }, away: () => true, configured: () => true });
  await tick(); // w1 parte
  await tick(); // il tetto arma l'avviso e lo consegna nello stesso giro
  assert.equal(delivered.length, 1);
  // il blocco cessa (tetto alzato): w2 parte e lo stato torna none
  const cfg = wa.readConfig();
  cfg.projects[key].dailyCap = 2;
  fs.writeFileSync(path.join(process.env.YANO_HOME, "whatsapp", "config.json"), JSON.stringify(cfg));
  clock.advance(1);
  await tick();
  assert.equal(queueOf(key).limitWarn.state, "none");
  // nuovo blocco: una voce in coda oltre il tetto riappare l'avviso
  await wa.consent(project, "+393330000004", { source: "modulo" }, { secrets });
  await wa.enqueue(project, { to: "+393330000004", text: "tre" }, { secrets });
  await approveAll(project);
  clock.advance(1);
  await tick(); // arma e consegna il secondo avviso
  assert.equal(delivered.length, 2);
});

test("avviso di tetto: riavvio con pending consegna una volta, con delivered silenzio, nextTryAt rispettato", async () => {
  const { project, phone, key } = await ready("warn-restart", { cap: 1, interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  for (const text of ["uno", "due"]) await wa.enqueue(project, { to: phone, text }, { secrets });
  await approveAll(project);
  const tick = (deliver, extra = {}) => wa.step({ secrets, now: clock.now, fetch: async () => okEvolution(), emit: async () => {}, deliver, away: () => true, configured: () => true, ...extra });
  await tick(async () => {}); // w1 parte e il tetto arma l'avviso
  await tick(() => { throw new Error("giù"); }); // pending con attempts 1 e nextTryAt
  const pending = wa._internals.loadQueue(key, clock.now);
  pending.limitWarn.nextTryAt = new Date(clock.now() + 10 * 60_000).toISOString(); // riavvio: stato su file
  wa._internals.saveQueue(key, pending);
  const delivered = [];
  await tick(async (t) => delivered.push(t)); // rispetta nextTryAt: niente
  assert.equal(delivered.length, 0);
  clock.advance(600);
  await tick(async (t) => delivered.push(t)); // una volta
  await tick(async (t) => delivered.push(t)); // silenzio
  assert.equal(delivered.length, 1);
  assert.equal(wa._internals.loadQueue(key, clock.now).limitWarn.state, "delivered");
});

test("crash: voce sending vecchia di 6 minuti torna queued e riparte, lock stantio rimosso", async () => {
  const { project, phone, key } = await ready("crash", { interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  await approveId(project, id);
  const q = wa._internals.loadQueue(key, clock.now);
  Object.assign(q.items[0], { status: "sending", claimedAt: new Date(clock.now() - 6 * 60_000).toISOString() });
  q.lastAttemptAt = new Date(clock.now() - 6 * 60_000).toISOString();
  wa._internals.saveQueue(key, q);
  fs.writeFileSync(path.join(process.env.YANO_HOME, "whatsapp", key, "send.lock"), JSON.stringify({ pid: 1, at: clock.now() - 120_000 }));
  let calls = 0;
  await wa.step({ secrets, now: clock.now, fetch: async () => { calls++; return okEvolution(); }, deliver: async () => {}, away: () => false, configured: () => true });
  assert.equal(calls, 1);
  assert.equal(wa._internals.loadQueue(key, clock.now).items[0].status, "sent");
  assert.equal(fs.existsSync(path.join(process.env.YANO_HOME, "whatsapp", key, "send.lock")), false);
});

test("accodamento durante la POST: nessuna transizione persa e voce in volo non riaccodata", async () => {
  const { project, phone, key } = await ready("race-enqueue", { interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  await wa.enqueue(project, { to: phone, text: "uno" }, { secrets });
  await approveId(project, "w1");
  // La POST e' sospesa mentre un altro processo accoda: il lock breve deve impedire di perdere
  // la transizione `sending` (altrimenti la voce tornerebbe `queued` e partirebbe due volte).
  const fetch = async () => {
    await wa.enqueue(project, { to: phone, text: "due" }, { secrets });
    return okEvolution();
  };
  await wa.step({ secrets, now: clock.now, fetch, deliver: async () => {}, away: () => false, configured: () => true });
  const q = wa._internals.loadQueue(key, clock.now);
  assert.deepEqual(q.items.map((i) => [i.id, i.status]), [["w1", "sent"], ["w2", "pending_approval"]]);
  assert.equal(q.sentToday, 1);
});

test("backstop: voce forzata a queued con destinatario in opt-out ⇒ blocked senza HTTP", async () => {
  const { project, phone, key } = await ready("backstop", { interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  await approveId(project, id);
  const r = wa._internals.loadRecipients(key);
  r.items[phone].optedOutAt = new Date(clock.now()).toISOString();
  wa._internals.saveRecipients(key, r);
  let calls = 0;
  await wa.step({ secrets, now: clock.now, fetch: async () => { calls++; return okEvolution(); }, deliver: async () => {}, away: () => false, configured: () => true });
  assert.equal(calls, 0);
  assert.equal(wa._internals.loadQueue(key, clock.now).items[0].status, "blocked");
  assert.equal(wa._internals.loadQueue(key, clock.now).items[0].lastError, "opt-out registrato");
});

test("corsa opt-out durante la POST: la voce in volo resta sent, le altre cancelled", async () => {
  const { project, phone, key } = await ready("race-post", { interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  await wa.enqueue(project, { to: phone, text: "uno" }, { secrets });
  await wa.enqueue(project, { to: phone, text: "due" }, { secrets });
  await approveAll(project);
  let optoutPromise = null;
  const fetch = async () => {
    optoutPromise = wa.optout(project, phone, { secrets }); // attende il lock di invio
    await new Promise((r) => setTimeout(r, 20));
    return okEvolution();
  };
  await wa.step({ secrets, now: clock.now, fetch, deliver: async () => {}, away: () => false, configured: () => true });
  const out = await optoutPromise;
  const items = wa._internals.loadQueue(key, clock.now).items;
  assert.equal(items[0].status, "sent");
  assert.equal(items[1].status, "cancelled");
  assert.equal(out.cancelled, 1);
  // nessuna richiesta successiva
  let calls = 0;
  await wa.step({ secrets, now: () => clock.now() + 5000, fetch: async () => { calls++; return okEvolution(); }, deliver: async () => {}, away: () => false, configured: () => true });
  assert.equal(calls, 0);
});

test("429: rispetta Retry-After senza consumare un tentativo", async () => {
  const { project, phone, key } = await ready("rate", { interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  await approveId(project, id);
  const fetch = async () => jsonResponse({}, 429, { "retry-after": "5" });
  await wa.step({ secrets, now: clock.now, fetch, deliver: async () => {}, away: () => false, configured: () => true });
  const item = wa._internals.loadQueue(key, clock.now).items[0];
  assert.equal(item.status, "queued");
  assert.equal(item.attempts, 0);
  assert.equal((Date.parse(item.nextAttemptAt) - clock.now()) / 1000, 5);
  assert.match(item.lastError, /429 retry_after 5/);
});

test("4xx definitivo; 5xx cinque volte poi failed", async () => {
  const bad = await ready("bad400", { interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  const { id } = await wa.enqueue(bad.project, { to: bad.phone, text: "ciao" }, { secrets });
  await approveId(bad.project, id);
  await wa.step({ secrets, now: clock.now, fetch: async () => jsonResponse({ error: "no" }, 400), deliver: async () => {}, away: () => false, configured: () => true });
  assert.equal(wa._internals.loadQueue(bad.key, clock.now).items[0].status, "failed");

  const down = await ready("bad500", { interval: 1 });
  const { id: id2 } = await wa.enqueue(down.project, { to: down.phone, text: "ciao" }, { secrets });
  await approveId(down.project, id2);
  let n = 0;
  for (let i = 0; i < 6; i++) {
    await wa.step({ secrets, now: () => clock.now() + i * 3_600_000, fetch: async () => { n++; return jsonResponse({}, 500); }, deliver: async () => {}, away: () => false, configured: () => true });
  }
  const failed = wa._internals.loadQueue(down.key, clock.now).items[0];
  assert.equal(failed.status, "failed");
  assert.equal(failed.attempts, 5);
  assert.equal(n, 5);
});

test("adapter evolution su server finto: percorso, apikey, corpo, providerId", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, apikey: req.headers.apikey, body: JSON.parse(body) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ key: { id: "prov-42" } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const { project, phone, key } = await ready("server-evo", { interval: 1, baseUrl });
  const clock = clockFrom("2026-12-04T10:00:00");
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao server" }, { secrets });
  await approveId(project, id);
  await wa.step({ secrets, now: clock.now, deliver: async () => {}, away: () => false, configured: () => true });
  server.close();
  assert.deepEqual(seen[0].method, "POST");
  assert.equal(seen[0].url, "/message/sendText/yano");
  assert.equal(seen[0].apikey, EVO_TOKEN);
  assert.deepEqual(seen[0].body, { number: phone.slice(1), text: "ciao server" });
  const item = wa._internals.loadQueue(key, clock.now).items[0];
  assert.equal(item.status, "sent");
  assert.equal(item.providerId, "prov-42");
});

test("adapter cloud: percorso, Bearer, corpo; errori sanificati senza token né URL", async () => {
  const { project, phone, key } = await ready("cloud-adapter", { channel: "cloud", interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
    return jsonResponse({ messages: [{ id: "wamid.1" }] });
  };
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao cloud" }, { secrets });
  await approveId(project, id);
  await wa.step({ secrets, now: clock.now, fetch, deliver: async () => {}, away: () => false, configured: () => true });
  assert.equal(seen[0].url, "https://graph.facebook.com/v21.0/1234567890/messages");
  assert.equal(seen[0].auth, `Bearer ${CLOUD_TOKEN}`);
  assert.deepEqual(seen[0].body, { messaging_product: "whatsapp", to: phone, type: "text", text: { body: "ciao cloud" } });
  assert.equal(wa._internals.loadQueue(key, clock.now).items[0].providerId, "wamid.1");

  // Errore che contiene il token e un URL: in lastError non resta niente di sensibile.
  const leak = await ready("cloud-leak", { channel: "cloud", interval: 1 });
  const { id: id2 } = await wa.enqueue(leak.project, { to: leak.phone, text: "ciao" }, { secrets });
  await approveId(leak.project, id2);
  const leakingFetch = async () => jsonResponse({ error: `bad ${CLOUD_TOKEN} https://graph.facebook.com/x` }, 400);
  await wa.step({ secrets, now: clock.now, fetch: leakingFetch, deliver: async () => {}, away: () => false, configured: () => true });
  const item = wa._internals.loadQueue(leak.key, clock.now).items[0];
  assert.equal(item.status, "failed");
  assert.ok(!item.lastError.includes(CLOUD_TOKEN));
  assert.ok(!/graph\.facebook\.com/.test(item.lastError));
  const audit = fs.readFileSync(path.join(process.env.YANO_HOME, "whatsapp", leak.key, "audit.jsonl"), "utf8");
  assert.ok(!audit.includes(CLOUD_TOKEN));
  assert.ok(!audit.includes(leak.phone), "telefono mascherato");
});

test("status e list mostrano coda, avviso e telefono mascherato", async () => {
  const { project, phone, key } = await ready("status", { interval: 1 });
  const clock = clockFrom("2026-12-04T10:00:00");
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  const lines = wa.status(project, { now: clock.now });
  assert.ok(lines.some((l) => /to approve: 1|awaiting approval: 1|pending[^0-9]*1/.test(l)));
  assert.ok(wa.list(project, {}, { now: clock.now }).some((l) => l.includes("waiting for you: yano whatsapp approve")));
  await approveId(project, id);
  const listLine = wa.list(project, {}, { now: clock.now }).find((l) => l.startsWith(`${id}  queued`));
  assert.ok(listLine.includes(wa.mask(phone)));
  assert.ok(!listLine.includes(phone));
  const off = wa.off(project);
  assert.match(off.line, /off \(queue untouched\)/);
});


// ---------------------------------------------------------------- approvazione con codice (Telegram)

const BIN = fileURLToPath(new URL("../bin/yano.mjs", import.meta.url));
const SCRIPT = "/usr/bin/script";
const shellQuote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
const runCli = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], {
  env: { ...process.env, YANO_HOME: process.env.YANO_HOME }, encoding: "utf8", timeout: 30_000, ...opts,
});

test("approve: il codice arriva solo su Telegram, mai nell'output né in chiaro sui file", async () => {
  const { project, key, phone } = await ready("code-only-telegram");
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  const { res, telegram, code } = await requestCode(project, id);
  assert.equal(res.requested, true);
  assert.ok(code, `codice nel messaggio Telegram: ${telegram}`);
  assert.ok(!res.line.includes(code), "il codice non è nell'output del comando");
  assert.ok(!/\d{6}/.test(res.line), "nessuna cifra del codice nello stdout");
  // 64 bit di entropia: non è un PIN a 6 cifre craccabile offline da `approvals.json`.
  assert.ok(code.length >= 11, `codice lungo (${code.length}): ${code}`);
  assert.ok(!/^\d+$/.test(code), "il codice non è solo cifre");
  assert.match(telegram, /Telegram|WhatsApp/, "messaggio per l'utente");
  // Niente in chiaro nei file: solo hash e scadenza.
  const approvals = fs.readFileSync(path.join(process.env.YANO_HOME, "whatsapp", "approvals.json"), "utf8");
  assert.ok(!approvals.includes(code), "il codice non è scritto in chiaro");
  assert.match(approvals, /"hash"/);
  const audit = fs.readFileSync(path.join(process.env.YANO_HOME, "whatsapp", key, "audit.jsonl"), "utf8");
  assert.ok(!audit.includes(code));
  // Il codice è arrivato solo via Telegram: la voce aspetta ancora.
  assert.equal(queueOf(key).items[0].status, "pending_approval");
});

test("approve: codice giusto approva; sbagliato, scaduto, riusato o di un altro progetto no", async () => {
  const { project, key, phone } = await ready("code-check");
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  // sbagliato
  await assert.rejects(confirmCode(project, id, "AAAAAAAAAAA"), /not valid or expired|invalid or expired|too many/);
  assert.equal(queueOf(key).items[0].status, "pending_approval");
  // scaduto
  const clock = clockFrom("2026-12-04T10:00:00");
  const { code: expired } = await requestCode(project, id, undefined, clock);
  clock.advance(6 * 60);
  await assert.rejects(confirmCode(project, id, expired, undefined, clock), /invalid or expired/);
  // giusto
  const { code } = await requestCode(project, id, undefined, clock);
  const approved = await confirmCode(project, id, code, undefined, clock);
  assert.deepEqual(approved.ids, [id]);
  assert.equal(queueOf(key).items[0].status, "queued");
  // riusato
  await assert.rejects(confirmCode(project, id, code, undefined, clock), /entry[\s\S]*is not waiting for the user|entry[\s\S]*is not waiting for approval|invalid or expired code \(ask for a new one\)/);
  // altro progetto: un codice vale solo per il progetto che l'ha chiesto
  const other = await ready("code-other");
  const { id: otherId } = await wa.enqueue(other.project, { to: other.phone, text: "ciao" }, { secrets });
  const { code: otherCode } = await requestCode(other.project, otherId);
  const first = await ready("code-check2");
  const { id: firstId } = await wa.enqueue(first.project, { to: first.phone, text: "ciao" }, { secrets });
  await assert.rejects(confirmCode(first.project, firstId, otherCode), /invalid or expired/);
});

test("approve: 5 tentativi sbagliati annullano il codice, anche quello giusto poi non vale", async () => {
  const { project, key, phone } = await ready("code-lockout");
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  const { code } = await requestCode(project, id);
  for (let i = 0; i < 5; i++) {
    await assert.rejects(confirmCode(project, id, `sbagliato${i}xx`), /not valid or expired|invalid or expired|too many/);
  }
  // Il record è stato annullato: nemmeno il codice giusto vale più.
  await assert.rejects(confirmCode(project, id, code), /too many|invalid or expired/);
  assert.equal(queueOf(key).items[0].status, "pending_approval");
  const store = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, "whatsapp", "approvals.json"), "utf8"));
  assert.equal(store.items.filter((i) => i.project === key).length, 0, "record bruciato dopo i tentativi");
  // Un codice nuovo, richiesto dopo, funziona.
  const fresh = await requestCode(project, id);
  const ok = await confirmCode(project, id, fresh.code);
  assert.deepEqual(ok.ids, [id]);
  assert.equal(queueOf(key).items[0].status, "queued");
});

test("approve: se Telegram non consegna, il codice non resta valido e nulla è approvato", async () => {
  const { project, key, phone } = await ready("code-nodeliver");
  await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  await assert.rejects(
    wa.approve(project, "--all", { by: "tizio" }, { deliver: async () => { throw new Error("telegram giù"); } }),
    /code not sent/,
  );
  const store = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, "whatsapp", "approvals.json"), "utf8"));
  assert.equal(store.items.filter((i) => i.project === key).length, 0, "nessun codice di questo progetto dopo un errore di consegna");
  assert.equal(queueOf(key).items[0].status, "pending_approval");
});

test("approve: senza il codice nessuna approvazione, nemmeno con pty rinominato o python pty", async () => {
  const { project, key, phone } = await ready("code-agent");
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  const me = JSON.stringify(new URL("../src/whatsapp.mjs", import.meta.url).href);
  const poc = path.join(tmp, "poc-guess.mjs");
  fs.writeFileSync(poc, [
    `import * as wa from ${me};`,
    `wa.approve(${JSON.stringify(project)}, ${JSON.stringify(id)}, { by: "agente", code: process.argv[2] ?? "AAAAAAAAAAA" })`,
    `  .then((r) => { console.log("APPROVATA", r.ids.join(",")); process.exit(0); },`,
    `        (e) => { console.error("no:", e.message); process.exit(3); });`,
    "",
  ].join("\n"));
  const env = { ...process.env, YANO_HOME: process.env.YANO_HOME };
  // 1) pty allocato da un binario con un altro nome (copia di script(1)).
  if (fs.existsSync(SCRIPT)) {
    const renamed = path.join(tmp, "mysess");
    fs.copyFileSync(SCRIPT, renamed);
    fs.chmodSync(renamed, 0o755);
    const viaRenamed = spawnSync(renamed, ["-qec", `${shellQuote(process.execPath)} ${shellQuote(poc)}`, "/dev/null"], { input: "sì\n", env, encoding: "utf8", timeout: 30_000 });
    assert.notEqual(viaRenamed.status, 0, `${viaRenamed.stdout}${viaRenamed.stderr}`);
    assert.match(`${viaRenamed.stdout}${viaRenamed.stderr}`, /invalid code|invalid or expired|too many/);
  }
  // 2) pty allocato da codice Python (modulo pty), PATH diverso.
  const py = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (py.status === 0) {
    const pyPoc = path.join(tmp, "pypty.py");
    fs.writeFileSync(pyPoc, [
      "import pty, sys",
      `pty.spawn([${JSON.stringify(process.execPath)}, ${JSON.stringify(poc)}, "AAAAAAAAAAA"])`,
      "sys.exit(0)",
      "",
    ].join("\n"));
    const viaPython = spawnSync("python3", [pyPoc], { env: { ...env, PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 30_000 });
    assert.match(`${viaPython.stdout}${viaPython.stderr}`, /invalid code|invalid or expired|too many/);
  }
  // 3) richiesta senza codice: non approva, chiede il codice e non lo mostra.
  let telegram = "";
  const requested = await wa.approve(project, id, { by: "agente" }, { deliver: async (t) => { telegram = t; } });
  assert.equal(requested.requested, true);
  assert.ok(!requested.line.includes(telegram.match(/codice ([A-Za-z0-9_-]{8,32})/)?.[1] ?? "impossibile"));
  assert.equal(queueOf(key).items[0].status, "pending_approval", "dopo tutti i tentativi la voce aspetta ancora");
});

test("CLI whatsapp: i flag con i trattini arrivano al modulo; approve senza Telegram non approva", async () => {
  const { project, key, phone } = await ready("cli");
  const consent = runCli(["whatsapp", "consent", project, "--phone", "+393330000007", "--source", "modulo"]);
  assert.equal(consent.status, 0, consent.stderr);
  assert.match(consent.stdout, /with consent \(source: modulo\)/);
  const send = runCli(["whatsapp", "send", project, "--to", "+393330000007", "--text", "ciao dalla cli"]);
  assert.equal(send.status, 0, send.stderr);
  assert.match(send.stdout, /w\d+ queued for/);
  assert.match(runCli(["whatsapp", "list", project]).stdout, /pending_approval/);
  assert.match(runCli(["whatsapp", "status", project]).stdout, /WhatsApp cli.*interval 60s, cap 80\/day/);
  const optout = runCli(["whatsapp", "optout", project, "--phone", "+393330000007"]);
  assert.equal(optout.status, 0, optout.stderr);
  assert.match(optout.stdout, /\+393330000007 opted out; 1 queued entries cancelled/);
  // Senza Telegram configurato il codice non ha dove arrivare: nessuna approvazione.
  const { id } = await wa.enqueue(project, { to: phone, text: "ciao" }, { secrets });
  const approve = runCli(["whatsapp", "approve", project, id, "--by", "tizio"]);
  assert.notEqual(approve.status, 0);
  assert.match(approve.stderr, /Telegram|Telegram/);
  assert.equal(wa._internals.loadQueue(key, Date.now).items.find((i) => i.id === id).status, "pending_approval");
});

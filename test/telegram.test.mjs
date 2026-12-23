// Telegram: diagnosi degli errori, riprove, una riga sola per guasto.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-tg-"));
process.env.YANO_HOME = path.join(tmp, "home");
const home = process.env.YANO_HOME;
const token = ["123", "finto", "t65"].join(":");
let base;
const offsetFile = path.join(home, "telegram-offset.json");

// Server Telegram finto: ogni test decide le risposte con `handler`.
let handler = () => ({ status: 200, body: { ok: true, result: true } });
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const method = req.url.split("/").pop();
    const out = handler(method, raw ? JSON.parse(raw) : {});
    if (out === "hang") return;
    res.writeHead(out.status ?? 200, { "content-type": "application/json" });
    res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
base = `http://127.0.0.1:${server.address().port}`;
test.after(() => {
  server.closeAllConnections();
  server.close();
});

const { telegram, send, createNotifier, splitText } = await import("../src/notify.mjs");
const { handleUpdate, startTelegram } = await import("../src/telegram.mjs");

const message = (over = {}) => ({ message: { chat: { type: "private", id: 7 }, from: { id: 7 }, date: 1_000_000, text: "sì procedi", ...over } });

test("notify.telegram: dice metodo e motivo, mai token né indirizzo", async () => {
  handler = () => "hang";
  await assert.rejects(telegram(token, "getUpdates", {}, { baseUrl: base, timeoutMs: 1000 }), (err) => {
    assert.match(err.message, /^Telegram getUpdates: timeout after 1s$/);
    assert.equal(err.method, "getUpdates");
    return true;
  });
  await assert.rejects(telegram(token, "getUpdates", {}, { baseUrl: "http://127.0.0.1:3199" }), /^Error: Telegram getUpdates: rete: ECONNREFUSED/);
  handler = () => ({ status: 409, body: { ok: false, description: "Conflict: terminated by other getUpdates request" } });
  await assert.rejects(telegram(token, "getUpdates", {}, { baseUrl: base }), (err) => {
    assert.match(err.message, /409 Conflict: terminated by other getUpdates request/);
    assert.match(err.message, /un altro processo usa lo stesso bot/);
    assert.equal(err.status, 409);
    return true;
  });
  handler = () => ({ status: 500, body: "<html>oops</html>" });
  await assert.rejects(telegram(token, "sendMessage", {}, { baseUrl: base }), /^Error: Telegram sendMessage: 500/);
  handler = () => ({ status: 429, body: { ok: false, description: "Too Many Requests: retry after 30", parameters: { retry_after: 30 } } });
  await assert.rejects(telegram(token, "sendMessage", {}, { baseUrl: base }), (err) => {
    assert.match(err.message, /retry_after 30/);
    assert.equal(err.retryAfter, 30);
    return true;
  });
  // Telegram può rimandare indietro il token in una description.
  handler = () => ({ status: 400, body: { ok: false, description: `bad token ${token} in https://api.telegram.org/bot${token}/x` } });
  await assert.rejects(telegram(token, "sendMessage", {}, { baseUrl: base }), (err) => {
    assert.ok(!err.message.includes(token), err.message);
    assert.ok(!err.message.includes("api.telegram.org"), err.message);
    assert.ok(!err.message.includes("/bot"), err.message);
    assert.match(err.message, /\*\*\*/);
    return true;
  });
});

test("send senza configurazione: dice come configurarla, non esplode", async () => {
  // `send` si chiama anche senza opzioni (motore, CLI): il default deve leggere la config, non il suo valore.
  await assert.rejects(send("ciao"), /^Error: Telegram not configured \(yano telegram setup\)$/);
});

test("send: ritenta il blocco fallito e consegna una volta sola", async () => {
  const texts = [];
  const pauses = [];
  let failures = 2;
  handler = (method, body) => {
    if (method !== "sendMessage") return { status: 404, body: { ok: false, description: "no" } };
    if (failures-- > 0) return { status: 500, body: "<html>" };
    texts.push(body.text);
    return { status: 200, body: { ok: true, result: { message_id: texts.length } } };
  };
  await send("ciao", { config: () => ({ token, chatId: 7 }), baseUrl: base, pause: async (ms) => void pauses.push(ms) });
  assert.deepEqual(texts, ["ciao"]);
  assert.deepEqual(pauses, [1000, 2000]);
});

const setOffset = (offset) => {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(offsetFile, JSON.stringify({ bot: token.split(":")[0], offset }));
};
const readOffset = () => JSON.parse(fs.readFileSync(offsetFile, "utf8")).offset;
const until = async (done) => {
  for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(done(), "il ciclo non è arrivato dove doveva");
};
const fresh = (update_id, text, date, over = {}) => ({ update_id, message: { chat: { type: "private", id: 7 }, from: { id: 7 }, date, text, ...over } });

// Il ciclo che gira davvero, con orologio e attese finti: `answers` sono le risposte di getUpdates.
function loop({ answers, api, log = () => {}, step = 6 * 60_000, start = 1_700_000_000_000 }) {
  setOffset(100);
  let t = start;
  let polls = 0;
  const sleeps = [];
  const offsets = [];
  const replies = [];
  const call = async (tk, method, body) => {
    if (method === "getUpdates") {
      const answer = answers[polls++];
      if (!answer) return new Promise(() => {});
      if (answer instanceof Error) throw answer;
      return answer;
    }
    replies.push(body.text);
    return { message_id: replies.length };
  };
  const chat = startTelegram(api, { log, call, config: () => ({ token, chatId: 7 }), now: () => t, sleep: async (ms) => { sleeps.push(ms); offsets.push(readOffset()); t += step; }, idleMs: 1000 });
  return { chat, sleeps, offsets, replies, polls: () => polls };
}

test("lotto: il secondo update resta fresco anche se il primo va in retry oltre 15 minuti", async () => {
  const t0 = 1_700_000_000_000;
  const updates = [fresh(100, "primo", t0 / 1000 - 5), fresh(101, "secondo", t0 / 1000 - 5)];
  let failures = 3;
  const delivered = [];
  const api = {
    telegram: async (text) => {
      if (text === "primo" && failures-- > 0) throw new Error("Telegram sendMessage: rete: ECONNREFUSED");
      delivered.push(text);
    },
  };
  const h = loop({ answers: [updates], api, start: t0 });
  await until(() => delivered.length === 2);
  h.chat.stop();
  assert.deepEqual(delivered, ["primo", "secondo"]);
  // 3 fallimenti = 5+10+20 s, ma 18 minuti di orologio: il secondo resta dello stesso lotto.
  assert.deepEqual(h.sleeps, [5000, 10_000, 20_000]);
  assert.ok(!h.replies.some((r) => r.includes("rimandalo")), `risposta sbagliata: ${h.replies}`);
  assert.equal(h.replies.filter((r) => r.includes("Non consegnato")).length, 1);
  assert.equal(readOffset(), 102);
  assert.ok(h.offsets.every((o) => o === 100), `offset avanzato durante i fallimenti: ${h.offsets}`);
});

test("vecchio all'arrivo del lotto: rimandalo, nessuna consegna, offset avanti", async () => {
  const t0 = 1_700_000_000_000;
  const delivered = [];
  const api = { telegram: async (text) => void delivered.push(text) };
  const h = loop({ answers: [[fresh(100, "vecchio", t0 / 1000 - 20 * 60)]], api, start: t0 });
  await until(() => readOffset() === 101);
  h.chat.stop();
  assert.deepEqual(delivered, []);
  assert.equal(h.replies.length, 1);
  assert.match(h.replies[0], /This message arrived while I was off: if it still applies, send it again\./);
});

test("nessun avviso perso: 12 fallimenti poi successo, attese crescenti fino a 60 s", async () => {
  const t0 = 1_700_000_000_000;
  let failures = 12;
  const delivered = [];
  const logs = [];
  const api = { telegram: async (text) => { if (failures-- > 0) throw new Error("Telegram sendMessage: timeout dopo 1s"); delivered.push(text); } };
  const h = loop({ answers: [[fresh(100, "ciao", t0 / 1000 - 5)]], api, log: (l) => logs.push(l), start: t0 });
  await until(() => delivered.length === 1);
  h.chat.stop();
  assert.deepEqual(delivered, ["ciao"]);
  assert.equal(readOffset(), 101);
  assert.deepEqual(h.sleeps, [5000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000]);
  // una riga all'inizio del guasto, una al ritorno; l'utente avvisato una volta sola
  assert.equal(logs.filter((l) => l.includes("reply not delivered")).length, 1);
  assert.equal(logs.filter((l) => l.includes("consegnata dopo 13 tentativi")).length, 1);
  assert.equal(h.replies.filter((r) => r.includes("Non consegnato")).length, 1);
});

test("handleUpdate: l'errore di consegna si propaga, l'avviso resta uno", async () => {
  const err = new Error("Telegram sendMessage: rete: ECONNREFUSED");
  const replies = [];
  const ctx = { chatId: 7, api: { telegram: async () => { throw err; } }, reply: async (t) => void replies.push(t), now: () => 1_000_000_000, log: () => {} };
  await assert.rejects(handleUpdate(message(), { ...ctx, attempt: 1 }), err);
  await assert.rejects(handleUpdate(message(), { ...ctx, attempt: 2 }), err);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /Non consegnato: Telegram sendMessage: rete: ECONNREFUSED \(riprovo\)/);
});

test("getUpdates: una riga all'inizio del guasto e una al ritorno, attese crescenti", async () => {
  const logs = [];
  const timeouts = () => Object.assign(new Error("Telegram getUpdates: timeout dopo 40s"), { method: "getUpdates", reason: "timeout dopo 40s" });
  const conflict = () => Object.assign(new Error("Telegram getUpdates: 409 Conflict (un altro processo usa lo stesso bot)"), { method: "getUpdates", reason: "409 Conflict (un altro processo usa lo stesso bot)" });
  const h = loop({ answers: [timeouts(), timeouts(), conflict(), conflict(), [], [], []], api: { telegram: async () => {} }, log: (l) => logs.push(l), step: 1000 });
  await until(() => h.sleeps.length >= 7);
  h.chat.stop();
  // attese crescenti 2→60 s per gli errori di getUpdates
  assert.deepEqual(h.sleeps.slice(0, 4), [2000, 4000, 8000, 16_000]);
  // risposte immediate: fra un poll e l'altro almeno un secondo
  assert.ok(h.sleeps.slice(4).every((ms) => ms >= 1000), `poll troppo fitti: ${h.sleeps}`);
  assert.equal(logs.filter((l) => l.includes("guasto (getUpdates)")).length, 1);
  assert.equal(logs.filter((l) => l.includes("di nuovo raggiungibile")).length, 1);
  assert.match(logs.find((l) => l.includes("guasto (getUpdates)")), /409|timeout dopo 40s/);
});

test("send con telegram.json sul disco: nessuna opzione config, una sola richiesta", async () => {
  // Come i chiamanti veri (motore, CLI): solo il testo, zero iniezioni.
  const configFile = path.join(home, "telegram.json");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ token, chatId: 7 }));
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return { status: 200, json: async () => ({ ok: true, result: { message_id: requests.length } }) };
  };
  try {
    await send("ciao", { fetcher, pause: async () => {} });
  } finally {
    fs.rmSync(configFile);
  }
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.text, "ciao");
  assert.equal(requests[0].body.chat_id, 7);
  assert.ok(requests[0].url.endsWith(`/bot${token}/sendMessage`), requests[0].url);
});

test("splitText: blocchi ≤ max, righe intere, testo ricomposto identico senza separatori", () => {
  const lines = Array.from({ length: 60 }, (_, i) => `riga ${i} ${"x".repeat(120)}`);
  const text = lines.join("\n");
  const blocks = splitText(text, 4000);
  assert.equal(blocks.join(""), text);
  assert.ok(blocks.every((b) => b.length <= 4000), "blocco troppo lungo");
  // Righe intere: ogni blocco finisce con una newline tranne l'ultimo.
  assert.ok(blocks.slice(0, -1).every((b) => b.endsWith("\n")), "riga spezzata senza motivo");
  // Nessun tetto a 16 000: il testo intero arriva.
  const huge = Array.from({ length: 200 }, (_, i) => `riga ${i} ${"y".repeat(100)}`).join("\n");
  const many = splitText(huge, 4000);
  assert.equal(many.join(""), huge);
  assert.ok(many.length > 4, `blocchi ${many.length}: il vecchio tetto taglierebbe`);
});

test("splitText: una riga più lunga di max viene spezzata duramente, mai troncata", () => {
  const long = "z".repeat(4500);
  const blocks = splitText(`prima\n${long}\ndopo`, 4000);
  assert.equal(blocks.join(""), `prima\n${long}\ndopo`);
  assert.ok(blocks.every((b) => b.length <= 4000));
  assert.ok(blocks.some((b) => b === "z".repeat(4000)), "la riga lunga non è stata spezzata");
  assert.deepEqual(splitText("", 4000), []);
  assert.deepEqual(splitText("abc", 4000), ["abc"]);
});

test("/pending con elenco lungo: una sendMessage per blocco, testo intero, mai l'orchestratore", async () => {
  const lines = Array.from({ length: 60 }, (_, i) => `riga ${i} ${"x".repeat(140)}`);
  const text = lines.join("\n");
  assert.ok(text.length > 8000);
  const replies = [];
  const api = { telegram: async () => assert.fail("l'orchestratore non va chiamato") };
  const ctx = { chatId: 7, api, reply: async (t) => void replies.push(t), pending: () => text, now: () => 1_000_000_000, log: () => {} };
  await handleUpdate(message({ text: "/pending" }), ctx);
  assert.ok(replies.length > 1, "un solo messaggio: non ha spezzato");
  assert.ok(replies.every((r) => r.length <= 4000));
  assert.equal(replies.join(""), text);
});

test("/pending con un elemento da 4500 caratteri: spezzato duro, nessun troncamento", async () => {
  const text = `t1  domanda  ${"z".repeat(4500)}  → yano retry t1 "<risposta>"`;
  const replies = [];
  const api = { telegram: async () => assert.fail("l'orchestratore non va chiamato") };
  const ctx = { chatId: 7, api, reply: async (t) => void replies.push(t), pending: () => text, now: () => 1_000_000_000, log: () => {} };
  await handleUpdate(message({ text: "/pending" }), ctx);
  assert.ok(replies.every((r) => r.length <= 4000));
  assert.equal(replies.join(""), text);
});

test("send: un blocco in più del vecchio tetto, senza troncamento", async () => {
  const text = Array.from({ length: 240 }, (_, i) => `riga ${i} ${"k".repeat(100)}`).join("\n");
  assert.ok(text.length > 16_000);
  const texts = [];
  handler = (method, body) => {
    texts.push(body.text);
    return { status: 200, body: { ok: true, result: { message_id: texts.length } } };
  };
  await send(text, { config: () => ({ token, chatId: 7 }), baseUrl: base, pause: async () => {} });
  assert.ok(texts.length > 4, `messaggi ${texts.length}`);
  assert.ok(texts.every((t) => t.length <= 4000));
  assert.equal(texts.join(""), text);
});

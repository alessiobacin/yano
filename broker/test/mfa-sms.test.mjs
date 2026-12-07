import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { extractCode, normalizeSender, senderMatches } from '../lib/mfa/rules.mjs';
import { createSmsStore, handleSmsHook } from '../lib/mfa/sms.mjs';

// chiave finta costruita a pezzi: mai la stringa intera nella storia di git
const SIGNING_KEY = ['k', 'firma', 'sms', '0001'].join('-');
const SERVICE = 'BANCA';
const SENDER = '+390000000000';

function def(over = {}) {
  return {
    kind: 'web',
    origin: 'https://app.test',
    loginUrl: 'https://app.test/login',
    fields: { user: '#u', pass: '#p', submit: '#s' },
    username: 'u',
    password: 'p',
    mfa: { method: 'sms', sms: { signingKey: SIGNING_KEY, sender: SENDER, codePattern: '\\b(\\d{6})\\b', maxSkewSec: 300, codeTtlSec: 120 } },
    ...over,
  };
}

const secretsOf = (d) => ({ [SERVICE]: d });

function webhook({ raw, ts, signature, service = SERVICE, defs = def() }) {
  const body = raw ?? JSON.stringify({ deviceId: 'finto-device', event: 'sms:received', payload: { messageId: 'msg-1', message: 'Codice 123456 per accedere', sender: SENDER, receivedAt: '2026-12-02T10:00:00+01:00' } });
  const timestamp = String(ts);
  const sig = signature ?? createHmac('sha256', SIGNING_KEY).update(body + timestamp).digest('hex');
  return { service, raw: body, headers: { 'x-signature': sig, 'x-timestamp': timestamp }, secrets: secretsOf(defs) };
}

test('regole: mittente normalizzato e confronto per numero', () => {
  assert.equal(normalizeSender('+39 000 000 0000'), '+390000000000');
  assert.equal(normalizeSender('390000000000'), '+390000000000');
  assert.equal(normalizeSender('SERVICE'), 'service');
  assert.ok(senderMatches(SENDER, '+39 000 000 0000'));
  assert.ok(senderMatches('BANCA', 'banca'));
  assert.ok(!senderMatches(SENDER, '+391111111111'));
});

test('regole: estrazione del codice con la regex dichiarata', () => {
  assert.deepEqual(extractCode('Codice 123456 per accedere', '\\b(\\d{6})\\b'), { code: '123456' });
  assert.deepEqual(extractCode('nessun codice qui', '\\b(\\d{6})\\b'), { none: true });
  // più codici distinti: non si sceglie a caso
  assert.deepEqual(extractCode('123456 oppure 654321', '\\b(\\d{6})\\b'), { ambiguous: true });
  // lo stesso codice ripetuto non è ambiguo
  assert.deepEqual(extractCode('123456 ... 123456', '\\b(\\d{6})\\b'), { code: '123456' });
  assert.deepEqual(extractCode('abc', '\\b(\\d{6})\\b'), { none: true });
});

test('sms: webhook firmato valido, codice disponibile una sola volta', () => {
  const store = createSmsStore();
  const now = Date.now();
  assert.deepEqual(handleSmsHook({ ...webhook({ ts: Math.floor(now / 1000) }), store, now }), { ok: true });
  assert.equal(store.take(SERVICE, now), '123456');
  assert.equal(store.take(SERVICE, now), null, 'il codice è monouso');
});

test('sms: messageId ripetuto è idempotente e non riapre la cache', () => {
  const store = createSmsStore();
  const now = Date.now();
  const w = { ...webhook({ ts: Math.floor(now / 1000) }), store, now };
  handleSmsHook(w);
  assert.equal(store.take(SERVICE, now), '123456');
  assert.deepEqual(handleSmsHook(w), { ok: true });
  assert.equal(store.take(SERVICE, now), null);
});

test('sms: firma errata o assente → 401 UNAUTHORIZED (stessa risposta)', () => {
  const store = createSmsStore();
  const now = Date.now();
  for (const bad of [
    { ...webhook({ ts: Math.floor(now / 1000), signature: '00ff00ff' }), store, now },
    { ...webhook({ ts: Math.floor(now / 1000), signature: '' }), store, now },
  ]) {
    assert.throws(() => handleSmsHook(bad), (e) => e.code === 'UNAUTHORIZED' && e.status === 401);
  }
});

test('sms: timestamp vecchio o futuro oltre maxSkewSec → 401', () => {
  const store = createSmsStore();
  const now = Date.now();
  for (const ts of [Math.floor(now / 1000) - 4000, Math.floor(now / 1000) + 4000]) {
    assert.throws(() => handleSmsHook({ ...webhook({ ts }), store, now }), (e) => e.code === 'UNAUTHORIZED');
  }
});

test('sms: servizio sconosciuto o senza metodo sms → 404 NOT_FOUND', () => {
  const store = createSmsStore();
  const now = Date.now();
  assert.throws(() => handleSmsHook({ ...webhook({ ts: Math.floor(now / 1000) }), service: 'ALTRO', store, now }), (e) => e.code === 'NOT_FOUND');
  const push = def({ mfa: { method: 'push', push: { mcp: 'ANDROID_MCP', app: 'com.banca.app', textPattern: 'Conferma' } } });
  assert.throws(() => handleSmsHook({ ...webhook({ ts: Math.floor(now / 1000), defs: push }), store, now }), (e) => e.code === 'NOT_FOUND');
});

test('sms: mittente diverso → 200 senza codice', () => {
  const store = createSmsStore();
  const now = Date.now();
  const raw = JSON.stringify({ deviceId: 'd', event: 'sms:received', payload: { messageId: 'msg-9', message: 'Codice 123456', sender: '+391111111111' } });
  assert.deepEqual(handleSmsHook({ ...webhook({ raw, ts: Math.floor(now / 1000) }), store, now }), { ok: true });
  assert.equal(store.take(SERVICE, now), null);
});

test('sms: evento batch gestito', () => {
  const store = createSmsStore();
  const now = Date.now();
  const raw = JSON.stringify({
    deviceId: 'd',
    event: 'sms:batch:received',
    payload: {
      messages: [
        { messageId: 'b-1', message: 'niente codice', sender: SENDER },
        { messageId: 'b-2', message: 'Codice 654321 per accedere', sender: SENDER },
      ],
    },
  });
  assert.deepEqual(handleSmsHook({ ...webhook({ raw, ts: Math.floor(now / 1000) }), store, now }), { ok: true });
  assert.equal(store.take(SERVICE, now), '654321');
});

test('sms: codice scaduto non è più disponibile', () => {
  const store = createSmsStore();
  const now = Date.now();
  handleSmsHook({ ...webhook({ ts: Math.floor(now / 1000), defs: { ...def() } }), store, now });
  assert.equal(store.take(SERVICE, now + 121_000), null);
});

test('sms: corpo non JSON → 400 BAD_REQUEST', () => {
  const now = Date.now();
  assert.throws(() => handleSmsHook({ ...webhook({ raw: 'non json', ts: Math.floor(now / 1000) }), store: createSmsStore(), now }), (e) => e.code === 'BAD_REQUEST');
});

test('sms: batch con due codici distinti è ambiguo e non mette nulla in cache', () => {
  const store = createSmsStore();
  const now = Date.now();
  const raw = JSON.stringify({
    deviceId: 'd',
    event: 'sms:batch:received',
    payload: {
      messages: [
        { messageId: 'amb-1', message: 'Codice 111111 per accedere', sender: SENDER },
        { messageId: 'amb-2', message: 'Codice 222222 per accedere', sender: SENDER },
      ],
    },
  });
  assert.deepEqual(handleSmsHook({ ...webhook({ raw, ts: Math.floor(now / 1000) }), store, now }), { ok: true });
  assert.equal(store.take(SERVICE, now), null, 'ambiguo: non si sceglie a caso, nessun codice');
});

test('sms: batch con lo stesso codice ripetuto resta disponibile', () => {
  const store = createSmsStore();
  const now = Date.now();
  const raw = JSON.stringify({
    deviceId: 'd',
    event: 'sms:batch:received',
    payload: {
      messages: [
        { messageId: 'same-1', message: 'Codice 333333 per accedere', sender: SENDER },
        { messageId: 'same-2', message: 'Codice 333333 per accedere', sender: SENDER },
      ],
    },
  });
  handleSmsHook({ ...webhook({ raw, ts: Math.floor(now / 1000) }), store, now });
  assert.equal(store.take(SERVICE, now), '333333');
});

// --- security: estrazione del codice limitata nel tempo anche con pattern ostili ---

test('regole: un pattern ostile non blocca l event loop (budget di tempo)', () => {
  const evil = 'a'.repeat(40) + '!';
  const started = process.hrtime.bigint();
  // o viene rifiutato subito, o restituisce subito: in nessun caso deve restare appeso
  try {
    extractCode(evil, '(a+)+b');
  } catch (e) {
    assert.match(String(e.message), /ReDoS|annidat|pattern/i);
  }
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 50, `estrazione troppo lenta: ${elapsedMs.toFixed(1)} ms`);
});

test('regole: testo molto lungo resta dentro il budget', () => {
  const text = `prefisso ${'x'.repeat(20000)} codice 987654 fine`;
  const started = Date.now();
  assert.deepEqual(extractCode(text, '\\b(\\d{6})\\b'), { code: '987654' });
  assert.ok(Date.now() - started < 50);
});

test('regole: il codice si trova anche in mezzo a un testo lungo', () => {
  const text = `${'x'.repeat(9000)} codice 445566 ${'y'.repeat(9000)}`;
  assert.deepEqual(extractCode(text, '\\b(\\d{6})\\b'), { code: '445566' });
});

test('regole: codici in due punti lontani del testo restano ambigui', () => {
  const text = `codice 111111 ${'x'.repeat(9000)} codice 222222 ${'y'.repeat(9000)}`;
  assert.deepEqual(extractCode(text, '\\b(\\d{6})\\b'), { ambiguous: true });
});

test('regole: anche (a+)?b viene rifiutato subito, non eseguito', () => {
  const evil = 'a'.repeat(4096) + '!';
  const started = Date.now();
  assert.throws(() => extractCode(evil, '(a+)?b'), /ReDoS|annidat/);
  assert.ok(Date.now() - started < 50, 'il rifiuto deve essere immediato');
});

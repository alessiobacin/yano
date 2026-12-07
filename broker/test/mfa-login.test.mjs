import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeSecret } from '../lib/model.mjs';
import { emptyVault, writeVault } from '../lib/vault.mjs';
import { hashToken } from '../lib/broker/auth.mjs';
import { startBroker } from '../lib/broker/server.mjs';
import { resolveCode } from '../lib/mfa/index.mjs';
import { createSmsStore } from '../lib/mfa/sms.mjs';
import { generateTotp } from '../lib/mfa/totp.mjs';
import { assertTailnetBind, isTailnetAddress } from '../lib/mfa/tailnet.mjs';

const PASS = 'passphrase-di-prova';
const TOKEN = 'tok-agent';
const SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // 20 byte ASCII, finto

const web = (mfa) => normalizeSecret('BANCA', {
  kind: 'web', origin: 'https://app.test', loginUrl: 'https://app.test/login',
  fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'me@test', password: 'Web-Pw-Finta-123', ...(mfa ? { mfa } : {}),
});
const seedSecret = () => normalizeSecret('TOTP_TEST', { kind: 'totp', seed: SEED, issuer: 'Test', account: 'me@test' });

test('dispatch totp: codice generato dal seed nel vault, seed mai restituito', async () => {
  const now = 1234567890 * 1000;
  const out = await resolveCode({ secret: web({ method: 'totp', totp: { secret: 'TOTP_TEST' } }), secretName: 'BANCA', secrets: { TOTP_TEST: seedSecret() }, now });
  assert.equal(out.method, 'totp');
  assert.equal(out.code, generateTotp({ seed: SEED, digits: 6, period: 30, algorithm: 'SHA1', at: now }));
  assert.ok(!JSON.stringify(out).includes(SEED));
});

test('dispatch totp: seed mancante o non totp → 424 MFA_UNAVAILABLE', async () => {
  const secret = web({ method: 'totp', totp: { secret: 'MANCANTE' } });
  await assert.rejects(resolveCode({ secret, secretName: 'BANCA', secrets: {} }), (e) => e.code === 'MFA_UNAVAILABLE' && e.status === 424);
  const wrongKind = web({ method: 'totp', totp: { secret: 'GENERIC' } });
  await assert.rejects(resolveCode({ secret: wrongKind, secretName: 'BANCA', secrets: { GENERIC: normalizeSecret('GENERIC', { kind: 'generic', value: 'v' }) } }), (e) => e.code === 'MFA_UNAVAILABLE');
});

test('dispatch email: usa il client IMAP iniettato (server finto)', async () => {
  const mfa = { method: 'email', email: { host: 'imap.test', tls: true, user: 'me@test', password: ['pw', 'imap', 'x'].join('-'), from: 'no-reply@banca.test', codePattern: '\\b(\\d{6})\\b' } };
  const imap = { async fetchMail() { return [{ from: 'no-reply@banca.test', date: new Date(), text: 'codice 246810' }]; } };
  const out = await resolveCode({ secret: web(mfa), secretName: 'BANCA', deps: { imap } });
  assert.deepEqual(out, { code: '246810', method: 'email' });
});

test('dispatch sms: attende il webhook, codice monouso, poi 503', async () => {
  const store = createSmsStore();
  const secret = web({ method: 'sms', sms: { signingKey: ['k', 'firma', 'test'].join('-'), sender: '+390000000000', codePattern: '\\d{6}' } });
  setTimeout(() => store.put('BANCA', '112233', 120, Date.now()), 20);
  const out = await resolveCode({ secret, secretName: 'BANCA', store, waitMs: 2000, pollMs: 10 });
  assert.deepEqual(out, { code: '112233', method: 'sms' });
  await assert.rejects(resolveCode({ secret, secretName: 'BANCA', store, waitMs: 100, pollMs: 10 }), (e) => e.code === 'MFA_CODE_NOT_FOUND' && e.status === 503);
});

test('dispatch push su una pagina che chiede un codice: mi fermo, nessun fallback', async () => {
  const secret = web({ method: 'push', push: { mcp: 'ANDROID_MCP', app: 'com.banca.app', textPattern: 'Conferma accesso' } });
  await assert.rejects(resolveCode({ secret, secretName: 'BANCA', secrets: {} }), (e) => e.code === 'MFA_REQUIRED');
});

test('senza metodo dichiarato: MFA_REQUIRED, nessun codice inventato', async () => {
  await assert.rejects(resolveCode({ secret: web(), secretName: 'BANCA', secrets: {} }), (e) => e.code === 'MFA_REQUIRED' && e.status === 422);
});

test('tailnet: solo IP letterali nei range Tailscale', () => {
  for (const ok of ['100.64.0.1', '100.127.255.254', 'fd7a:115c:a1e0::1', 'FD7A:115C:A1E0:0::5']) assert.ok(isTailnetAddress(ok), ok);
  for (const bad of ['127.0.0.1', '0.0.0.0', '::', '192.168.1.10', '10.0.0.5', '100.63.0.1', '100.128.0.1', 'localhost', '100.64.0.1 ', 'fd7a:115c:a1e1::1']) assert.ok(!isTailnetAddress(bad), bad);
  assert.equal(assertTailnetBind(undefined), null, 'assente = hook disabilitato');
  assert.equal(assertTailnetBind('100.64.0.7'), '100.64.0.7');
  for (const bad of ['127.0.0.1', '0.0.0.0', '192.168.1.10', 'tailnet.example']) {
    assert.throws(() => assertTailnetBind(bad), (e) => e.code === 'BAD_REQUEST', bad);
  }
});

test('broker: rotta webhook non raggiungibile su loopback né sul socket unix, bind non tailnet rifiutato', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-mfa-'));
  const data = emptyVault();
  data.secrets.BANCA = web({ method: 'sms', sms: { signingKey: ['k', 'firma', 'test'].join('-'), sender: '+390000000000', codePattern: '\\d{6}' } });
  data.secrets.TOTP_TEST = seedSecret();
  data.tokens['agent-ci'] = { hash: hashToken(TOKEN), allow: ['*'], createdAt: new Date().toISOString() };
  writeVault(home, PASS, data);
  const broker = await startBroker({ home, passphrase: PASS, port: 0, hooksBind: undefined });
  try {
    const res = await fetch(`http://127.0.0.1:${broker.port}/v1/hooks/sms/BANCA`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 404, 'sul loopback la rotta non esiste');
    assert.equal((await res.json()).error.code, 'NOT_FOUND');
    // un seed TOTP si vede solo come metadati: mai il seed, mai in risposta
    const secrets = await fetch(`http://127.0.0.1:${broker.port}/v1/secrets`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const text = await secrets.text();
    assert.ok(!text.includes(SEED), 'il seed non deve comparire in /v1/secrets');
    const totp = JSON.parse(text).secrets.find((s) => s.name === 'TOTP_TEST');
    assert.equal(totp.kind, 'totp');
    assert.deepEqual(totp.target, { issuer: 'Test', account: 'me@test', digits: 6, period: 30 });
  } finally {
    await broker.close();
  }
  // bind fuori dalla tailnet: il listener non parte
  await assert.rejects(startBroker({ home, passphrase: PASS, port: 0, hooksBind: '127.0.0.1' }), (e) => e.code === 'BAD_REQUEST');
  // nessun valore nel registro: la rotta rifiutata non scrive nulla di ciò che ha ricevuto
  const log = readFileSync(join(home, 'audit.log'), 'utf8');
  assert.ok(!log.includes('k-firma-test'));
});

test('nessuna funzione crea account o aggira CAPTCHA/anti-bot', async () => {
  const { readdirSync } = await import('node:fs');
  const dir = join(import.meta.dirname, '..', 'lib', 'mfa');
  const forbidden = /createAccount|registraAccount|bypassCaptcha|solveCaptcha|aggiraCaptcha|solveChallenge/i;
  for (const file of readdirSync(dir)) {
    const text = readFileSync(join(dir, file), 'utf8');
    assert.ok(!forbidden.test(text), `${file} non deve contenere funzioni di creazione account o aggiramento CAPTCHA`);
  }
});

test('login: la risposta non cambia forma e il registro annota il metodo usato', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-mfa-'));
  const data = emptyVault();
  data.secrets.BANCA = web({ method: 'totp', totp: { secret: 'TOTP_TEST' } });
  data.secrets.TOTP_TEST = seedSecret();
  data.tokens['agent-ci'] = { hash: hashToken(TOKEN), allow: ['*'], createdAt: new Date().toISOString() };
  writeVault(home, PASS, data);
  // motore del browser iniettato: qui interessa il contratto della risposta, non Chromium
  const login = async () => ({ origin: 'https://app.test', finalUrl: 'https://app.test/home', engine: 'obscura', storageState: { cookies: [{ name: 'sid', domain: 'app.test', value: 's' }], origins: [] }, mfa: 'totp' });
  const broker = await startBroker({ home, passphrase: PASS, port: 0, login });
  try {
    const res = await fetch(`http://127.0.0.1:${broker.port}/v1/login`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'BANCA' }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const body = JSON.parse(text);
    // forma invariata: il metodo non è un dato del client
    assert.deepEqual(Object.keys(body).sort(), ['engine', 'finalUrl', 'origin', 'secret', 'storageState']);
    assert.ok(!text.includes(SEED), 'il seed non deve uscire');
    // il registro dice quale metodo è stato usato, e nient'altro di quel login
    const log = readFileSync(join(home, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.action === 'login');
    assert.equal(log.length, 1);
    assert.equal(log[0].mfa, 'totp');
    assert.equal(log[0].result, 'ok');
    assert.ok(!JSON.stringify(log).includes(SEED));
    assert.ok(!JSON.stringify(log).includes('"123456'));
  } finally {
    await broker.close();
  }
});

test('dispatch totp: tolleranza ±1 passo per orologi sfasati', async () => {
  const now = 1234567890 * 1000;
  const out = await resolveCode({ secret: web({ method: 'totp', totp: { secret: 'TOTP_TEST' } }), secretName: 'BANCA', secrets: { TOTP_TEST: seedSecret() }, now });
  const gen = (stepOffset) => generateTotp({ seed: SEED, digits: 6, period: 30, algorithm: 'SHA1', at: now, stepOffset });
  assert.equal(out.code, gen(0));
  assert.deepEqual(out.alternates, [gen(-1), gen(1)], 'i vicini servono se il codice corrente viene rifiutato');
  assert.ok(!out.alternates.includes(out.code), 'i vicini sono passi diversi');
});

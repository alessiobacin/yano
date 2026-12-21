import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeVault, emptyVault } from '../lib/vault.mjs';
import { normalizeSecret } from '../lib/model.mjs';
import { hashToken } from '../lib/broker/auth.mjs';
import { startBroker } from '../lib/broker/server.mjs';
import { filterState } from '../lib/broker/web.mjs';
import { startSite } from './helpers/fakesite.mjs';
import { setupAgents } from './helpers/agenttoken.mjs';

const PASS = 'passphrase-di-prova';
const WEB_PW = 'Web-Test-Pw-456';
const TOKEN = 'tok-agent';

// motore: quello installato dal progetto (scripts/install-obscura.mjs) o uno indicato dall'ambiente
function obscuraPath() {
  const candidates = [
    process.env.YSECRET_OBSCURA_PATH,
    join(process.env.YSECRET_HOME || join(homedir(), '.ysecret'), 'engines', 'obscura-0.2.7', 'obscura'),
    '/tmp/obsarm/obscura',
  ];
  return candidates.find((p) => p && existsSync(p));
}

const engineReady = Boolean(obscuraPath());

async function boot(secretDef) {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-web-'));
  const data = emptyVault();
  data.secrets.bank = normalizeSecret('bank', secretDef);
  writeVault(home, PASS, data);
  setupAgents(home, { 'dev/web': { token: TOKEN, secrets: ['*'], web: true } });
  const broker = await startBroker({ home, passphrase: PASS, port: 0 });
  return { home, broker, url: `http://127.0.0.1:${broker.port}` };
}

function secretFor(site, over = {}) {
  return {
    kind: 'web',
    origin: site.origin,
    loginUrl: `${site.origin}/login`,
    fields: { user: '#email', pass: '#password', submit: '#submit' },
    username: 'agente@example.test',
    password: WEB_PW,
    ...over,
  };
}

async function login(url, body = { secret: 'bank' }) {
  const res = await fetch(url + '/v1/login', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

test('login: sessione dell origine autorizzata, password mai in risposta né nelle richieste', { skip: !engineReady && 'motore obscura assente' }, async () => {
  process.env.YSECRET_OBSCURA_PATH = obscuraPath();
  const site = await startSite({ mode: 'ok' });
  const { broker, url, home } = await boot(secretFor(site));
  try {
    const r = await login(url);
    assert.equal(r.status, 200, r.text);
    const body = JSON.parse(r.text);
    assert.equal(body.origin, site.origin);
    assert.equal(body.engine, 'obscura');
    assert.ok(body.storageState.cookies.some((c) => c.name === 'sid' && c.value === 'sessione-di-prova-123'));
    assert.ok(body.storageState.origins.some((o) => o.origin === site.origin && o.localStorage.some((i) => i.name === 'session_token')));
    assert.ok(!r.text.includes(WEB_PW), 'la password non deve comparire');

    // il server ha ricevuto la password solo nel POST di login, come atteso
    const posts = site.posts();
    assert.equal(posts.length, 1);
    assert.ok(posts[0].body.includes('email=agente%40example.test'));

    const auditLog = (await import('node:fs')).readFileSync(join(home, 'audit.log'), 'utf8');
    assert.ok(!auditLog.includes(WEB_PW));
    assert.ok(auditLog.includes('"action":"login"'));
    assert.ok(auditLog.includes('"result":"ok"'));
  } finally {
    await broker.close();
    await site.close();
  }
});

test('redirect verso un altra origine: ORIGIN_MISMATCH, password mai digitata', { skip: !engineReady && 'motore obscura assente' }, async () => {
  process.env.YSECRET_OBSCURA_PATH = obscuraPath();
  const evil = await startSite({ mode: 'ok' });
  const site = await startSite({ mode: 'redirect', redirectTo: evil.origin });
  const { broker, url } = await boot(secretFor(site));
  try {
    const r = await login(url);
    assert.equal(r.status, 409, r.text);
    assert.equal(JSON.parse(r.text).error.code, 'ORIGIN_MISMATCH');
    assert.ok(!r.text.includes(WEB_PW));
    assert.equal(evil.posts().length, 0, 'nessun POST all origine estranea');
    assert.equal(site.posts().length, 0, 'nessun POST nemmeno al sito originale');
    assert.ok(!evil.requests.some((q) => q.body.includes(WEB_PW)));
  } finally {
    await broker.close();
    await site.close();
    await evil.close();
  }
});

test('form che posta su un altra origine: FORM_ORIGIN_MISMATCH, password non digitata', { skip: !engineReady && 'motore obscura assente' }, async () => {
  process.env.YSECRET_OBSCURA_PATH = obscuraPath();
  const evil = await startSite({ mode: 'ok' });
  const site = await startSite({ mode: 'foreign-action', foreignOrigin: evil.origin });
  const { broker, url } = await boot(secretFor(site));
  try {
    const r = await login(url);
    assert.equal(r.status, 409, r.text);
    assert.equal(JSON.parse(r.text).error.code, 'FORM_ORIGIN_MISMATCH');
    assert.equal(evil.posts().length, 0, 'il POST non deve partire');
    assert.ok(!JSON.stringify(evil.requests).includes(WEB_PW));
  } finally {
    await broker.close();
    await site.close();
    await evil.close();
  }
});

test('CAPTCHA: errore chiaro, nessun invio e nessun aggiramento', { skip: !engineReady && 'motore obscura assente' }, async () => {
  process.env.YSECRET_OBSCURA_PATH = obscuraPath();
  const site = await startSite({ mode: 'captcha' });
  const { broker, url } = await boot(secretFor(site));
  try {
    const r = await login(url);
    assert.equal(r.status, 422, r.text);
    assert.equal(JSON.parse(r.text).error.code, 'CAPTCHA_DETECTED');
    assert.equal(site.posts().length, 0);
  } finally {
    await broker.close();
    await site.close();
  }
});

test('secondo fattore: MFA_REQUIRED, nessuna sessione consegnata', { skip: !engineReady && 'motore obscura assente' }, async () => {
  process.env.YSECRET_OBSCURA_PATH = obscuraPath();
  const site = await startSite({ mode: 'mfa' });
  const { broker, url } = await boot(secretFor(site));
  try {
    const r = await login(url);
    assert.equal(r.status, 422, r.text);
    assert.equal(JSON.parse(r.text).error.code, 'MFA_REQUIRED');
    assert.ok(!r.text.includes('storageState'));
  } finally {
    await broker.close();
    await site.close();
  }
});

test('credenziali rifiutate: LOGIN_FAILED, nessuna sessione', { skip: !engineReady && 'motore obscura assente' }, async () => {
  process.env.YSECRET_OBSCURA_PATH = obscuraPath();
  const site = await startSite({ mode: 'reject' });
  const { broker, url } = await boot(secretFor(site));
  try {
    const r = await login(url);
    assert.equal(r.status, 502, r.text);
    assert.equal(JSON.parse(r.text).error.code, 'LOGIN_FAILED');
  } finally {
    await broker.close();
    await site.close();
  }
});

test('storageState: solo cookie dell origine autorizzata', () => {
  const state = {
    cookies: [
      { name: 'a', domain: 'app.example.com', path: '/', value: '1' },
      { name: 'b', domain: '.example.com', path: '/', value: '2' },
      { name: 'c', domain: 'evil.test', path: '/', value: '3' },
      { name: 'd', domain: 'other-app.example.com', path: '/', value: '4' },
    ],
    origins: [
      { origin: 'https://app.example.com', localStorage: [] },
      { origin: 'https://evil.test', localStorage: [{ name: 'x', value: 'y' }] },
    ],
  };
  const out = filterState(state, 'https://app.example.com');
  assert.deepEqual(out.cookies.map((c) => c.name), ['a', 'b']);
  assert.deepEqual(out.origins.map((o) => o.origin), ['https://app.example.com']);
});

test('password riflessa dalla pagina: viene bonificata anche nello storageState consegnato', { skip: !engineReady && 'motore obscura assente' }, async () => {
  process.env.YSECRET_OBSCURA_PATH = obscuraPath();
  const site = await startSite({ mode: 'reflect' }); // sito "rotto" che salva la password in localStorage
  const { broker, url } = await boot(secretFor(site));
  try {
    const r = await login(url);
    assert.equal(r.status, 200, r.text);
    assert.ok(!r.text.includes(WEB_PW), 'la password non deve arrivare al client');
    const body = JSON.parse(r.text);
    const flat = JSON.stringify(body.storageState);
    assert.ok(flat.includes('[REDACTED:bank]'), 'la password riflessa deve essere oscurata');
    assert.equal(site.lastPassword, WEB_PW, 'il sito di prova ha ricevuto davvero la password');
  } finally {
    await broker.close();
    await site.close();
  }
});

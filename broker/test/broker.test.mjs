import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeVault, emptyVault } from '../lib/vault.mjs';
import { normalizeSecret } from '../lib/model.mjs';
import { hashToken } from '../lib/broker/auth.mjs';
import { startBroker } from '../lib/broker/server.mjs';
import { setupAgents } from './helpers/agenttoken.mjs';

const PASS = 'passphrase-di-prova';
const PW_SSH = 'Ssh-Test-Pw-123';
const PW_WEB = 'Web-Test-Pw-456';

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-broker-'));
  const data = emptyVault();
  data.secrets['prod-web'] = normalizeSecret('prod-web', {
    kind: 'ssh', host: '127.0.0.1', port: 22, user: 'deploy', auth: { type: 'password', password: PW_SSH },
  });
  data.secrets['bank'] = normalizeSecret('bank', {
    kind: 'web', origin: 'https://app.example.com', loginUrl: 'https://app.example.com/login',
    fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'me@example.com', password: PW_WEB,
  });
  writeVault(home, PASS, data);
  setupAgents(home, {
    'dev/ci': { token: 'tok-ci', secrets: ['prod-web'] },
    'dev/all': { token: 'tok-all', secrets: ['*'] },
    'dev/vuoto': { token: 'tok-vuoto', secrets: [] },
  });
  return home;
}

async function boot() {
  const home = fixture();
  const broker = await startBroker({ home, passphrase: PASS, port: 0 });
  return { home, broker, url: `http://127.0.0.1:${broker.port}` };
}

const req = (url, path, { method = 'GET', token, body } = {}) =>
  fetch(url + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

test('senza token o con token ignoto: 401', async () => {
  const { broker, url } = await boot();
  try {
    assert.equal((await req(url, '/v1/health')).status, 401);
    const r = await req(url, '/v1/health', { token: 'sbagliato' });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.code, 'UNAUTHORIZED');
    assert.equal((await req(url, '/v1/health', { token: 'tok-ci' })).status, 200);
  } finally {
    await broker.close();
  }
});

test('GET /v1/secrets elenca solo i segreti in scope, mai i valori', async () => {
  const { broker, url } = await boot();
  try {
    const r = await req(url, '/v1/secrets', { token: 'tok-ci' });
    assert.equal(r.status, 200);
    const text = await r.text();
    const { secrets } = JSON.parse(text);
    assert.deepEqual(secrets.map((s) => s.name), ['prod-web']);
    assert.deepEqual(secrets[0].target, { host: '127.0.0.1', port: 22, user: 'deploy' });
    assert.ok(!text.includes(PW_SSH));
    assert.ok(!text.includes('password'));
  } finally {
    await broker.close();
  }
});

test('nessuna rotta di amministrazione esiste per un token client', async () => {
  const { broker, url } = await boot();
  try {
    for (const [method, path] of [
      ['POST', '/v1/admin/secrets'],
      ['POST', '/v1/secrets'],
      ['PUT', '/v1/secrets/bank'],
      ['DELETE', '/v1/secrets/bank'],
      ['PATCH', '/v1/secrets/bank'],
      ['POST', '/v1/tokens'],
      ['GET', '/v1/secrets/bank'],
    ]) {
      const r = await req(url, path, { method, token: 'tok-all', body: method === 'GET' ? undefined : { name: 'x' } });
      assert.equal(r.status, 404, `${method} ${path}`);
    }
    // il segreto esiste ancora: nessuna cancellazione possibile
    const r = await req(url, '/v1/secrets', { token: 'tok-all' });
    assert.equal((await r.json()).secrets.length, 2);
  } finally {
    await broker.close();
  }
});

test('segreto fuori scope: 403; segreto inesistente in scope: 404', async () => {
  const { broker, url } = await boot();
  try {
    const forbidden = await req(url, '/v1/ssh', { method: 'POST', token: 'tok-ci', body: { secret: 'bank', argv: ['id'] } });
    assert.equal(forbidden.status, 403);
    assert.equal((await forbidden.json()).error.code, 'FORBIDDEN');

    const missing = await req(url, '/v1/ssh', { method: 'POST', token: 'tok-all', body: { secret: 'non-esiste', argv: ['id'] } });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, 'NOT_FOUND');
  } finally {
    await broker.close();
  }
});

test('richieste non valide: 400 con codice stabile', async () => {
  const { broker, url } = await boot();
  try {
    const cases = [
      { secret: 'prod-web', argv: [] },
      { secret: 'prod-web' },
      { secret: 'prod-web', argv: 'id' },
      { secret: 'bank', argv: ['id'] }, // kind web su rotta ssh
      { secret: 'prod-web', argv: ['id'], timeoutMs: 99999999 },
    ];
    for (const body of cases) {
      const r = await req(url, '/v1/ssh', { method: 'POST', token: 'tok-all', body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal((await r.json()).error.code, 'BAD_REQUEST');
    }
    const bad = await fetch(url + '/v1/ssh', { method: 'POST', headers: { authorization: 'Bearer tok-all' }, body: 'non-json' });
    assert.equal(bad.status, 400);
  } finally {
    await broker.close();
  }
});

test('registro: campi ammessi, nessun valore, anche per le richieste rifiutate', async () => {
  const { broker, url, home } = await boot();
  try {
    await req(url, '/v1/ssh', { method: 'POST', token: 'tok-ci', body: { secret: 'bank', argv: ['id'] } }); // 403
    await req(url, '/v1/ssh', { method: 'POST', token: 'tok-all', body: { secret: 'non-esiste', argv: ['id'] } }); // 404
    const log = readFileSync(join(home, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(log.length >= 2);
    const denied = log.find((e) => e.result === 'error');
    assert.equal(denied.client, 'agent:dev/ci');
    assert.equal(denied.agent, 'dev/ci', 'il registro dice quale agente');
    assert.equal(denied.secret, 'bank');
    assert.equal(denied.action, 'ssh');
    assert.equal(denied.errorCode, 'FORBIDDEN');
    assert.ok(denied.ts);
    assert.deepEqual(Object.keys(denied).sort(), ['action', 'agent', 'client', 'errorCode', 'result', 'secret', 'team', 'ts']);
    assert.ok(!JSON.stringify(log).includes(PW_SSH));
    assert.ok(!JSON.stringify(log).includes(PW_WEB));
  } finally {
    await broker.close();
  }
});

test('il broker ricarica la cassaforte modificata dall amministrazione locale', async () => {
  const { broker, url, home } = await boot();
  try {
    const data = { ...emptyVault() };
    data.secrets.bank = normalizeSecret('bank', {
      kind: 'web', origin: 'https://app.example.com', loginUrl: 'https://app.example.com/login',
      fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'me', password: PW_WEB,
    });
    writeVault(home, PASS, data);
    // l'identità resta nella policy: il broker deve rileggere la cassaforte, non il token
    setupAgents(home, { 'dev/reload': { token: 'tok-reload', secrets: ['bank'] } });
    const r = await req(url, '/v1/secrets', { token: 'tok-reload' });
    assert.deepEqual((await r.json()).secrets.map((s) => s.name), ['bank']);
  } finally {
    await broker.close();
  }
});

test('trasporto socket Unix: stesso contratto, socket 0600', async () => {
  const home = fixture();
  const broker = await startBroker({ home, passphrase: PASS, port: 0 });
  try {
    const { statSync } = await import('node:fs');
    assert.equal(statSync(broker.socketPath).mode & 0o777, 0o600);
    const { request } = await import('node:http');
    const res = await new Promise((resolve, reject) => {
      const req = request({ socketPath: broker.socketPath, path: '/v1/secrets', headers: { authorization: 'Bearer tok-ci' } }, resolve);
      req.on('error', reject);
      req.end();
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(await new Response(res).text());
    assert.deepEqual(body.secrets.map((s) => s.name), ['prod-web']);
  } finally {
    await broker.close();
  }
});

test('token con allow vuoto non ha accesso a nulla (non diventa wildcard)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-broker-'));
  const data = emptyVault();
  data.secrets['prod-web'] = normalizeSecret('prod-web', {
    kind: 'ssh', host: '127.0.0.1', user: 'deploy', auth: { type: 'password', password: PW_SSH },
  });
  writeVault(home, PASS, data);
  setupAgents(home, { 'dev/vuoto': { token: 'tok-vuoto', secrets: [] } });
  const broker = await startBroker({ home, passphrase: PASS, port: 0 });
  const url = `http://127.0.0.1:${broker.port}`;
  try {
    const list = await req(url, '/v1/secrets', { token: 'tok-vuoto' });
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).secrets, []);
    const use = await req(url, '/v1/ssh', { method: 'POST', token: 'tok-vuoto', body: { secret: 'prod-web', argv: ['id'] } });
    assert.equal(use.status, 403);
    assert.equal((await use.json()).error.code, 'FORBIDDEN');
  } finally {
    await broker.close();
  }
});

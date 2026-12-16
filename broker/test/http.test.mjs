// /v1/http: il broker fa la richiesta e inserisce lui la chiave. Mai redirect, mai valore in chiaro.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeVault, emptyVault } from '../lib/vault.mjs';
import { normalizeSecret } from '../lib/model.mjs';
import { hashToken } from '../lib/broker/auth.mjs';
import { recordApproval } from '../lib/broker/approvals.mjs';
import { readAudit } from '../lib/audit.mjs';
import { startBroker } from '../lib/broker/server.mjs';
import { addAgentToken, grantAgent } from '../lib/broker/policy.mjs';
import { assertAllowedTarget } from '../lib/broker/net.mjs';
import { httpCommand } from '../../src/classify.mjs';

const PASS = 'passphrase-di-prova';
const KEY = 'Fake-Api-Key-1234';
const OTHER = 'Fake-Altro-Segreto-99';

function fakeUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    const path = req.url.split('?')[0];
    if (path === '/redirect') {
      res.writeHead(302, { location: 'https://evil.test/x' });
      return res.end();
    }
    if (path === '/bin') {
      // corpo non testuale che riflette la chiave: la redazione deve coprire i byte, non solo utf8
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(Buffer.concat([Buffer.from([0xff, 0x00]), Buffer.from(KEY)]));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ch_1', key: req.headers['x-api-key'], query: req.url }));
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ port, origin: `http://127.0.0.1:${port}`, seen, close: () => new Promise((r) => server.close(r)) });
    }),
  );
}

async function boot() {
  const upstream = await fakeUpstream();
  const home = mkdtempSync(join(tmpdir(), 'ysecret-http-'));
  const data = emptyVault();
  const api = (extra = {}) =>
    normalizeSecret('STRIPE', {
      kind: 'api', origin: upstream.origin, auth: { type: 'header', name: 'X-Api-Key', scheme: '' }, key: KEY,
      allow: { methods: ['GET', 'HEAD', 'POST', 'DELETE'], paths: ['/echo*', '/redirect', '/bin', '/v1/*'] },
      rate: { max: 50, windowSec: 60 }, allowPrivate: true, ...extra,
    });
  data.secrets.STRIPE = api();
  data.secrets.CAPPED = api({ allow: { methods: ['GET'], paths: ['/echo'] }, rate: { max: 2, windowSec: 60 } });
  data.secrets.STRIPE_Q = api({ auth: { type: 'query', name: 'api_key' } });
  // origine privata senza allowPrivate: il broker deve bloccarla a ogni richiesta
  data.secrets.NO_PRIVATE = api({ allowPrivate: false });
  data.tokens['agent-api'] = { hash: hashToken('tok-api'), allow: ['STRIPE', 'CAPPED', 'NO_PRIVATE', 'STRIPE_Q'], createdAt: new Date().toISOString() };
  data.tokens['agent-altro'] = { hash: hashToken('tok-altro'), allow: ['CAPPED'], createdAt: new Date().toISOString() };
  writeVault(home, PASS, data);
  const broker = await startBroker({ home, passphrase: PASS, port: 0, socketPath: null });
  return { home, upstream, broker, url: `http://127.0.0.1:${broker.port}` };
}

const call = (url, path, token, body) =>
  fetch(url + path, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('/v1/http: la chiave la inserisce il broker, la risposta torna redatta', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const r = await call(url, '/v1/http', 'tok-api', { secret: 'STRIPE', method: 'POST', path: '/echo', query: { limit: '10' }, headers: { 'idempotency-key': 'abc' } });
    assert.equal(r.status, 200, await r.clone().text());
    const out = await r.json();
    assert.equal(out.status, 200);
    assert.ok(!JSON.stringify(out).includes(KEY), 'valore in chiaro nella risposta');
    assert.match(out.body, /REDACTED:STRIPE/);
    assert.equal(out.rateRemaining, 49);
    assert.equal(upstream.seen.length, 1);
    assert.equal(upstream.seen[0].headers['x-api-key'], KEY);
    assert.equal(upstream.seen[0].method, 'POST');
    assert.match(upstream.seen[0].url, /\/echo\?limit=10/);
    assert.equal(upstream.seen[0].headers['idempotency-key'], 'abc');
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/http: path e metodo non ammessi non arrivano all upstream', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const path = await call(url, '/v1/http', 'tok-api', { secret: 'STRIPE', path: '/nope' });
    assert.equal(path.status, 403);
    assert.equal((await path.json()).error.code, 'PATH_NOT_ALLOWED');
    const method = await call(url, '/v1/http', 'tok-api', { secret: 'STRIPE', method: 'PUT', path: '/echo' });
    assert.equal(method.status, 405);
    assert.equal((await method.json()).error.code, 'METHOD_NOT_ALLOWED');
    // un header fuori elenco o l'autenticazione del segreto: rifiutati
    const header = await call(url, '/v1/http', 'tok-api', { secret: 'STRIPE', path: '/echo', headers: { 'X-Api-Key': 'x' } });
    assert.equal(header.status, 400);
    assert.equal(upstream.seen.length, 0);
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/http: origine privata senza allowPrivate → SSRF_BLOCKED', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const r = await call(url, '/v1/http', 'tok-api', { secret: 'NO_PRIVATE', path: '/echo' });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error.code, 'SSRF_BLOCKED');
    assert.equal(upstream.seen.length, 0);
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/http: un redirect non viene seguito', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const r = await call(url, '/v1/http', 'tok-api', { secret: 'STRIPE', path: '/redirect' });
    const out = await r.json();
    assert.equal(out.status, 302);
    assert.equal(upstream.seen.length, 1, 'il broker ha seguito il redirect');
    assert.match(out.headers.location, /evil\.test/);
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/http: richiesta rischiosa → 428, poi una sola esecuzione autorizzata', async () => {
  const { broker, upstream, url, home } = await boot();
  try {
    const body = { secret: 'STRIPE', taskId: 't7', method: 'POST', path: '/v1/charges' };
    const first = await call(url, '/v1/http', 'tok-api', body);
    assert.equal(first.status, 428);
    const need = await first.json();
    assert.equal(need.error.code, 'APPROVAL_REQUIRED');
    assert.equal(typeof need.error.digest, 'string');
    assert.equal(upstream.seen.length, 0);

    recordApproval({ home, secret: 'STRIPE', command: 'HTTP POST /v1/charges', ok: true, by: 'test' });
    const ok = await call(url, '/v1/http', 'tok-api', body);
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal(upstream.seen.length, 1);
    const again = await call(url, '/v1/http', 'tok-api', body);
    assert.equal(again.status, 428, 'una seconda identica richiede una nuova autorizzazione');

    // un DELETE è sempre rischioso, anche su un percorso innocuo
    const del = await call(url, '/v1/http', 'tok-api', { secret: 'STRIPE', method: 'DELETE', path: '/echo' });
    assert.equal(del.status, 428);
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/http: limite di frequenza e registro senza valori', async () => {
  const { broker, upstream, url, home } = await boot();
  try {
    for (let i = 0; i < 2; i++) assert.equal((await call(url, '/v1/http', 'tok-api', { secret: 'CAPPED', path: '/echo' })).status, 200);
    const limited = await call(url, '/v1/http', 'tok-api', { secret: 'CAPPED', path: '/echo' });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
    const body = await limited.json();
    assert.equal(body.error.code, 'RATE_LIMITED');
    assert.ok(body.error.retryAfterSec >= 1);
    assert.equal(upstream.seen.length, 2);

    const entries = readAudit(home, 50).filter((e) => e.action === 'http');
    assert.ok(entries.some((e) => e.path === '/echo' && e.result === 'ok'));
    assert.ok(entries.some((e) => e.errorCode === 'RATE_LIMITED'));
    assert.ok(!JSON.stringify(entries).includes(KEY));
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/http: un team senza il segreto → 403 FORBIDDEN', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const r = await call(url, '/v1/http', 'tok-altro', { secret: 'STRIPE', path: '/echo' });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error.code, 'FORBIDDEN');
    assert.equal(upstream.seen.length, 0);
    assert.ok(!JSON.stringify(r).includes(OTHER));
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/http: auth.type query la inserisce il broker nel parametro dichiarato', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const r = await call(url, '/v1/http', 'tok-api', { secret: 'STRIPE_Q', path: '/echo' });
    assert.equal(r.status, 200, await r.clone().text());
    const seen = upstream.seen[0];
    assert.match(seen.url, /api_key=/);
    assert.equal(seen.headers['x-api-key'], undefined);
    assert.ok(!JSON.stringify(await r.clone().json()).includes(KEY));
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('SSRF: metadata cloud sempre negati, interni solo con allowPrivate, tutti gli indirizzi contano', async () => {
  const lookup = (addresses) => async () => addresses.map((address) => ({ address }));
  await assert.rejects(() => assertAllowedTarget('http://x.test', { lookup: lookup(['169.254.169.254']) }), /indirizzo/);
  await assert.rejects(() => assertAllowedTarget('http://x.test', { allowPrivate: true, lookup: lookup(['169.254.169.254']) }), /indirizzo/);
  await assert.rejects(() => assertAllowedTarget('http://x.test', { lookup: lookup(['10.0.0.5']) }), /interno/);
  assert.deepEqual(await assertAllowedTarget('http://x.test', { allowPrivate: true, lookup: lookup(['10.0.0.5']) }), ['10.0.0.5']);
  // DNS rebinding: basta un indirizzo interno fra quelli risolti
  await assert.rejects(() => assertAllowedTarget('http://x.test', { lookup: lookup(['93.184.216.34', '127.0.0.1']) }), /interno/);
  await assert.rejects(() => assertAllowedTarget('http://x.test', { lookup: lookup(['::1']) }), /interno/);
  // IPv4 mappato in IPv6: ogni notazione (dotted ed esadecimale) deve contare come loopback
  await assert.rejects(() => assertAllowedTarget('http://x.test', { lookup: lookup(['::ffff:127.0.0.1']) }), /interno/);
  await assert.rejects(() => assertAllowedTarget('http://x.test', { lookup: lookup(['::ffff:7f00:1']) }), /interno/);
  await assert.rejects(() => assertAllowedTarget('http://[::ffff:7f00:1]', {}), /interno/);
  // e il metadata cloud resta negato anche in forma mappata
  await assert.rejects(() => assertAllowedTarget('http://x.test', { allowPrivate: true, lookup: lookup(['::ffff:a9fe:a9fe']) }), /indirizzo/);
});

test('/v1/http: un traversal codificato non scavalca allow.paths', async () => {
  const { broker, upstream, url } = await boot();
  try {
    for (const path of ['/v1/%2e%2e/admin', '/v1/%2E%2E/admin', '/v1/%252e%252e/admin', '/v1/..%2fadmin']) {
      const r = await call(url, '/v1/http', 'tok-api', { secret: 'STRIPE', path });
      assert.equal(r.status, 403, path);
      assert.equal((await r.json()).error.code, 'PATH_NOT_ALLOWED', path);
    }
    assert.equal(upstream.seen.length, 0, 'nessuna richiesta deve raggiungere l upstream');
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/http: nel corpo binario (bodyBase64) la chiave non compare', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const r = await call(url, '/v1/http', 'tok-api', { secret: 'STRIPE', path: '/bin' });
    assert.equal(r.status, 200, await r.clone().text());
    const out = await r.json();
    assert.equal(typeof out.bodyBase64, 'string');
    const decoded = Buffer.from(out.bodyBase64, 'base64');
    assert.ok(!decoded.includes(Buffer.from(KEY)), 'chiave in chiaro nei byte restituiti');
    assert.match(decoded.toString('latin1'), /REDACTED:STRIPE/);
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/http: l autorizzazione lega corpo, query e header (corpo diverso → nuovo 428)', async () => {
  const { broker, upstream, url, home } = await boot();
  try {
    const one = { secret: 'STRIPE', method: 'POST', path: '/v1/charges', body: '{"amount":100}' };
    assert.equal((await call(url, '/v1/http', 'tok-api', one)).status, 428);
    recordApproval({ home, secret: 'STRIPE', command: httpCommand(one), ok: true, by: 'test' });
    assert.equal((await call(url, '/v1/http', 'tok-api', one)).status, 200);

    const bigger = { ...one, body: '{"amount":1000000}' };
    const again = await call(url, '/v1/http', 'tok-api', bigger);
    assert.equal(again.status, 428, 'approvazione non deve coprire un corpo diverso');
    assert.equal(upstream.seen.length, 1);
    recordApproval({ home, secret: 'STRIPE', command: httpCommand(bigger), ok: true, by: 'test' });
    assert.equal((await call(url, '/v1/http', 'tok-api', bigger)).status, 200);

    // anche query e header entrano nella chiave
    const q = { ...one, query: { flow: 'x' } };
    assert.equal((await call(url, '/v1/http', 'tok-api', q)).status, 428);
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/http: traversal con 1..6 giri di encoding resta sempre 403 e non tocca l upstream', async () => {
  const { broker, upstream, url } = await boot();
  const enc = (s) => [...s].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
  try {
    let payload = '..';
    for (let round = 1; round <= 6; round++) {
      payload = enc(payload);
      const encoded = `/v1/${payload}`;
      const r = await call(url, '/v1/http', 'tok-api', { secret: 'STRIPE', path: encoded });
      assert.equal(r.status, 403, `giro ${round}`);
      assert.equal((await r.json()).error.code, 'PATH_NOT_ALLOWED', `giro ${round}`);
    }
    assert.equal(upstream.seen.length, 0, 'nessuna richiesta deve raggiungere l upstream');
  } finally {
    await broker.close();
    await upstream.close();
  }
});

// v34: la rotta del webhook SMS non esiste sul trasporto dell'agente (loopback e socket unix).
test('webhook SMS: non raggiungibile su loopback né sul socket unix', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-hooks-'));
  const data = emptyVault();
  data.secrets.BANCA = normalizeSecret('BANCA', {
    kind: 'web',
    origin: 'https://app.example.com',
    loginUrl: 'https://app.example.com/login',
    fields: { user: '#u', pass: '#p', submit: '#s' },
    username: 'me@example.com',
    password: 'Pw-Web-123',
    mfa: { method: 'sms', sms: { signingKey: ['k', 'firma', 'http'].join('-'), sender: '+390000000000', codePattern: '\\d{6}' } },
  });
  data.tokens['agent-ci'] = { hash: hashToken('tok-agent'), allow: ['*'], createdAt: new Date().toISOString() };
  writeVault(home, PASS, data);
  const socketPath = join(home, 'broker.sock');
  const broker = await startBroker({ home, passphrase: PASS, port: 0, socketPath });
  try {
    for (const via of ['tcp', 'unix']) {
      const options = via === 'tcp' ? { host: '127.0.0.1', port: broker.port } : { socketPath };
      const res = await new Promise((resolve, reject) => {
        const req = http.request({ ...options, path: '/v1/hooks/sms/BANCA', method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => {
          let body = '';
          r.on('data', (d) => (body += d));
          r.on('end', () => resolve({ status: r.statusCode, body }));
        });
        req.on('error', reject);
        req.end('{}');
      });
      assert.equal(res.status, 404, `rotta assente sul trasporto ${via}`);
      assert.equal(JSON.parse(res.body).error.code, 'NOT_FOUND');
      assert.ok(!res.body.includes('k-firma-http'), 'nessun valore in risposta');
    }
  } finally {
    await broker.close();
  }
});

// v35 security: le rotte che avviano lavoro costoso hanno lo stesso limite delle altre.
test('rate limit: login e check oltre soglia rispondono 429 con retry-after, senza valori nel registro', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-rate-'));
  const data = emptyVault();
  data.secrets.BANCA = normalizeSecret('BANCA', {
    kind: 'web',
    origin: 'https://app.example.com',
    loginUrl: 'https://app.example.com/login',
    fields: { user: '#u', pass: '#p', submit: '#s' },
    username: 'me@example.com',
    password: 'Web-Pw-Finta-123',
    mfa: { method: 'totp', totp: { secret: 'TOTP_TEST' } },
  });
  data.secrets.TOTP_TEST = normalizeSecret('TOTP_TEST', { kind: 'totp', seed: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' });
  data.tokens['agent-ci'] = { hash: hashToken('tok-agent'), allow: ['*'], createdAt: new Date().toISOString() };
  writeVault(home, PASS, data);
  // motore iniettato: qui si misura il limite, non il browser
  const login = async () => ({ origin: 'https://app.example.com', finalUrl: 'https://app.example.com/home', engine: 'obscura', storageState: { cookies: [{ name: 'sid', domain: 'app.example.com', value: 's' }], origins: [] }, mfa: 'totp' });
  const broker = await startBroker({ home, passphrase: PASS, port: 0, login });
  const auth = { authorization: 'Bearer tok-agent', 'content-type': 'application/json' };
  const call = (path, body) => fetch(`http://127.0.0.1:${broker.port}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
  try {
    let limited = null;
    for (let i = 0; i < 61 && !limited; i++) {
      const res = await call('/v1/login', { secret: 'BANCA' });
      if (res.status === 429) limited = res;
      else assert.equal(res.status, 200, 'sotto soglia il login funziona');
    }
    assert.ok(limited, 'la 61esima chiamata deve essere limitata');
    assert.equal((await limited.clone().json()).error.code, 'RATE_LIMITED');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1, 'retry-after presente');

    // anche /v1/check: stessa soglia, stessa risposta
    let checkLimited = null;
    for (let i = 0; i < 61 && !checkLimited; i++) {
      const res = await call('/v1/check', { secret: 'BANCA' });
      if (res.status === 429) checkLimited = res;
    }
    assert.ok(checkLimited, 'la 61esima chiamata a check deve essere limitata');
    assert.equal((await checkLimited.json()).error.code, 'RATE_LIMITED');

    const log = readFileSync(join(home, 'audit.log'), 'utf8');
    assert.ok(!log.includes('Web-Pw-Finta-123'));
    assert.ok(!log.includes('GEZDGNBVGY3TQOJQ'), 'il seed non deve finire nel registro');
  } finally {
    await broker.close();
  }
});

// --- t79: un segreto riservato ai ruoli non si usa dalla rotta generica ---

test('/v1/http: agentOnly col token del team è 403; col ruolo autorizzato resta 409, nessun bypass', async () => {
  const upstream = await fakeUpstream();
  const home = mkdtempSync(join(tmpdir(), 'ysecret-http-arc-'));
  const data = emptyVault();
  data.secrets.ANDROID_PHONE = normalizeSecret('ANDROID_PHONE', {
    kind: 'api', origin: upstream.origin,
    auth: { type: 'header', name: 'Authorization', scheme: 'Bearer' }, key: KEY,
    allow: { methods: ['POST'], paths: ['/mcp'] }, allowPrivate: true,
    mcp: { tools: ['android_notification_list', 'android_notification_action'], agentOnly: true },
  });
  // token del team con "*": non basta per un segreto riservato ai singoli ruoli
  data.tokens['team-star'] = { hash: hashToken('tok-star'), allow: ['*'], createdAt: new Date().toISOString() };
  writeVault(home, PASS, data);
  const backend = addAgentToken(home, 'dev/backend').token;
  grantAgent(home, 'dev/backend', ['ANDROID_PHONE']);
  const broker = await startBroker({ home, passphrase: PASS, port: 0, socketPath: null });
  try {
    const url = `http://127.0.0.1:${broker.port}`;
    const denied = await call(url, '/v1/http', 'tok-star', { secret: 'ANDROID_PHONE', method: 'POST', path: '/mcp' });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, 'FORBIDDEN');
    // col ruolo autorizzato la rotta generica è chiusa lo stesso: il filtro dei tool non si aggira
    const bypass = await call(url, '/v1/http', backend, { secret: 'ANDROID_PHONE', method: 'POST', path: '/mcp' });
    assert.equal(bypass.status, 409);
    assert.equal((await bypass.json()).error.code, 'USAGE_UNDECLARED');
    assert.deepEqual(upstream.seen, [], 'nessuna richiesta a monte');
  } finally {
    await broker.close();
    await upstream.close();
  }
});

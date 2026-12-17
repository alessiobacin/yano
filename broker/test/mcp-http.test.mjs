// /v1/mcp-http/<nome>: MCP remoto via HTTP con bearer. Il valore lo mette il broker, il client non lo vede.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeVault, emptyVault } from '../lib/vault.mjs';
import { normalizeSecret } from '../lib/model.mjs';
import { hashToken } from '../lib/broker/auth.mjs';
import { readAudit } from '../lib/audit.mjs';
import { startBroker } from '../lib/broker/server.mjs';
import { addAgentToken, addOrchestratorToken, addTeamToken, grant, grantAgent, grantOrchestrator, loadPolicy, revokeAgent } from '../lib/broker/policy.mjs';
import { startArcMcp } from './helpers/fakemcp.mjs';
import { ARC_ACTION, ARC_LIST } from '../lib/broker/androidmcp.mjs';

const PASS = 'passphrase-di-prova';
const KEY = ['Fake', 'Bearer', 'Segreto', '42'].join('-');

function fakeUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      let msg = {};
      try { msg = JSON.parse(body); } catch { /* corpo non JSON: si risponde comunque */ }
      if (req.url === '/notify') {
        res.writeHead(202);
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
      // riflette la chiave: la redazione deve coprirla
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, result: { echo: req.headers.authorization } }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ origin: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)) }),
    ),
  );
}

async function boot() {
  const upstream = await fakeUpstream();
  const home = mkdtempSync(join(tmpdir(), 'ysecret-mcphttp-'));
  const data = emptyVault();
  const api = (extra = {}) =>
    normalizeSecret('REMOTE_MCP', {
      kind: 'api',
      origin: upstream.origin,
      auth: { type: 'header', name: 'Authorization', scheme: 'Bearer' },
      key: KEY,
      allow: { methods: ['POST'], paths: ['/mcp'] },
      rate: { max: 50, windowSec: 60 },
      allowPrivate: true,
      ...extra,
    });
  data.secrets.REMOTE_MCP = api();
  data.secrets.NOTIFY = api({ allow: { methods: ['POST'], paths: ['/notify'] } });
  data.secrets.TWO_PATHS = api({ allow: { methods: ['POST'], paths: ['/mcp', '/altro'] } });
  data.secrets.QUERY_AUTH = api({ auth: { type: 'query', name: 'api_key' } });
  data.secrets.OTHER = api();
  data.tokens['agent-mcp'] = { hash: hashToken('tok-mcp'), allow: ['REMOTE_MCP', 'NOTIFY', 'NOT_FOUND_TOKEN'], createdAt: new Date().toISOString() };
  data.tokens['agent-two'] = { hash: hashToken('tok-two'), allow: ['TWO_PATHS', 'QUERY_AUTH'], createdAt: new Date().toISOString() };
  data.tokens['agent-other'] = { hash: hashToken('tok-other'), allow: ['OTHER'], createdAt: new Date().toISOString() };
  writeVault(home, PASS, data);
  const broker = await startBroker({ home, passphrase: PASS, port: 0, socketPath: null });
  return { home, upstream, broker, url: `http://127.0.0.1:${broker.port}` };
}

const post = (url, name, token, body, headers = {}) =>
  fetch(`${url}/v1/mcp-http/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

test('/v1/mcp-http: il bearer lo mette il broker, corpo e sessione tornano tal quali', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const rpc = { jsonrpc: '2.0', id: 7, method: 'tools/list' };
    const r = await post(url, 'REMOTE_MCP', 'tok-mcp', rpc, { 'mcp-session-id': 'client-1', 'mcp-protocol-version': '2025-06-18', 'x-ignorato': 'no' });
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal(r.headers.get('content-type'), 'application/json');
    assert.equal(r.headers.get('mcp-session-id'), 'sess-1');
    const out = await r.json();
    assert.equal(out.id, 7);
    const seen = upstream.seen[0];
    assert.equal(seen.method, 'POST');
    assert.equal(seen.url, '/mcp');
    assert.equal(seen.headers.authorization, `Bearer ${KEY}`);
    assert.equal(seen.headers['mcp-session-id'], 'client-1');
    assert.equal(seen.headers['mcp-protocol-version'], '2025-06-18');
    assert.equal(seen.headers['x-ignorato'], undefined, 'header fuori elenco non deve passare');
    assert.ok(!JSON.stringify(out).includes(KEY), 'il valore non deve tornare al client');
    assert.match(out.result.echo, /REDACTED:REMOTE_MCP/);
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/mcp-http: una notifica (202) torna senza corpo', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const r = await post(url, 'NOTIFY', 'tok-mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(r.status, 202);
    assert.equal(await r.text(), '');
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/mcp-http: corpo oltre 1 MiB → 400, nessuna richiesta a monte', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const big = JSON.stringify({ id: 1, pad: 'x'.repeat(1024 * 1024 + 10) });
    const r = await post(url, 'REMOTE_MCP', 'tok-mcp', big);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, 'BAD_REQUEST');
    assert.equal(upstream.seen.length, 0);
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/mcp-http: segreto non concesso → 403, non dichiarato per MCP HTTP → 409', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const denied = await post(url, 'REMOTE_MCP', 'tok-other', { id: 1 });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, 'FORBIDDEN');
    assert.equal((await post(url, 'REMOTE_MCP', 'tok-other', { id: 1 })).status, 403);
    assert.equal((await post(url, 'NOT_FOUND_TOKEN', 'tok-mcp', { id: 1 })).status, 404, 'nome non registrato');
    // due percorsi: il client non sceglie la destinazione
    const two = await post(url, 'TWO_PATHS', 'tok-two', { id: 1 });
    assert.equal(two.status, 409);
    assert.equal((await two.json()).error.code, 'USAGE_UNDECLARED');
    // autenticazione in query: non è un MCP HTTP valido
    const query = await post(url, 'QUERY_AUTH', 'tok-two', { id: 1 });
    assert.equal(query.status, 409);
    assert.equal(upstream.seen.length, 0);
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('/v1/mcp-http: GET → 405, upstream spento → 502', async () => {
  const { broker, upstream, url } = await boot();
  try {
    const get = await fetch(`${url}/v1/mcp-http/REMOTE_MCP`, { headers: { authorization: 'Bearer tok-mcp' } });
    assert.equal(get.status, 405);
    await upstream.close();
    const down = await post(url, 'REMOTE_MCP', 'tok-mcp', { id: 1 });
    assert.equal(down.status, 502);
    assert.equal((await down.json()).error.code, 'UPSTREAM_ERROR');
  } finally {
    await broker.close();
  }
});

test('/v1/mcp-http: il registro dice orchestrator e non contiene il valore', async () => {
  const { broker, upstream, url, home } = await boot();
  try {
    const { token } = addOrchestratorToken(home);
    grantOrchestrator(home, ['REMOTE_MCP']);
    const r = await post(url, 'REMOTE_MCP', token, { id: 1 });
    assert.equal(r.status, 200, await r.clone().text());
    const entries = readAudit(home, 50).filter((e) => e.action === 'mcp' && e.secret === 'REMOTE_MCP');
    assert.ok(entries.some((e) => e.client === 'orchestrator' && e.team === undefined && e.result === 'ok'));
    assert.ok(!JSON.stringify(entries).includes(KEY));
  } finally {
    await broker.close();
    await upstream.close();
  }
});

// --- t79: segreto `mcp` ristretto al telefono, riservato ai singoli ruoli ---

const ARC_TOOLS = [ARC_LIST, ARC_ACTION];

async function arcBoot(legacyAllow) {
  // il telefono finto è su loopback: qui conta il filtro dei tool e il permesso del ruolo
  const upstream = await startArcMcp({ extraTools: ['android_send_intent'] });
  const home = mkdtempSync(join(tmpdir(), 'ysecret-arc-'));
  const data = emptyVault();
  data.secrets.ANDROID_PHONE = normalizeSecret('ANDROID_PHONE', {
    kind: 'api',
    origin: upstream.origin,
    auth: { type: 'header', name: 'Authorization', scheme: 'Bearer' },
    key: KEY,
    allow: { methods: ['POST'], paths: ['/mcp'] },
    allowPrivate: true,
    mcp: { tools: ARC_TOOLS, agentOnly: true },
  });
  // un token del team con "*" e un ruolo autorizzato: due identità, due esiti
  data.tokens['team-star'] = { hash: hashToken('tok-star'), allow: ['*'], createdAt: new Date().toISOString() };
  if (legacyAllow) data.tokens['legacy'] = { hash: hashToken('tok-legacy'), allow: legacyAllow, createdAt: new Date().toISOString() };
  writeVault(home, PASS, data);
  const backend = addAgentToken(home, 'dev/backend').token;
  grantAgent(home, 'dev/backend', ['ANDROID_PHONE']);
  // secondo ruolo dello stesso team, senza grant: non deve vedere né usare il telefono
  const frontend = addAgentToken(home, 'dev/frontend').token;
  const broker = await startBroker({ home, passphrase: PASS, port: 0, socketPath: null });
  return { home, upstream, broker, url: `http://127.0.0.1:${broker.port}`, backend, frontend, legacy: legacyAllow ? 'tok-legacy' : null };
}

test('mcp ristretto: due soli tool visibili, un tool estraneo non arriva al telefono', async () => {
  const { broker, upstream, url, backend } = await arcBoot();
  try {
    const list = await post(url, 'ANDROID_PHONE', backend, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.equal(list.status, 200, await list.clone().text());
    const names = (await list.json()).result.tools.map((t) => t.name);
    assert.deepEqual(names, ARC_TOOLS, 'il tool estraneo non deve essere mostrato');
    assert.equal(upstream.calls.filter((c) => c.name === 'tools/call').length, 0);

    // tool fuori elenco: negato prima dell'upstream
    for (const name of ['android_send_intent', 'android_device_shell']) {
      const denied = await post(url, 'ANDROID_PHONE', backend, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name, arguments: {} } });
      assert.equal(denied.status, 403, name);
      assert.equal((await denied.json()).error.code, 'FORBIDDEN');
    }
    assert.equal(upstream.calls.filter((c) => c.name === 'tools/call').length, 0, 'nessuna chiamata a monte');

    // i due tool dichiarati si possono usare
    const allowed = await post(url, 'ANDROID_PHONE', backend, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: ARC_LIST, arguments: { package_name: 'com.banca.app', limit: 50 } } });
    assert.equal(allowed.status, 200, await allowed.clone().text());
    assert.deepEqual(upstream.calls.map((c) => c.name), [ARC_LIST]);
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('mcp ristretto: un token legacy di vault.tokens con il nome esatto resta fuori', async () => {
  const { broker, url, upstream, legacy } = await arcBoot(['ANDROID_PHONE']);
  try {
    const secrets = await fetch(`${url}/v1/secrets`, { headers: { authorization: `Bearer ${legacy}` } });
    assert.deepEqual((await secrets.json()).secrets, [], 'il token legacy non vede il segreto riservato');
    for (const method of ['tools/list', 'tools/call']) {
      const body = { jsonrpc: '2.0', id: 1, method };
      if (method === 'tools/call') body.params = { name: ARC_LIST, arguments: {} };
      const denied = await post(url, 'ANDROID_PHONE', legacy, body);
      assert.equal(denied.status, 403, method);
      assert.equal((await denied.json()).error.code, 'FORBIDDEN');
    }
    assert.deepEqual(upstream.calls, [], 'nessuna chiamata al telefono');
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('mcp ristretto: il team con il nome esatto nel grant non apre il segreto', async () => {
  const { home, broker, url, upstream } = await arcBoot();
  try {
    // grant team preesistente, poi il segreto è diventato agentOnly
    const teamToken = addTeamToken(home, 'dev').token;
    grant(home, 'dev', ['ANDROID_PHONE']);
    assert.deepEqual(loadPolicy(home).teams.dev.secrets, ['ANDROID_PHONE']);
    const teamSecrets = await fetch(`${url}/v1/secrets`, { headers: { authorization: `Bearer ${teamToken}` } });
    assert.deepEqual((await teamSecrets.json()).secrets, [], 'grant team per nome non basta');
    const teamCall = await post(url, 'ANDROID_PHONE', teamToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(teamCall.status, 403);
    assert.equal((await teamCall.json()).error.code, 'FORBIDDEN');
  } finally {
    await broker.close();
    await upstream.close();
  }
});

test('mcp ristretto: il team con "*" non lo vede e non lo usa; la revoca del ruolo chiude subito', async () => {
  const { home, broker, url, backend, frontend, upstream } = await arcBoot();
  try {
    // il team vede solo i suoi segreti: questo è riservato al ruolo
    const teamSecrets = await fetch(`${url}/v1/secrets`, { headers: { authorization: 'Bearer tok-star' } });
    const teamNames = (await teamSecrets.json()).secrets.map((s) => s.name);
    assert.deepEqual(teamNames, [], 'il team con "*" non deve vedere il segreto riservato');
    const teamCall = await post(url, 'ANDROID_PHONE', 'tok-star', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(teamCall.status, 403);
    assert.equal((await teamCall.json()).error.code, 'FORBIDDEN');

    // il ruolo autorizzato lo vede
    const roleSecrets = await fetch(`${url}/v1/secrets`, { headers: { authorization: `Bearer ${backend}` } });
    assert.deepEqual((await roleSecrets.json()).secrets.map((s) => s.name), ['ANDROID_PHONE']);

    // un altro ruolo dello stesso team non eredita il grant: il permesso è del ruolo, non del team
    const otherRole = await fetch(`${url}/v1/secrets`, { headers: { authorization: `Bearer ${frontend}` } });
    assert.deepEqual((await otherRole.json()).secrets, []);
    const otherCall = await post(url, 'ANDROID_PHONE', frontend, { jsonrpc: '2.0', id: 9, method: 'tools/list' });
    assert.equal(otherCall.status, 403);
    assert.equal((await otherCall.json()).error.code, 'FORBIDDEN');

    // /v1/http non aggira il filtro dei tool
    const bypass = await fetch(`${url}/v1/http`, {
      method: 'POST',
      headers: { authorization: `Bearer ${backend}`, 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'ANDROID_PHONE', method: 'POST', path: '/mcp' }),
    });
    assert.equal(bypass.status, 409);
    assert.equal((await bypass.json()).error.code, 'USAGE_UNDECLARED');

    // revoca immediata, senza riavviare il broker
    revokeAgent(home, 'dev/backend', ['ANDROID_PHONE']);
    const revoked = await post(url, 'ANDROID_PHONE', backend, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(revoked.status, 403);
    const after = await fetch(`${url}/v1/secrets`, { headers: { authorization: `Bearer ${backend}` } });
    assert.deepEqual((await after.json()).secrets, []);
  } finally {
    await broker.close();
    await upstream.close();
  }
});

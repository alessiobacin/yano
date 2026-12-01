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
import { addOrchestratorToken, grantOrchestrator } from '../lib/broker/policy.mjs';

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

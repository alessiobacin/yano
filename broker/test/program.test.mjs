// Programmi che pretendono la variabile: li avvia il broker col segreto nel loro ambiente.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeVault, emptyVault } from '../lib/vault.mjs';
import { normalizeSecret } from '../lib/model.mjs';
import { hashToken } from '../lib/broker/auth.mjs';
import { readAudit } from '../lib/audit.mjs';
import { startBroker } from '../lib/broker/server.mjs';

const PASS = 'passphrase-di-prova';
const VALUE = 'Fake-Program-Secret-42';

function scripts() {
  const dir = mkdtempSync(join(tmpdir(), 'ysecret-program-'));
  const exec = join(dir, 'print-env');
  writeFileSync(
    exec,
    '#!/usr/bin/env node\n' +
      'process.stdout.write(`var=${process.env.FAKE_TOKEN || ""} args=${process.argv.slice(2).join(",")} env=${Object.keys(process.env).sort().join(",")}\\n`);\n' +
      'process.stderr.write(`stderr=${process.env.FAKE_TOKEN || ""}\\n`);\n',
  );
  const mcp = join(dir, 'fake-mcp');
  writeFileSync(
    mcp,
    '#!/usr/bin/env node\n' +
      'const readline = require("node:readline");\n' +
      'process.stdout.write("riga non json\\n");\n' +
      'const rl = readline.createInterface({ input: process.stdin });\n' +
      'rl.on("line", (line) => {\n' +
      '  const msg = JSON.parse(line);\n' +
      '  if (msg.id === undefined) return;\n' +
      '  const result = msg.method === "initialize" ? { protocolVersion: "2024-11-05", serverInfo: { name: "finto", version: "1" } } : { tools: [] };\n' +
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ...result, seen: process.env.FAKE_TOKEN } }) + "\\n");\n' +
      '});\n',
  );
  const dead = join(dir, 'dead-mcp');
  writeFileSync(dead, '#!/usr/bin/env node\nprocess.exit(1);\n');
  chmodSync(exec, 0o755);
  chmodSync(mcp, 0o755);
  chmodSync(dead, 0o755);
  return { exec, mcp, dead };
}

async function boot() {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-prog-home-'));
  const { exec, mcp, dead } = scripts();
  const data = emptyVault();
  data.secrets.EXEC = normalizeSecret('EXEC', {
    kind: 'generic', value: VALUE,
    use: { type: 'program', mode: 'exec', command: exec, args: ['fisso'], env: 'FAKE_TOKEN', allowArgs: ['--ok'] },
  });
  data.secrets.MCP = normalizeSecret('MCP', {
    kind: 'generic', value: VALUE,
    use: { type: 'program', mode: 'mcp', command: mcp, args: [], env: 'FAKE_TOKEN' },
  });
  data.secrets.CUSTODITO = normalizeSecret('CUSTODITO', { kind: 'generic', value: VALUE });
  data.secrets.MORTO = normalizeSecret('MORTO', {
    kind: 'generic', value: VALUE,
    use: { type: 'program', mode: 'mcp', command: dead, args: [], env: 'FAKE_TOKEN' },
  });
  data.tokens['agent-prog'] = { hash: hashToken('tok-prog'), allow: ['EXEC', 'MCP', 'CUSTODITO', 'MORTO'], createdAt: new Date().toISOString() };
  data.tokens['agent-altro'] = { hash: hashToken('tok-altro'), allow: ['EXEC'], createdAt: new Date().toISOString() };
  writeVault(home, PASS, data);
  const broker = await startBroker({ home, passphrase: PASS, port: 0, socketPath: null });
  return { home, broker, url: `http://127.0.0.1:${broker.port}` };
}

const post = (url, path, token, body) =>
  fetch(url + path, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

function frames(text) {
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('/v1/program: esegue il comando dichiarato, ambiente minimo, output redatto', async () => {
  const { broker, url } = await boot();
  try {
    const r = await post(url, '/v1/program', 'tok-prog', { secret: 'EXEC', args: ['--ok'] });
    assert.equal(r.status, 200, await r.clone().text());
    const text = await r.text();
    assert.ok(!text.includes(VALUE), 'valore in chiaro nello stream');
    const all = frames(text);
    const out = all.filter((f) => f.type === 'stdout').map((f) => f.data).join('');
    assert.match(out, /REDACTED:EXEC/);
    // solo gli argomenti dichiarati + quelli ammessi, niente shell
    assert.match(out, /args=fisso,--ok/);
    assert.match(out, /env=FAKE_TOKEN,PATH/);
    assert.deepEqual(all.find((f) => f.type === 'exit'), { type: 'exit', code: 0 });
    const err = all.filter((f) => f.type === 'stderr').map((f) => f.data).join('');
    assert.match(err, /REDACTED:EXEC/);
  } finally {
    await broker.close();
  }
});

test('/v1/program: un argomento non in allowArgs → 403 FORBIDDEN_ARG, nessuna esecuzione', async () => {
  const { broker, url } = await boot();
  try {
    const r = await post(url, '/v1/program', 'tok-prog', { secret: 'EXEC', args: ['--ok', '--male'] });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error.code, 'FORBIDDEN_ARG');
  } finally {
    await broker.close();
  }
});

test('/v1/program e /v1/mcp: generic senza use → 409 USAGE_UNDECLARED', async () => {
  const { broker, url } = await boot();
  try {
    for (const [path, body] of [
      ['/v1/program', { secret: 'CUSTODITO' }],
      ['/v1/http', { secret: 'CUSTODITO', path: '/' }],
      ['/v1/db', { secret: 'CUSTODITO', op: 'query', sql: 'select 1' }],
      ['/v1/mcp/CUSTODITO', { jsonrpc: '2.0', id: 1, method: 'initialize' }],
    ]) {
      const r = await post(url, path, 'tok-prog', body);
      assert.equal(r.status, 409, path);
      assert.equal((await r.json()).error.code, 'USAGE_UNDECLARED', path);
    }
    const listed = await fetch(url + '/v1/secrets', { headers: { authorization: 'Bearer tok-prog' } });
    const { secrets } = await listed.json();
    assert.equal(secrets.find((s) => s.name === 'CUSTODITO').usable, false);
    assert.equal(secrets.find((s) => s.name === 'EXEC').use.mode, 'exec');
  } finally {
    await broker.close();
  }
});

test('/v1/mcp/<segreto>: ponte JSON-RPC col segreto nell ambiente del programma', async () => {
  const { broker, url, home } = await boot();
  try {
    const init = await post(url, '/v1/mcp/MCP', 'tok-prog', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.status, 200, await init.clone().text());
    const text = await init.text();
    assert.ok(!text.includes(VALUE), 'valore in chiaro nella risposta MCP');
    const reply = JSON.parse(text);
    assert.equal(reply.id, 1);
    assert.equal(reply.result.protocolVersion, '2024-11-05');
    assert.match(reply.result.seen, /REDACTED:(EXEC|MCP)/);

    const list = await post(url, '/v1/mcp/MCP', 'tok-prog', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(JSON.parse(await list.text()).id, 2);

    // la notifica non ha id: 202 senza body
    const note = await post(url, '/v1/mcp/MCP', 'tok-prog', { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(note.status, 202);

    // una riga non JSON finisce nel registro, redatta
    const log = readAudit(home, 100).filter((e) => e.action === 'mcp' && e.result === 'output');
    assert.ok(log.some((e) => /riga non json/.test(e.line)));
    assert.ok(!JSON.stringify(readAudit(home, 100)).includes(VALUE));
  } finally {
    await broker.close();
  }
});

test('/v1/program e /v1/mcp: un team senza il segreto → 403 FORBIDDEN', async () => {
  const { broker, url } = await boot();
  try {
    const prog = await post(url, '/v1/program', 'tok-altro', { secret: 'MCP' });
    assert.equal(prog.status, 403);
    const mcp = await post(url, '/v1/mcp/MCP', 'tok-altro', { jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.equal(mcp.status, 403);
  } finally {
    await broker.close();
  }
});

test('/v1/mcp: un programma che muore subito dà 502 e non fa cadere il broker', async () => {
  const { broker, url } = await boot();
  try {
    for (let i = 0; i < 3; i++) {
      const r = await post(url, '/v1/mcp/MORTO', 'tok-prog', { jsonrpc: '2.0', id: i + 1, method: 'initialize' });
      assert.equal(r.status, 502, `giro ${i + 1}`);
      assert.equal((await r.json()).error.code, 'UPSTREAM_ERROR');
    }
    const health = await fetch(url + '/v1/health', { headers: { authorization: 'Bearer tok-prog' } });
    assert.equal(health.status, 200, 'il broker deve restare vivo');
  } finally {
    await broker.close();
  }
});

test('McpProxy: stdin EPIPE ferma quella richiesta e non butta giù il broker', async () => {
  const { McpProxy } = await import('../lib/broker/program.mjs');
  const { EventEmitter } = await import('node:events');
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.write = () => {
    const e = new Error('write EPIPE');
    e.code = 'EPIPE';
    child.stdin.emit('error', e);
    return false;
  };
  const proxy = new McpProxy({ home: tmpdir(), spawn: () => child });
  const secret = { kind: 'generic', value: 'v', use: { type: 'program', mode: 'mcp', command: process.execPath, args: [], env: 'FAKE_TOKEN' } };
  await assert.rejects(() => proxy.call('X', secret, { jsonrpc: '2.0', id: 1, method: 'initialize' }), /stdin/);
  await assert.rejects(() => proxy.call('X', secret, { jsonrpc: '2.0', method: 'notifications/initialized' }), /stdin/);
  proxy.close();
});

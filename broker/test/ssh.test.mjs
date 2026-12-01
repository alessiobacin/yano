import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeVault, emptyVault } from '../lib/vault.mjs';
import { normalizeSecret } from '../lib/model.mjs';
import { hashToken } from '../lib/broker/auth.mjs';
import { startBroker } from '../lib/broker/server.mjs';
import { startFakeSsh, clientKeyPair } from './helpers/fakessh.mjs';
import { createHost } from './helpers/fakehost.mjs';
import { openSession } from '../lib/broker/ssh.mjs';
import { setupAgents } from './helpers/agenttoken.mjs';

const PASS = 'passphrase-di-prova';
const SSH_PW = 'Ssh-Test-Pw-123';
const TOKEN = 'tok-agent';

async function scenario(sshSecret, { knownHostsFor } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-ssh-'));
  const data = emptyVault();
  data.secrets.prod = normalizeSecret('prod', sshSecret);
  writeVault(home, PASS, data);
  setupAgents(home, { 'dev/ssh': { token: TOKEN, secrets: ['*'] } });
  if (knownHostsFor) writeFileSync(join(home, 'known_hosts'), knownHostsFor + '\n', { mode: 0o600 });
  const broker = await startBroker({ home, passphrase: PASS, port: 0 });
  return { home, broker, url: `http://127.0.0.1:${broker.port}` };
}

const frames = async (res) => {
  const text = await res.text();
  return { text, list: text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
};

/** Gli errori prima dello stream sono JSON con lo status del contratto; i frame sono NDJSON. */
async function ssh(url, body) {
  const res = await fetch(url + '/v1/ssh', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  let list = [];
  try {
    json = JSON.parse(text);
  } catch {
    list = text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }
  return { res, status: res.status, text, json, list };
}

test('ssh con password: comando eseguito, exit code consegnato, valore redatto anche se il server lo rimanda', async () => {
  const sshd = await startFakeSsh({ password: SSH_PW });
  const { broker, url, home } = await scenario(
    { kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'deploy', auth: { type: 'password', password: SSH_PW } },
    { knownHostsFor: sshd.knownHostsLine() },
  );
  try {
    const ok = await ssh(url, { secret: 'prod', argv: ['echo', 'ciao mondo'] });
    assert.equal(ok.res.status, 200);
    assert.ok(ok.list.some((f) => f.type === 'stdout' && f.data.includes('ran:echo') && f.data.includes('ciao mondo')));
    assert.equal(ok.list.at(-1).type, 'exit');
    assert.equal(ok.list.at(-1).code, 0);

    const leaked = await ssh(url, { secret: 'prod', argv: ['leak'] });
    assert.ok(!leaked.text.includes(SSH_PW), 'la password non deve comparire nello stream');
    assert.ok(leaked.text.includes('[REDACTED:prod]'));
    assert.ok(leaked.list.some((f) => f.type === 'stderr' && f.data.includes('[REDACTED:prod]')));

    const failed = await ssh(url, { secret: 'prod', argv: ['fail'] });
    assert.equal(failed.list.at(-1).code, 3);

    // nessun valore in registro né su disco
    const audit = readFileSync(join(home, 'audit.log'), 'utf8');
    assert.ok(!audit.includes(SSH_PW));
    assert.ok(audit.includes('"action":"ssh"'));
    assert.ok(audit.includes('"result":"ok"'));
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('ssh con chiave privata: autenticazione e comando', async () => {
  const sshd = await startFakeSsh({ acceptKey: true });
  const keys = clientKeyPair();
  const { broker, url } = await scenario(
    { kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'deploy', auth: { type: 'key', privateKey: keys.private } },
    { knownHostsFor: sshd.knownHostsLine() },
  );
  try {
    const r = await ssh(url, { secret: 'prod', argv: ['uptime'] });
    assert.equal(r.res.status, 200);
    assert.ok(r.list.some((f) => f.type === 'stdout' && f.data.includes('ran:uptime')));
    assert.ok(!r.text.includes(keys.private.slice(0, 30)));
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('host key non nota: rifiuto, nessuna accettazione automatica', async () => {
  const sshd = await startFakeSsh({ password: SSH_PW });
  const { broker, url } = await scenario({
    kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'deploy', auth: { type: 'password', password: SSH_PW },
  });
  try {
    const r = await ssh(url, { secret: 'prod', argv: ['id'] });
    assert.equal(r.status, 424, r.text);
    assert.equal(r.json.error.code, 'UNKNOWN_HOST_KEY');
    // il messaggio dice il comando yano da lanciare, non quello del broker
    assert.match(r.json.error.message, /yano vault hostkey add/);
    assert.equal(sshd.seen.length, 0, 'il broker non deve nemmeno tentare la connessione');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('host key diversa da quella nota: rifiuto', async () => {
  const sshd = await startFakeSsh({ password: SSH_PW });
  const other = await startFakeSsh({ password: SSH_PW });
  const { broker, url } = await scenario(
    { kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'deploy', auth: { type: 'password', password: SSH_PW } },
    { knownHostsFor: `[127.0.0.1]:${sshd.port} ssh-ed25519 ${other.keyB64}` },
  );
  try {
    const r = await ssh(url, { secret: 'prod', argv: ['id'] });
    assert.equal(r.status, 424, r.text);
    assert.equal(r.json.error.code, 'HOST_KEY_MISMATCH');
  } finally {
    await broker.close();
    await sshd.close();
    await other.close();
  }
});

test('password errata: SSH_AUTH_FAILED, nessun valore in uscita', async () => {
  const sshd = await startFakeSsh({ password: 'la-password-giusta' });
  const { broker, url } = await scenario(
    { kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'deploy', auth: { type: 'password', password: SSH_PW } },
    { knownHostsFor: sshd.knownHostsLine() },
  );
  try {
    const r = await ssh(url, { secret: 'prod', argv: ['id'] });
    assert.equal(r.status, 502, r.text);
    assert.equal(r.json.error.code, 'SSH_AUTH_FAILED');
    assert.ok(!r.text.includes(SSH_PW));
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('host o utente diversi da quelli registrati non sono ottenibili dal client', async () => {
  const sshd = await startFakeSsh({ password: SSH_PW });
  const { broker, url } = await scenario(
    { kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'deploy', auth: { type: 'password', password: SSH_PW } },
    { knownHostsFor: sshd.knownHostsLine() },
  );
  try {
    // il client prova a imporre host/utente/opzioni: i campi sono ignorati
    const r = await ssh(url, { secret: 'prod', argv: ['id'], host: 'evil.test', user: 'root', port: 22, options: ['-oProxyCommand=x'] });
    assert.equal(r.res.status, 200);
    assert.ok(sshd.seen.length >= 1);
    assert.deepEqual([...new Set(sshd.seen.map((s) => s.username))], ['deploy'], 'utente sempre quello registrato');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('timeoutMs vale anche per un comando che non termina, non solo per il connect', async () => {
  const sshd = await startFakeSsh({ password: SSH_PW });
  const { broker, url } = await scenario(
    { kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'deploy', auth: { type: 'password', password: SSH_PW } },
    { knownHostsFor: sshd.knownHostsLine() },
  );
  try {
    const started = Date.now();
    const r = await ssh(url, { secret: 'prod', argv: ['hang'], timeoutMs: 700 });
    const elapsed = Date.now() - started;
    assert.equal(r.status, 504, r.text);
    assert.equal(r.json.error.code, 'TIMEOUT');
    assert.ok(elapsed < 5000, `timeout troppo lento: ${elapsed}ms`);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('sudo con password e stdin del comando: prima la password, poi il contenuto', async () => {
  const fake = createHost({ sudoPassword: SSH_PW });
  const sshd = await startFakeSsh({ user: ['ubuntu'], password: SSH_PW, onCommand: fake.onCommand });
  const home = mkdtempSync(join(tmpdir(), 'ysecret-stdin-'));
  writeFileSync(join(home, 'known_hosts'), sshd.knownHostsLine() + '\n', { mode: 0o600 });
  const secret = {
    kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'ubuntu',
    auth: { type: 'password', password: SSH_PW }, sudo: { mode: 'password', password: SSH_PW },
  };
  const session = await openSession({ secret, home, as: 'admin' });
  try {
    const r = await session.run('cat > /tmp/yano-test', { stdin: 'contenuto\n' });
    assert.equal(r.code, 0, r.stderr);
    // il file non deve contenere la password: la prima riga la consuma sudo
    assert.equal(fake.read('/tmp/yano-test').content, 'contenuto\n');
  } finally {
    session.close();
    await sshd.close();
  }
});

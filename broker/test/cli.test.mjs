import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeVault, emptyVault } from '../lib/vault.mjs';
import { normalizeSecret } from '../lib/model.mjs';
import { hashToken } from '../lib/broker/auth.mjs';
import { setupAgents } from './helpers/agenttoken.mjs';
import { startBroker } from '../lib/broker/server.mjs';
import { startFakeSsh } from './helpers/fakessh.mjs';
import { startSite } from './helpers/fakesite.mjs';

const BIN = join(import.meta.dirname, '..', 'bin', 'ysecret.mjs');
const PASS = 'passphrase-di-prova';
const SSH_PW = 'Ssh-Cli-Pw-789';
const WEB_PW = 'Web-Cli-Pw-321';
const TOKEN = 'tok-cli';

function run(args, { home, input, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, YSECRET_HOME: home, YSECRET_PASSPHRASE: PASS, ...env },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.stdin.end(input ?? '');
    child.on('close', (code) => resolve({ code, out, err, all: out + err }));
  });
}

const obscuraPath = [
  process.env.YSECRET_OBSCURA_PATH,
  join(process.env.YSECRET_HOME || join(homedir(), '.ysecret'), 'engines', 'obscura-0.2.7', 'obscura'),
  '/tmp/obsarm/obscura',
].find((p) => p && existsSync(p));

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-cli-'));
  writeVault(home, PASS, emptyVault());
  return home;
}

test('add con inserimento nascosto (stdin): salvato, elencato, mai stampato', async () => {
  const home = freshHome();
  const add = await run(['add', 'prod', '--kind', 'ssh', '--host', '127.0.0.1', '--port', '22', '--user', 'deploy', '--auth', 'password', '--password-stdin'], {
    home,
    input: SSH_PW + '\n',
  });
  assert.equal(add.code, 0, add.all);
  assert.ok(!add.all.includes(SSH_PW), 'la password non deve essere stampata');
  assert.ok(!readFileSync(join(home, 'vault.enc'), 'utf8').includes(SSH_PW), 'la password non deve essere in chiaro su disco');
  assert.equal(statSync(join(home, 'vault.enc')).mode & 0o777, 0o600);

  const list = await run(['list'], { home });
  assert.equal(list.code, 0, list.all);
  assert.match(list.out, /prod\tssh\tdeploy@127\.0\.0\.1:22/);
  assert.ok(!list.all.includes(SSH_PW));
});

test('ssh dalla CLI: esegue tramite broker, valore oscurato, exit code propagato', async () => {
  const sshd = await startFakeSsh({ password: SSH_PW });
  const home = freshHome();
  writeVault(home, PASS, {
    version: 1,
    secrets: {
      prod: normalizeSecret('prod', { kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'deploy', auth: { type: 'password', password: SSH_PW } }),
    },
  });
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(home, 'known_hosts'), sshd.knownHostsLine() + '\n');
  setupAgents(home, { 'dev/cli': { token: TOKEN, secrets: ['*'], web: true } });
  const broker = await startBroker({ home, passphrase: PASS, port: 0 });
  try {
    const ok = await run(['ssh', 'prod', '--', 'echo', 'ciao'], { home, env: { YSECRET_TOKEN: TOKEN } });
    assert.equal(ok.code, 0, ok.all);
    assert.match(ok.out, /ran:echo/);

    const leak = await run(['ssh', 'prod', '--', 'leak'], { home, env: { YSECRET_TOKEN: TOKEN } });
    assert.equal(leak.code, 0, leak.all);
    assert.ok(!leak.all.includes(SSH_PW), 'nessun valore in stdout/stderr');
    assert.match(leak.all, /\[REDACTED:prod\]/);

    const fail = await run(['ssh', 'prod', '--', 'fail'], { home, env: { YSECRET_TOKEN: TOKEN } });
    assert.equal(fail.code, 3, 'exit code remoto propagato');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('senza token il client non può usare i segreti', async () => {
  const home = freshHome();
  const r = await run(['ssh', 'prod', '--', 'id'], { home });
  assert.equal(r.code, 1);
  assert.match(r.err, /YSECRET_TOKEN/);
});

test('il token non può amministrare: add/rm richiedono la passphrase locale', async () => {
  const home = freshHome();
  const r = await run(['add', 'x', '--kind', 'ssh'], { home, env: { YSECRET_PASSPHRASE: 'sbagliata-123' } });
  assert.equal(r.code, 1);
  assert.match(r.err, /passphrase errata|UNAUTHORIZED/);
});

test('login dalla CLI: --out con sessione 0600 e senza password', { skip: !obscuraPath && 'motore obscura assente' }, async () => {
  process.env.YSECRET_OBSCURA_PATH = obscuraPath; // il broker di prova gira in questo processo
  const site = await startSite({ mode: 'ok' });
  const home = freshHome();
  writeVault(home, PASS, {
    version: 1,
    secrets: {
      bank: normalizeSecret('bank', {
        kind: 'web',
        origin: site.origin,
        loginUrl: `${site.origin}/login`,
        fields: { user: '#email', pass: '#password', submit: '#submit' },
        username: 'agente@example.test',
        password: WEB_PW,
      }),
    },
  });
  setupAgents(home, { 'dev/cli': { token: TOKEN, secrets: ['*'], web: true } });
  const broker = await startBroker({ home, passphrase: PASS, port: 0 });
  const out = join(home, 'sessione.json');
  try {
    const r = await run(['login', 'bank', '--out', out], { home, env: { YSECRET_TOKEN: TOKEN, YSECRET_OBSCURA_PATH: obscuraPath } });
    assert.equal(r.code, 0, r.all);
    assert.ok(!r.all.includes(WEB_PW));
    assert.equal(statSync(out).mode & 0o777, 0o600);
    const state = JSON.parse(readFileSync(out, 'utf8'));
    assert.ok(state.cookies.some((c) => c.name === 'sid'));
    assert.ok(state.origins.some((o) => o.origin === site.origin));
    assert.ok(!readFileSync(out, 'utf8').includes(WEB_PW));
  } finally {
    await broker.close();
    await site.close();
  }
});

test('token add scrive policy e hash, stampa il token una volta; rm revoca token e permessi', async () => {
  const home = freshHome();
  const addSecret = await run(
    ['add', 'prod', '--kind', 'ssh', '--host', '127.0.0.1', '--port', '22', '--user', 'deploy', '--auth', 'password', '--password-stdin'],
    { home, input: SSH_PW + '\n' },
  );
  assert.equal(addSecret.code, 0, addSecret.all);

  // l'identità è una coppia: un client senza "/" non esiste più
  const oldStyle = await run(['token', 'add', 'agent-ci', '--allow', 'prod'], { home });
  assert.notEqual(oldStyle.code, 0);
  assert.match(oldStyle.all, /il permesso è dell'agente: usa <team>\/<agente>/);

  const addToken = await run(['token', 'add', 'dev/ci', '--allow', 'prod'], { home });
  assert.equal(addToken.code, 0, addToken.all);
  const token = addToken.out.trim().split('\n')[1];
  assert.ok(token && token.length > 20);
  // il permesso vive nella policy, l'hash nei token: niente più token dentro la cassaforte
  const policy = JSON.parse(readFileSync(join(home, 'policy.json'), 'utf8'));
  assert.deepEqual(policy.agents['dev/ci'], { secrets: ['prod'], web: false });
  const tokens = JSON.parse(readFileSync(join(home, 'tokens.json'), 'utf8'));
  assert.equal(tokens.agents['dev/ci'].hash.length, 64);
  assert.ok(!JSON.stringify(tokens).includes(token), 'il token in chiaro non sta nel file');
  const vaultData = readFileSync(join(home, 'vault.enc'), 'utf8');
  assert.ok(!vaultData.includes('agent-ci'), 'nessun token cliente dentro la cassaforte');

  const audit = await run(['audit', '5'], { home });
  assert.equal(audit.code, 0, audit.all);

  const rmToken = await run(['token', 'rm', 'dev/ci'], { home });
  assert.equal(rmToken.code, 0, rmToken.all);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'policy.json'), 'utf8')).agents['dev/ci'].secrets, []);
  assert.equal(JSON.parse(readFileSync(join(home, 'tokens.json'), 'utf8')).agents['dev/ci'], undefined);

  const rmSecret = await run(['rm', 'prod'], { home });
  assert.equal(rmSecret.code, 0, rmSecret.all);
  const list = await run(['list'], { home });
  assert.match(list.out, /nessun segreto/);
});

test('la password da stdin è conservata esattamente, spazi compresi', async () => {
  const home = freshHome();
  const spaced = '  pw con spazi  ';
  const r = await run(
    ['add', 'spazi', '--kind', 'ssh', '--host', '127.0.0.1', '--port', '22', '--user', 'deploy', '--auth', 'password', '--password-stdin'],
    { home, input: spaced + '\n' },
  );
  assert.equal(r.code, 0, r.all);
  const { loadVault } = await import('../lib/vault.mjs');
  assert.equal(loadVault(home, PASS).secrets.spazi.auth.password, spaced);
  assert.ok(!r.all.includes(spaced.trim()));
});

test('host key ignota: la CLI esce con errore chiaro e senza valori', async () => {
  const sshd = await startFakeSsh({ password: SSH_PW });
  const home = freshHome();
  writeVault(home, PASS, {
    version: 1,
    secrets: {
      prod: normalizeSecret('prod', { kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'deploy', auth: { type: 'password', password: SSH_PW } }),
    },
  });
  setupAgents(home, { 'dev/cli': { token: TOKEN, secrets: ['*'], web: true } });
  const broker = await startBroker({ home, passphrase: PASS, port: 0 });
  try {
    const r = await run(['ssh', 'prod', '--', 'id'], { home, env: { YSECRET_TOKEN: TOKEN } });
    assert.equal(r.code, 1, r.all);
    assert.match(r.err, /UNKNOWN_HOST_KEY/);
    assert.match(r.err, /hostkey add/);
    assert.ok(!r.all.includes(SSH_PW));
  } finally {
    await broker.close();
    await sshd.close();
  }
});

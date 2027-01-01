// Capacità di un server in sola lettura: /v1/check con token host e di agente, senza scritture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyVault, writeVault } from '../lib/vault.mjs';
import { normalizeSecret, secretValues } from '../lib/model.mjs';
import { startBroker } from '../lib/broker/server.mjs';
import { addHostToken, addAgentToken, savePolicy } from '../lib/broker/policy.mjs';
import { startFakeSsh } from './helpers/fakessh.mjs';
import { createHost } from './helpers/fakehost.mjs';
import { PROFILE, generateDeployKey, renderSudoers, CTL_PATH, CTL_SCRIPT } from '../lib/broker/deploy.mjs';

const PASS = 'passphrase-di-prova';
const ADMIN_PW = 'Admin-Pw-321';
const SUDO_PW = 'Sudo-Pw-654';

/** Broker + server finto pronto (o nello stato richiesto). */
async function scenario({ host: hostState = {}, sudo = { mode: 'password', password: SUDO_PW }, deploy = true, name = 'COMMON', management } = {}) {
  const key = generateDeployKey();
  const fake = createHost({ sudoPassword: SUDO_PW, deployMarker: deploy ? '{"managedBy":"yano","user":"deploy"}' : null, ...hostState });
  const sshd = await startFakeSsh({ user: ['ubuntu', 'deploy'], password: ADMIN_PW, acceptKey: true, onCommand: fake.onCommand });
  // il server finto è "pronto": utente deploy, chiave, sudoers del profilo
  if (deploy) {
    fake.state.users.deploy = { uid: 1001, gid: 1001, home: '/home/deploy', shell: '/bin/bash', locked: true, groups: ['deploy'] };
    fake.write('/home/deploy/.ssh/authorized_keys', `${key.publicKey}\n`, 'deploy', '0600');
    fake.write('/etc/sudoers.d/yano-deploy', renderSudoers({ ...PROFILE, full: management === 'full' }), 'root', '0440');
    fake.write(CTL_PATH, CTL_SCRIPT, 'root', '0755');
    Object.assign(fake.state.appDir, { exists: true, owner: hostState.appDirOwner ?? 'deploy', group: hostState.appDirOwner ?? 'deploy', mode: '755' });
  }
  const home = mkdtempSync(join(tmpdir(), 'ysecret-check-'));
  const data = emptyVault();
  data.secrets[name] = normalizeSecret(name, {
    kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'ubuntu', auth: { type: 'password', password: ADMIN_PW },
    ...(sudo ? { sudo } : {}),
    ...(deploy ? { deploy: { privateKey: key.privateKey } } : {}),
    ...(management ? { management } : {}),
  });
  data.secrets.bank = normalizeSecret('bank', {
    kind: 'web', origin: 'https://app.example.com', loginUrl: 'https://app.example.com/login',
    fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'me', password: 'Pw-Web-123',
  });
  writeVault(home, PASS, data);
  writeFileSync(join(home, 'known_hosts'), sshd.knownHostsLine() + '\n', { mode: 0o600 });
  const host = addHostToken(home);
  const agent = addAgentToken(home, 'devops/ops');
  savePolicy(home, { agents: { 'devops/ops': { secrets: [name, 'bank'], web: false } } });
  const broker = await startBroker({ home, passphrase: PASS, port: 0 });
  return { home, fake, sshd, broker, url: `http://127.0.0.1:${broker.port}`, host, agent, key };
}

async function check(url, token, secret) {
  const res = await fetch(`${url}/v1/check`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ secret }),
  });
  const text = await res.text();
  return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

test('/v1/check su un server pronto: ok, ssh, sudo, deploy ready, nessun valore', async () => {
  const { broker, url, host, agent, sshd, fake, key } = await scenario();
  try {
    const r = await check(url, agent.token, 'COMMON');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.ssh, 'ok');
    assert.equal(r.json.sudo, 'password');
    assert.equal(r.json.deploy.state, 'ready');
    assert.equal(r.json.deploy.user, 'deploy');
    assert.deepEqual(r.json.deploy.sudo, PROFILE.sudo);
    assert.equal(r.json.reason, null);
    assert.equal(r.json.target.user, 'deploy', 'il target è l identità degli agenti');
    for (const [, value] of secretValues('COMMON', { kind: 'ssh', auth: { type: 'password', password: ADMIN_PW }, sudo: { mode: 'password', password: SUDO_PW }, deploy: { privateKey: key.privateKey } }).filter(Boolean)) {
      assert.ok(!r.text.includes(value), 'nessun valore nella risposta');
    }
    assert.ok(!r.text.includes(SUDO_PW));
    assert.ok(!r.text.includes(ADMIN_PW));
    assert.deepEqual(fake.state.writes, [], 'la rotta non scrive nulla sul server');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('/v1/check registra action check', async () => {
  const { broker, url, home, agent, sshd } = await scenario();
  try {
    await check(url, agent.token, 'COMMON');
    const log = readFileSync(join(home, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const entry = log.find((e) => e.action === 'check');
    assert.ok(entry, 'manca la riga di registro');
    assert.equal(entry.secret, 'COMMON');
    assert.equal(entry.result, 'ok');
    assert.equal(entry.team, 'devops');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('/v1/check senza utente deploy: ok falso, stato missing, comando esatto nel motivo', async () => {
  const { broker, url, agent, sshd } = await scenario({ deploy: false });
  try {
    const r = await check(url, agent.token, 'COMMON');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.deploy.state, 'absent');
    assert.match(r.json.reason, /yano server check COMMON/);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('/v1/check: utente deploy che esiste senza marker -> unmanaged, ok falso', async () => {
  const { broker, url, agent, sshd } = await scenario({ host: { deployMarker: '{"managedBy":"altro"}' } });
  try {
    const r = await check(url, agent.token, 'COMMON');
    assert.equal(r.json.deploy.state, 'unmanaged');
    assert.equal(r.json.ok, false);
    assert.match(r.json.reason, /yano server check COMMON/);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('/v1/check: server pronto ma con differenze (appDir di un altro) -> differs, ok falso', async () => {
  const { broker, url, agent, sshd } = await scenario({ host: { appDirOwner: 'root' } });
  try {
    const r = await check(url, agent.token, 'COMMON');
    assert.equal(r.json.deploy.state, 'differs');
    assert.equal(r.json.ok, false);
    assert.match(r.json.reason, /yano server check COMMON/);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('/v1/check: sudo assente -> sudo "no" e ok falso', async () => {
  const { broker, url, host, sshd } = await scenario({ sudo: null });
  try {
    const r = await check(url, host.token, 'COMMON');
    assert.equal(r.json.sudo, 'no');
    assert.equal(r.json.ok, false);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('/v1/check su segreto web: solo esistenza', async () => {
  const { broker, url, host, sshd } = await scenario();
  try {
    const r = await check(url, host.token, 'bank');
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, { name: 'bank', kind: 'web', target: { origin: 'https://app.example.com' }, ok: true, reason: null, checkedAt: r.json.checkedAt });
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('GET /v1/secrets mostra deploy come identità degli agenti e nessun valore', async () => {
  const { broker, url, host, sshd } = await scenario();
  try {
    const res = await fetch(`${url}/v1/secrets`, { headers: { authorization: `Bearer ${host.token}` } });
    const text = await res.text();
    const { secrets } = JSON.parse(text);
    const common = secrets.find((s) => s.name === 'COMMON');
    assert.deepEqual(common.target, { host: '127.0.0.1', port: sshd.port, user: 'deploy' });
    assert.equal(common.kind, 'ssh');
    assert.ok(!text.includes(ADMIN_PW) && !text.includes(SUDO_PW));
    // un segreto senza deploy resta com era (v2)
    const web = secrets.find((s) => s.name === 'bank');
    assert.deepEqual(web.target, { origin: 'https://app.example.com' });
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('/v1/check: 401 senza token, 403 su segreto non concesso, 404 su segreto inesistente, 400 senza nome', async () => {
  const { broker, url, agent, sshd } = await scenario();
  try {
    assert.equal((await check(url, 'indovinato', 'COMMON')).status, 401);
    const denied = await check(url, agent.token, 'altro-server');
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, 'FORBIDDEN');
    const missing = await check(url, agent.token, 'non-esiste');
    assert.equal([403, 404].includes(missing.status), true);
    const bad = await fetch(`${url}/v1/check`, { method: 'POST', headers: { authorization: `Bearer ${agent.token}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, 'BAD_REQUEST');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('/v1/check su un server in gestione completa: pronto anche se la cartella app è di root', async () => {
  const { broker, url, host, sshd } = await scenario({ management: 'full', host: { appDirOwner: 'root' } });
  try {
    const r = await check(url, host.token, 'COMMON');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.deploy.state, 'ready', r.text);
    assert.equal(r.json.ok, true);
  } finally {
    broker.close();
    sshd.close();
  }
});

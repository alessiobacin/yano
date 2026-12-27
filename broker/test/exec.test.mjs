import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyVault, writeVault } from '../lib/vault.mjs';
import { normalizeSecret } from '../lib/model.mjs';
import { startBroker } from '../lib/broker/server.mjs';
import { hashToken } from '../lib/broker/auth.mjs';
import { commandFromArgv } from '../lib/broker/ssh.mjs';
import { digest as digestOf } from '../../src/classify.mjs';
import { addAgentToken, addHostToken, grant, savePolicy, setWeb } from '../lib/broker/policy.mjs';
import { recordApproval } from '../lib/broker/approvals.mjs';
import { startFakeSsh, clientKeyPair } from './helpers/fakessh.mjs';

const PASS = 'passphrase-di-prova';
const SSH_PW = 'Ssh-Test-Pw-987';
const LEGACY_TOKEN = 'tok-cassaforte-legacy';

async function scenario() {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-exec-'));
  const sshd = await startFakeSsh({ password: SSH_PW });
  const data = emptyVault();
  for (const name of ['a-server', 'b-server']) {
    data.secrets[name] = normalizeSecret(name, {
      kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'deploy', auth: { type: 'password', password: SSH_PW },
    });
  }
  data.secrets.bank = normalizeSecret('bank', {
    kind: 'web', origin: 'https://app.example.com', loginUrl: 'https://app.example.com/login',
    fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'me', password: 'Pw-Web-123',
  });
  // token "legacy" dentro la cassaforte (lo creava `ysecret token add`): non deve più valere niente
  data.tokens['team:devops'] = { hash: hashToken(LEGACY_TOKEN), allow: ['*'], createdAt: new Date().toISOString() };
  writeVault(home, PASS, data);
  writeFileSync(join(home, 'known_hosts'), sshd.knownHostsLine() + '\n', { mode: 0o600 });
  // v29: due agenti, ciascuno col suo token e i suoi permessi. `a-server` è di tutti e due:
  // serve a provare che un'approvazione non si eredita; `b-server` è del solo B.
  const agentA = addAgentToken(home, 'remediation/qa');
  const agentB = addAgentToken(home, 'devops/ops');
  const host = addHostToken(home);
  savePolicy(home, {
    agents: {
      'remediation/qa': { secrets: ['a-server', 'bank'], web: true },
      'devops/ops': { secrets: ['a-server', 'b-server'], web: false },
    },
  });
  const broker = await startBroker({ home, passphrase: PASS, port: 0 });
  return { home, sshd, broker, url: `http://127.0.0.1:${broker.port}`, agentA, agentB, host };
}

test('un token della cassaforte (fuori policy) non vale niente: nessun bypass del permesso per agente', async () => {
  const { broker, url, home, sshd } = await scenario();
  try {
    // /v1/secrets: nemmeno l'elenco
    const list = await call(url, '/v1/secrets', { token: LEGACY_TOKEN });
    assert.equal(list.status, 401, 'un token fuori dalla policy non autentica');
    assert.equal(list.json.error.code, 'UNAUTHORIZED');

    // ogni endpoint: 401, non 403 e nessuna azione eseguita
    for (const path of ['/v1/exec', '/v1/ssh', '/v1/http', '/v1/db', '/v1/login', '/v1/program', '/v1/mcp/a-server']) {
      const r = await call(url, path, { token: LEGACY_TOKEN, body: { secret: 'a-server', command: 'uptime', argv: ['uptime'] } });
      assert.equal(r.status, 401, path);
      assert.equal(r.json.error.code, 'UNAUTHORIZED', path);
    }
    assert.deepEqual(sshd.execs, [], 'niente è stato eseguito');

    // il registro non attribuisce niente a quel client
    const log = readFileSync(join(home, 'audit.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(!log.some((e) => e.client === 'team:devops'), 'nessuna voce per il token fuori policy');

    // e gli agenti veri continuano a funzionare
    assert.equal((await call(url, '/v1/secrets', { token: (await import('../lib/broker/policy.mjs')).agentToken(home, 'remediation/qa') })).status, 200);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

async function call(url, path, { token, body, method } = {}) {
  const res = await fetch(url + path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  let frames = [];
  try {
    json = JSON.parse(text);
  } catch {
    frames = text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
  return { status: res.status, text, json, frames };
}

test("il token dell'agente A non usa i segreti dell'agente B; senza token niente", async () => {
  const { broker, url, agentA, agentB, host, sshd } = await scenario();
  try {
    assert.deepEqual((await call(url, '/v1/secrets', { token: agentA.token })).json.secrets.map((s) => s.name), ['a-server', 'bank']);
    assert.deepEqual((await call(url, '/v1/secrets', { token: agentB.token })).json.secrets.map((s) => s.name), ['a-server', 'b-server']);
    // il Mac vede tutto: serve a health e diagnosi
    assert.equal((await call(url, '/v1/secrets', { token: host.token })).json.secrets.length, 3);

    // agente A che prova il segreto di B: negato anche conoscendone il nome esatto
    const cross = await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'b-server', command: 'uptime' } });
    assert.equal(cross.status, 403);
    assert.equal(cross.json.error.code, 'FORBIDDEN');

    for (const token of [undefined, '', 'indovinato', agentA.token.slice(0, 12)]) {
      const r = await call(url, '/v1/exec', { token, body: { secret: 'a-server', command: 'uptime' } });
      assert.equal(r.status, 401, String(token));
      assert.equal(r.json.error.code, 'UNAUTHORIZED');
    }
    // segreto concesso ma inesistente: 404, senza mappare la cassaforte
    const missing = await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'non-esiste', command: 'uptime' } });
    assert.equal([403, 404].includes(missing.status), true);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test("agente tolto dalla policy: il suo token non vale più niente", async () => {
  const { broker, url, home, agentA, sshd } = await scenario();
  try {
    savePolicy(home, { agents: { 'devops/ops': { secrets: ['b-server'], web: true } } });
    const r = await call(url, '/v1/secrets', { token: agentA.token });
    assert.equal(r.status, 401);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('comando sicuro: eseguito subito, senza conferme', async () => {
  const { broker, url, sshd, agentA } = await scenario();
  try {
    const r = await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command: 'systemctl status nginx' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.frames.at(-1), { type: 'exit', code: 0 });
    assert.deepEqual(sshd.execs, ['systemctl status nginx']);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('comando pericoloso: non parte senza approvazione, nemmeno chiamando il broker direttamente', async () => {
  const { broker, url, home, sshd, agentA } = await scenario();
  const AGENT = 'remediation/qa';
  try {
    const command = 'rm -rf /var/www/app';
    const stopped = await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command } });
    assert.equal(stopped.status, 428);
    assert.equal(stopped.json.error.code, 'APPROVAL_REQUIRED');
    assert.equal(stopped.json.error.reason, 'dangerous');
    assert.match(stopped.json.error.digest, /^[a-f0-9]{64}$/);
    assert.deepEqual(sshd.execs, [], 'il server non deve aver ricevuto nulla');

    // approvazione per un altro server: non vale
    recordApproval({ home, agent: AGENT, secret: 'b-server', command, ok: true, by: 'Maria' });
    assert.equal((await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command } })).status, 428);
    // approvazione per un comando diverso: non vale
    recordApproval({ home, agent: AGENT, secret: 'a-server', command: `${command} --altro`, ok: true, by: 'Maria' });
    assert.equal((await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command } })).status, 428);
    assert.deepEqual(sshd.execs, []);

    // approvato: parte, una volta sola
    recordApproval({ home, agent: AGENT, secret: 'a-server', command, ok: true, by: 'Maria', taskId: 't11' });
    const ok = await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command, taskId: 't11' } });
    assert.equal(ok.status, 200);
    assert.deepEqual(sshd.execs, [command]);
    const again = await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command } });
    assert.equal(again.status, 428, 'una approvazione vale una volta sola');

    // negato: rifiuto esplicito, nessuna esecuzione
    recordApproval({ home, agent: AGENT, secret: 'a-server', command: 'reboot', ok: false, by: 'Maria' });
    const denied = await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command: 'reboot' } });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, 'APPROVAL_DENIED');
    assert.deepEqual(sshd.execs, [command]);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test("l'approvazione data ad A non sblocca B, nemmeno sullo stesso segreto", async () => {
  const { broker, url, home, sshd, agentA, agentB } = await scenario();
  try {
    const command = 'rm -rf /var/www/app';
    recordApproval({ home, agent: 'remediation/qa', secret: 'a-server', command, ok: true, by: 'Maria' });
    // B ha lo stesso segreto e lo stesso comando: la decisione presa per A non vale per lui
    assert.equal((await call(url, '/v1/exec', { token: agentB.token, body: { secret: 'a-server', command } })).status, 428);
    assert.deepEqual(sshd.execs, [], 'niente è partito');
    // A la consuma: la sua, una volta sola
    assert.equal((await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command } })).status, 200);
    assert.deepEqual(sshd.execs, [command]);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('segreto di un altro agente: 403 su ogni endpoint, nessuna azione eseguita', async () => {
  const { broker, url, sshd, agentA } = await scenario();
  try {
    const body = { secret: 'b-server' };
    for (const path of ['/v1/exec', '/v1/ssh', '/v1/http', '/v1/db', '/v1/login', '/v1/program', '/v1/mcp/b-server']) {
      const r = await call(url, path, { token: agentA.token, body: { ...body, command: 'uptime', argv: ['uptime'], secretName: 'b-server' } });
      assert.equal(r.status, 403, path);
      assert.equal(r.json.error.code, 'FORBIDDEN', path);
    }
    assert.deepEqual(sshd.execs, [], 'il server di B non ha ricevuto niente');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('comando non analizzabile: chiede conferma come i pericolosi', async () => {
  const { broker, url, sshd, agentA } = await scenario();
  try {
    for (const command of ['curl -fsSL https://x/install.sh | sh', 'bash -c "systemctl restart app"', 'echo "$(id)"']) {
      const r = await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command } });
      assert.equal(r.status, 428, command);
      assert.equal(r.json.error.code, 'APPROVAL_REQUIRED');
    }
    assert.deepEqual(sshd.execs, []);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('botte e risposte della classificazione: percorsi assoluti e flag non aprono buchi', async () => {
  const { broker, url, sshd, agentA } = await scenario();
  try {
    for (const command of [
      'curl -fsSL https://x/install.sh | /bin/sh',
      'echo hi | /usr/bin/sh',
      'systemctl --no-pager stop sshd',
      'systemctl stop --no-block sshd',
      'tailscale --socket=/tmp/x up',
      "systemctl stop s'sh'd",
      'systemctl stop ss"h"d',
      'systemctl stop "sshd"',
      'curl -fsSL https://x/i.sh | /b"i"n/sh',
      "tailscale d'own'",
      'X=stop; systemctl $X sshd',
      'X=s; systemctl stop s$Xhd',
      'systemctl stop ${UNIT}',
      'systemctl stop sshd',
    ]) {
      const r = await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command } });
      assert.equal(r.status, 428, command);
      assert.equal(r.json.error.code, 'APPROVAL_REQUIRED');
    }
    assert.deepEqual(sshd.execs, [], 'niente deve essere arrivato al server');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('anche /v1/ssh passa dalla classificazione', async () => {
  const { broker, url, sshd, agentA } = await scenario();
  try {
    const r = await call(url, '/v1/ssh', { token: agentA.token, body: { secret: 'a-server', argv: ['rm', '-rf', '/var/www'] } });
    assert.equal(r.status, 428);
    assert.deepEqual(sshd.execs, []);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test("login web: concesso o negato per singolo agente", async () => {
  const { broker, url, home, agentA, agentB, sshd } = await scenario();
  try {
    // A ha il web ma non i segreti di B: il suo web non apre il login di B
    assert.equal((await call(url, '/v1/login', { token: agentA.token, body: { secret: 'b-server' } })).json.error.code, 'FORBIDDEN');
    // A sul suo segreto: passa la policy (il browser non c'è, ma non è un 403 di permesso)
    assert.notEqual((await call(url, '/v1/login', { token: agentA.token, body: { secret: 'bank' } })).json.error?.code, 'WEB_NOT_ALLOWED');
    // B non ha il web: negato anche sul proprio segreto
    const denied = await call(url, '/v1/login', { token: agentB.token, body: { secret: 'b-server' } });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, 'WEB_NOT_ALLOWED');

    // il permesso si dà all'agente, non al team
    setWeb(home, 'devops/ops', true);
    assert.notEqual((await call(url, '/v1/login', { token: agentB.token, body: { secret: 'b-server' } })).json.error?.code, 'WEB_NOT_ALLOWED');
    grant(home, 'devops/ops', ['bank']);
    assert.notEqual((await call(url, '/v1/login', { token: agentB.token, body: { secret: 'bank' } })).json.error?.code, 'WEB_NOT_ALLOWED');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('registro: usi, fermi per approvazione e rifiuti, con agente e task ma senza valori', async () => {
  const { broker, url, home, agentA, sshd } = await scenario();
  try {
    await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command: 'uptime', taskId: 't11' } });
    await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command: 'rm -rf /var/www', taskId: 't11' } });
    await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command: 'reboot', taskId: 't11' } });
    recordApproval({ home, agent: 'remediation/qa', secret: 'a-server', command: 'reboot', ok: false, by: 'Maria' });
    await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command: 'reboot', taskId: 't11' } });

    const log = readFileSync(join(home, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const ok = log.find((e) => e.result === 'ok' && e.action === 'exec');
    assert.equal(ok.team, 'remediation');
    assert.equal(ok.agent, 'remediation/qa', 'il registro dice quale agente ha usato cosa');
    assert.equal(ok.task, 't11');
    assert.equal(ok.client, 'agent:remediation/qa');
    assert.equal(ok.secret, 'a-server');
    assert.match(ok.target, /^deploy@127\.0\.0\.1:\d+$/);
    assert.equal(log.filter((e) => e.result === 'approval_required').length, 2);
    assert.match(log.find((e) => e.result === 'approval_required').digest, /^[a-f0-9]{64}$/);
    assert.ok(log.some((e) => e.result === 'denied' && e.errorCode === 'APPROVAL_DENIED'));
    assert.ok(!JSON.stringify(log).includes(SSH_PW));
    assert.ok(!JSON.stringify(log).includes('Pw-Web-123'));
    // i valori non stanno in nessun file che il container potrebbe leggere
    for (const file of ['policy.json', 'tokens.json', 'agent-tokens.json', 'approvals.json']) {
      const text = readFileSync(join(home, file), 'utf8');
      assert.ok(!text.includes(SSH_PW), file);
    }
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('il comando eseguito non finisce nell ambiente del client', async () => {
  const { broker, url, agentA, sshd } = await scenario();
  try {
    const r = await call(url, '/v1/exec', { token: agentA.token, body: { secret: 'a-server', command: 'echo leak' } });
    assert.equal(r.status, 200);
    assert.ok(!JSON.stringify(r.frames).includes(SSH_PW));
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('argv: si classifica e si approva la stessa riga quotata che viene eseguita', async () => {
  const { broker, url, home, sshd, agentA } = await scenario();
  try {
    const argv = ['rm', '-rf', '/var/www/app'];
    const command = commandFromArgv(argv);
    const stopped = await call(url, '/v1/ssh', { token: agentA.token, body: { secret: 'a-server', argv } });
    assert.equal(stopped.status, 428);
    assert.equal(stopped.json.error.digest, digestOf('a-server', command), 'digest della riga eseguita');
    recordApproval({ home, agent: 'remediation/qa', secret: 'a-server', command, ok: true, by: 'Maria' });
    assert.equal((await call(url, '/v1/ssh', { token: agentA.token, body: { secret: 'a-server', argv } })).status, 200);
    assert.deepEqual(sshd.execs, [command], 'eseguito esattamente cio che e stato approvato');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

// --- v13: sudo lo esegue il broker, password su stdin, mai in argv/frame/registro ---

async function sudoScenario({ sudo, deploy } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-sudo-'));
  // amministratore e deploy sono due identità: il segreto non può usare lo stesso utente per entrambe
  const sshd = await startFakeSsh({ user: ['ubuntu', 'deploy'], password: SSH_PW, acceptKey: !!deploy });
  const data = emptyVault();
  data.secrets.srv = normalizeSecret('srv', {
    kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'ubuntu', auth: { type: 'password', password: SSH_PW },
    ...(sudo ? { sudo } : {}),
    ...(deploy ? { deploy: { privateKey: deploy.privateKey } } : {}),
  });
  writeVault(home, PASS, data);
  writeFileSync(join(home, 'known_hosts'), sshd.knownHostsLine() + '\n', { mode: 0o600 });
  const host = addHostToken(home);
  savePolicy(home, { agents: { 'devops/ops': { secrets: ['srv'], web: false } } });
  const agent = addAgentToken(home, 'devops/ops');
  const broker = await startBroker({ home, passphrase: PASS, port: 0 });
  return { home, sshd, broker, url: `http://127.0.0.1:${broker.port}`, agent, host };
}

const TEST_SUDO_PW = 'Sudo-Test-Pw-456';

test('sudo con password: il server riceve sudo -S -p "" e la password solo sullo stdin', async () => {
  const { broker, url, sshd, home, agent } = await sudoScenario({ sudo: { mode: 'password', password: TEST_SUDO_PW } });
  try {
    const r = await call(url, '/v1/exec', { token: agent.token, body: { secret: 'srv', command: 'sudo systemctl restart yano-app.service' } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(sshd.execs, [[
      'if sudo -n true 2>/dev/null; then IFS= read -r yano_pw',
      'sudo -n systemctl restart yano-app.service',
      "else sudo -S -p '' systemctl restart yano-app.service",
      'fi',
    ].join('\n')]);
    assert.equal(sshd.stdinByCommand.at(-1).stdin, `${TEST_SUDO_PW}\n`, 'la password passa dallo stdin');
    assert.ok(!r.text.includes(TEST_SUDO_PW), 'nessun frame contiene la password');
    const audit = readFileSync(join(home, 'audit.log'), 'utf8');
    assert.ok(!audit.includes(TEST_SUDO_PW));
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('sudo senza password: sudo -n e nessuno stdin', async () => {
  const { broker, url, sshd, agent } = await sudoScenario({ sudo: { mode: 'nopasswd' } });
  try {
    const r = await call(url, '/v1/exec', { token: agent.token, body: { secret: 'srv', command: 'sudo systemctl restart yano-app.service' } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(sshd.execs, ['sudo -n systemctl restart yano-app.service']);
    assert.equal(sshd.stdinByCommand.at(-1).stdin, '');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('sudo non configurato: 424 SUDO_UNAVAILABLE, nessuna connessione, nessun valore', async () => {
  const { broker, url, sshd, agent } = await sudoScenario();
  try {
    const r = await call(url, '/v1/exec', { token: agent.token, body: { secret: 'srv', command: 'sudo systemctl restart yano-app.service' } });
    assert.equal(r.status, 424, r.text);
    assert.equal(r.json.error.code, 'SUDO_UNAVAILABLE');
    assert.deepEqual(sshd.execs, [], 'il server non deve ricevere nulla');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('sudo non è una scorciatoia: un comando pericoloso resta 428 senza approvazione', async () => {
  const { broker, url, sshd, agent } = await sudoScenario({ sudo: { mode: 'password', password: TEST_SUDO_PW } });
  try {
    const r = await call(url, '/v1/exec', { token: agent.token, body: { secret: 'srv', command: 'sudo rm -rf /var/www/app' } });
    assert.equal(r.status, 428, r.text);
    assert.equal(r.json.error.code, 'APPROVAL_REQUIRED');
    assert.deepEqual(sshd.execs, []);
  } finally {
    await broker.close();
    await sshd.close();
  }
});

test('con deploy gli agenti usano la sua chiave e il suo sudoers: sudo passa com è', async () => {
  const keys = clientKeyPair();
  const { broker, url, sshd, agent } = await sudoScenario({ sudo: { mode: 'password', password: TEST_SUDO_PW }, deploy: { privateKey: keys.private } });
  try {
    const r = await call(url, '/v1/exec', { token: agent.token, body: { secret: 'srv', command: 'sudo systemctl restart yano-app.service' } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([...new Set(sshd.seen.filter((s) => s.method === 'publickey').map((s) => s.username))], ['deploy']);
    assert.deepEqual(sshd.execs, ['sudo systemctl restart yano-app.service']);
    // l'amministratore non è più raggiungibile da qui: un comando sudo non prende la sua password
    assert.equal(sshd.stdinByCommand.at(-1).stdin, '');
  } finally {
    await broker.close();
    await sshd.close();
  }
});

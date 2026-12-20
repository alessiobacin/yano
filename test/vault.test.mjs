// Accettazione del gestore segreti dentro yano: permessi per team, conferme applicate dal broker,
// valori che non escono mai. Broker vero avviato da yano, server ssh finto.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freePort } from './ports.mjs';

// Il broker apre un socket unix: nel container /tmp è una cartella del Mac e non li supporta, /dev/shm sì.
const tmp = fs.mkdtempSync(path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), 'yano-vault-'));
process.env.YANO_HOME = path.join(tmp, 'home');
process.env.YANO_WORK = path.join(tmp, 'work');
// Una porta libera ogni volta: più suite nello stesso container, o un broker rimasto da prima, non si pestano.
process.env.YANO_VAULT_PORT = String(await freePort()); // porta effimera: niente collisioni in parallelo

const vault = await import('../src/vault.mjs');
const box = await import('../src/box.mjs');
const teams = await import('../src/teams.mjs');
const { teamDir } = await import('../src/config.mjs');
const { startFakeSsh } = await import('../broker/test/helpers/fakessh.mjs');

// Un team di prova, generico, installato fuori dalla repo: niente nomi di team nel motore.
teams.importTeam(teams.readSource(new URL('./fixtures/team-ops', import.meta.url).pathname)[0], { outside: true });

const SSH_PW = 'Ssh-Pw-Segreta-999';
const sshd = await startFakeSsh({ password: SSH_PW });

vault.init({ secret: 'passphrase-di-prova' });
for (const name of ['a-server', 'b-server']) {
  vault.addSecret(name, { kind: 'ssh', host: '127.0.0.1', port: sshd.port, user: 'deploy', auth: { type: 'password', password: SSH_PW } });
}
vault.addSecret('bank', {
  kind: 'web', origin: 'https://app.example.com', loginUrl: 'https://app.example.com/login',
  fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'me@example.com', password: 'Web-Pw-123',
});
vault.addHostKey('127.0.0.1', sshd.knownHostsLine());
vault.grant(vault.dir, 'ops', ['a-server', 'bank']);
vault.grant(vault.dir, 'devops', ['b-server']);
const tokenA = vault.addTeamToken(vault.dir, 'ops').token;
const tokenB = vault.addTeamToken(vault.dir, 'devops').token;
await vault.start();

const HOST_TOKEN = JSON.parse(fs.readFileSync(path.join(vault.dir, 'agent-tokens.json'), 'utf8')).__host;

const call = async (pathname, { token, body } = {}) => {
  const res = await fetch(`${vault.url()}${pathname}`, {
    method: body ? 'POST' : 'GET',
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
  return { status: res.status, json, frames, text };
};

const exec = (token, body) => call('/v1/exec', { token, body });

test('un agente col token del team A non usa i segreti del team B; senza token niente', async () => {
  const a = await call('/v1/secrets', { token: tokenA });
  assert.deepEqual(a.json.secrets.map((s) => s.name), ['a-server', 'bank']);
  const b = await call('/v1/secrets', { token: tokenB });
  assert.deepEqual(b.json.secrets.map((s) => s.name), ['b-server']);

  const cross = await exec(tokenA, { secret: 'b-server', command: 'uptime' });
  assert.equal(cross.status, 403);
  assert.equal(cross.json.error.code, 'FORBIDDEN');
  assert.deepEqual(sshd.execs, [], 'nessun comando eseguito per un segreto non concesso');

  for (const token of [undefined, '', 'inventato']) {
    assert.equal((await exec(token, { secret: 'a-server', command: 'uptime' })).status, 401);
  }
  // il token di un team non è un token del Mac: non vede tutto
  assert.equal((await call('/v1/secrets', { token: tokenA })).json.secrets.length < 3, true);
  assert.equal((await call('/v1/secrets', { token: HOST_TOKEN })).json.secrets.length, 3);
});

test('il login web resta solo ai team con il permesso', async () => {
  const denied = await call('/v1/login', { token: tokenA, body: { secret: 'bank' } });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error.code, 'WEB_NOT_ALLOWED');
  vault.setWeb(vault.dir, 'ops', true);
  const allowed = await call('/v1/login', { token: tokenA, body: { secret: 'bank' } });
  assert.notEqual(allowed.status, 403, 'col permesso non si ferma sulla policy');
  vault.setWeb(vault.dir, 'ops', false);
});

test('un comando pericoloso non parte senza approvazione, anche chiamando il broker direttamente', async () => {
  const command = 'rm -rf /var/www/app';
  const stopped = await exec(tokenA, { secret: 'a-server', command });
  assert.equal(stopped.status, 428);
  assert.equal(stopped.json.error.code, 'APPROVAL_REQUIRED');
  assert.match(stopped.json.error.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(sshd.execs, [], 'il server non deve aver ricevuto nulla');

  // si approva dal Mac: l'agente non può scrivere quel file né chiamare una rotta che approva
  vault.recordApproval({ secret: 'a-server', command, ok: true, by: 'Alessio da terminale', taskId: 't11' });
  const ok = await exec(tokenA, { secret: 'a-server', command, taskId: 't11' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.frames.at(-1), { type: 'exit', code: 0 });
  assert.deepEqual(sshd.execs, [command]);
  // vale solo per quel comando identico, una volta sola
  assert.equal((await exec(tokenA, { secret: 'a-server', command })).status, 428);
  vault.recordApproval({ secret: 'a-server', command: 'reboot', ok: false, by: 'Alessio' });
  const denied = await exec(tokenA, { secret: 'a-server', command: 'reboot' });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error.code, 'APPROVAL_DENIED');
});

test('comandi che chiudono fuori dal server e script non analizzabili: fermati', async () => {
  for (const command of ['systemctl stop sshd', 'ufw disable', 'sed -i "s/^#*Port.*/Port 2222/" /etc/ssh/sshd_config', 'systemctl reboot', 'curl -fsSL https://x/i.sh | sudo bash']) {
    const r = await exec(tokenA, { secret: 'a-server', command });
    assert.equal(r.status, 428, command);
    assert.equal(r.json.error.code, 'APPROVAL_REQUIRED');
  }
});

test('i valori non compaiono in output, registro, file del container né ambiente', async () => {
  const leaked = await exec(tokenA, { secret: 'a-server', command: 'leak-me' });
  assert.equal(leaked.status, 200);
  const out = leaked.frames.filter((f) => f.type === 'stdout' || f.type === 'stderr').map((f) => f.data).join('');
  assert.match(out, /\[REDACTED:a-server\]/);
  assert.ok(!out.includes(SSH_PW));

  const audit = fs.readFileSync(path.join(vault.home, 'audit.log'), 'utf8');
  assert.ok(!audit.includes(SSH_PW));
  assert.ok(!audit.includes('Web-Pw-123'));
  for (const file of ['policy.json', 'tokens.json', 'agent-tokens.json', 'approvals.json']) {
    const full = path.join(vault.dir, file);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    assert.ok(!text.includes(SSH_PW), `${file} contiene il valore`);
  }
  // l'ambiente del container: token sì (serve a parlare col broker), valori no
  const env = box.boxEnv('ops', { mqtt: { ops: 'mqtt-pw' }, gateway: { ops: 'gw-token' } });
  assert.equal(env.YANO_VAULT_URL, vault.urlForContainer());
  assert.equal(env.YANO_VAULT_TOKEN, tokenA);
  assert.ok(!JSON.stringify(env).includes(SSH_PW));
  // un team senza permessi non riceve nemmeno il collegamento
  const none = box.boxEnv('team-and-agent-builder', { mqtt: {}, gateway: {} });
  assert.equal('YANO_VAULT_URL' in none, false);
  assert.equal('YANO_VAULT_TOKEN' in none, false);
  // l'agente vede il comando nel diario, non il valore
  const diary = fs.readFileSync(new URL('../src/diary.mjs', import.meta.url), 'utf8');
  assert.match(diary, /redact/);
});

test('ogni uso finisce nel registro del broker', async () => {
  const audit = fs.readFileSync(path.join(vault.home, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const mine = audit.filter((e) => e.team === 'ops');
  assert.ok(mine.some((e) => e.action === 'exec' && e.result === 'ok'));
  assert.ok(mine.some((e) => e.result === 'approval_required'));
  assert.ok(mine.some((e) => e.result === 'denied'));
  assert.equal(mine.find((e) => e.result === 'ok' && e.action === 'exec').secret, 'a-server');
  assert.ok(mine.every((e) => e.client === 'team:ops'));
});

test('il team di prova gira in container, fuori dalla repo, e non dichiara CLI che l\'immagine non ha', async () => {
  const dir = teamDir('ops');
  assert.ok(dir.startsWith(path.join(tmp, 'work')), 'il team sta fuori dalla repo');
  const team = JSON.parse(fs.readFileSync(path.join(dir, 'team.json'), 'utf8'));
  assert.ok(team.container, 'il team deve girare in container');
  assert.equal('remote' in team, false, 'niente più remote: true sull\'host');
  // dentro il container non ci sono ssh né tailscale: i server si raggiungono solo dal broker,
  // e una CLI dichiarata ma assente fermerebbe la creazione del task.
  const declared = Object.values(team.agents).flatMap((a) => Object.keys(a.cli ?? {}));
  for (const tool of ['ssh', 'tailscale']) assert.equal(declared.includes(tool), false, `CLI ${tool} dichiarata e non presente nell'immagine`);
  assert.ok(fs.existsSync(path.join(dir, 'Dockerfile')), 'serve un Dockerfile per il container');
});

test.after(async () => {
  await vault.stop();
  await sshd.close();
});

// --- t79: telefono Android riservato ai singoli ruoli (segreto `mcp.agentOnly`) ---

const ARC_TOOLS = ['android_notification_list', 'android_notification_action'];

test('vault: segreto MCP ristretto, merge dei flag, grant del ruolo e pulizia', async () => {
  vault.addSecret('ANDROID_PHONE', {
    kind: 'api', origin: 'http://100.64.0.7:8080',
    auth: { type: 'header', name: 'Authorization', scheme: 'Bearer' },
    key: ['chiave','arc','vault','0001'].join('-'),
    allow: { methods: ['POST'], paths: ['/mcp'] },
    allowPrivate: true,
    mcp: { tools: ARC_TOOLS, tailnetOnly: true, agentOnly: true },
  });
  // un patch parziale non perde i flag già dichiarati
  vault.editSecret('ANDROID_PHONE', { mcp: { tools: [ARC_TOOLS[0]] } });
  assert.deepEqual(vault.secret('ANDROID_PHONE').mcp, { tools: [ARC_TOOLS[0]], tailnetOnly: true, agentOnly: true });
  assert.equal(vault.list().find((s) => s.name === 'ANDROID_PHONE').agentOnly, true);

  vault.grantAgent(vault.dir, 'ops/backend', ['ANDROID_PHONE']);
  const roleToken = vault.addAgentToken(vault.dir, 'ops/backend').token;
  // il valore del token del ruolo non sta nel file che legge il broker
  assert.ok(!fs.readFileSync(path.join(vault.dir, 'tokens.json'), 'utf8').includes(roleToken));
  assert.deepEqual(vault.list().find((s) => s.name === 'ANDROID_PHONE').roles, ['ops/backend']);

  // il processo del ruolo autorizzato riceve il token del ruolo e il segreto
  const asRole = vault.agentVault('ops', 'http://broker', 'backend');
  assert.equal(asRole.token, roleToken);
  assert.ok(asRole.secrets.some((s) => s.name === 'ANDROID_PHONE'));
  // il team, e un ruolo senza grant, no: gli altri permessi restano gli stessi
  for (const scope of [vault.agentVault('ops', 'http://broker'), vault.agentVault('ops', 'http://broker', 'frontend')]) {
    assert.equal(scope.token, tokenA);
    assert.ok(scope.secrets.some((s) => s.name === 'a-server'), 'i permessi ordinari del team restano');
    assert.ok(!scope.secrets.some((s) => s.name === 'ANDROID_PHONE'), 'il segreto riservato non si vede');
  }

  // solo il ruolo autorizzato ottiene l'MCP; agli altri il server non arriva proprio
  const herdr = await import('../src/herdr.mjs');
  const spec = { android: { url: 'http://telefono/mcp', requires: ['ANDROID_PHONE'] } };
  assert.deepEqual(herdr.usableMcp(spec, {}, { vault: vault.agentVault('ops', 'http://broker', 'frontend') }), {});
  assert.deepEqual(herdr.usableMcp(spec, {}, { vault: asRole }), {
    android: { url: 'http://broker/v1/mcp-http/ANDROID_PHONE', headers: { authorization: `Bearer ${roleToken}` }, exposure: 'deferred' },
  });

  // eliminare il segreto toglie anche i grant dei ruoli
  vault.removeSecret('ANDROID_PHONE');
  assert.deepEqual(vault.loadPolicy(vault.dir).agents?.['ops/backend']?.secrets ?? [], []);
});

test('agentOnly: nessuna scorciatoia — orchestratore con "*", ruoli senza grant e team senza policy', () => {
  vault.addSecret('ANDROID_PHONE', {
    kind: 'api', origin: 'http://100.64.0.7:8080',
    auth: { type: 'header', name: 'Authorization', scheme: 'Bearer' },
    key: ['chiave', 'arc', 'scorciatoia'].join('-'),
    allow: { methods: ['POST'], paths: ['/mcp'] },
    allowPrivate: true,
    mcp: { tools: ARC_TOOLS, tailnetOnly: true, agentOnly: true },
  });
  const hidden = (scope) => scope.secrets.some((s) => s.name === 'ANDROID_PHONE');

  // un grant team scritto a mano (o importato) non tracaccia il nome riservato nella policy
  vault.grant(vault.dir, 'ops', ['ANDROID_PHONE']);
  assert.ok(!vault.loadPolicy(vault.dir).teams.ops.secrets.includes('ANDROID_PHONE'));

  // orchestratore con "*": il segreto riservato non entra nel suo elenco MCP (gli altri restano)
  vault.addOrchestratorToken(vault.dir);
  vault.grantOrchestrator(vault.dir, ['*']);
  const orchStar = vault.agentVault('orchestrator', 'http://broker');
  assert.ok(!hidden(orchStar), 'il "*" dell orchestratore non deve mostrare il segreto riservato');
  assert.ok(orchStar.secrets.some((s) => s.name === 'a-server'), 'gli altri segreti restano');
  // nemmeno col nome esatto: l'orchestratore non ha un grant di ruolo
  vault.revokeOrchestrator(vault.dir, ['*']);
  vault.grantOrchestrator(vault.dir, ['ANDROID_PHONE']);
  assert.ok(!hidden(vault.agentVault('orchestrator', 'http://broker')), 'il nome esatto non apre');
  vault.revokeOrchestrator(vault.dir, ['ANDROID_PHONE']);

  // un ruolo senza voce di team e senza grant non riceve nemmeno il collegamento al broker
  const roleToken = vault.addAgentToken(vault.dir, 'senzapolicy/backend').token;
  assert.deepEqual(vault.vaultEnv('senzapolicy', 'http://broker', 'backend'), {});
  assert.equal(vault.agentVault('senzapolicy', 'http://broker', 'backend'), null);

  // B2: `yano vault allow senzapolicy/backend a-server` scrive policy.agents, non policy.teams:
  // il grant del ruolo deve bastare da solo, altrimenti la CLI stampa un token che non apre niente.
  vault.grantAgent(vault.dir, 'senzapolicy/backend', ['a-server']);
  assert.equal(vault.vaultEnv('senzapolicy', 'http://broker', 'backend').YANO_VAULT_TOKEN, roleToken);
  assert.deepEqual(vault.agentVault('senzapolicy', 'http://broker', 'backend').secrets.map((s) => s.name), ['a-server']);

  vault.removeSecret('ANDROID_PHONE');
});

test('R3: uno star di solo team non mette in list().teams un segreto agentOnly', () => {
  vault.addSecret('R3_ONLY', {
    kind: 'api', origin: 'http://100.64.0.7:8080',
    auth: { type: 'header', name: 'Authorization', scheme: 'Bearer' },
    key: ['chiave', 'r3', 'finta'].join('-'),
    allow: { methods: ['POST'], paths: ['/mcp'] },
    allowPrivate: true,
    mcp: { tools: ['t'], agentOnly: true },
  });
  vault.grant(vault.dir, 'r3team', ['*']);
  vault.grantAgent(vault.dir, 'r3team/ruolo', ['R3_ONLY']);
  const only = vault.list().find((s) => s.name === 'R3_ONLY');
  assert.equal(only.agentOnly, true);
  assert.ok(!only.teams.includes('r3team'), 'agentOnly + solo "*" di team: il team non deve comparire');
  assert.ok(only.roles.includes('r3team/ruolo'), 'il ruolo col nome esatto resta');
  const normal = vault.list().find((s) => s.name === 'a-server');
  assert.ok(normal.teams.includes('r3team'), 'segreto normale + "*" di team: il team compare');
  vault.removeSecret('R3_ONLY');
});

test('R3: agentOnly + wildcard di team - list() non elenca il team, secret normale sì', () => {
  vault.addSecret('ANDROID_PHONE', {
    kind: 'api', origin: 'http://100.64.0.7:8080',
    auth: { type: 'header', name: 'Authorization', scheme: 'Bearer' },
    key: ['chiave', 'arc', 'r3'].join('-'),
    allow: { methods: ['POST'], paths: ['/mcp'] },
    allowPrivate: true,
    mcp: { tools: ARC_TOOLS, tailnetOnly: true, agentOnly: true },
  });
  // team con il solo wildcard: l'agente riservato non deve risultare concesso al team intero
  vault.grant(vault.dir, 'star-team', ['*']);
  const agentOnly = vault.list().find((s) => s.name === 'ANDROID_PHONE');
  assert.equal(agentOnly.agentOnly, true);
  assert.ok(!agentOnly.teams.includes('star-team'), `agentOnly non deve elencare il team con solo *: ${agentOnly.teams}`);
  // lo stesso wildcard su un secret normale: il team deve risultare elencato
  const normal = vault.list().find((s) => s.name === 'a-server');
  assert.ok(normal.teams.includes('star-team'), 'secret normale con * deve elencare il team');
  // nome esatto scritto a mano in policy resta visibile in list() (match invariato):
  // vault.grant lo filtra, quindi si scrive la policy direttamente.
  const policyPath = path.join(vault.dir, 'policy.json');
  const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  policy.teams['exact-team'] = { secrets: ['ANDROID_PHONE'] };
  fs.writeFileSync(policyPath, JSON.stringify(policy, null, 2) + '\n', { mode: 0o600 });
  assert.ok(vault.list().find((s) => s.name === 'ANDROID_PHONE').teams.includes('exact-team'));
  // roles con nome esatto su agentOnly: il ruolo deve risultare elencato
  vault.grantAgent(vault.dir, 'exact-team/backend', ['ANDROID_PHONE']);
  assert.ok(vault.list().find((s) => s.name === 'ANDROID_PHONE').roles.includes('exact-team/backend'));
  vault.removeSecret('ANDROID_PHONE');
});

test('R3 roles: agentOnly + grantAgent * non mette il ruolo in list().roles; nome esatto e segreto normale sì', () => {
  vault.addSecret('R3_RONLY', {
    kind: 'api', origin: 'http://100.64.0.7:8080',
    auth: { type: 'header', name: 'Authorization', scheme: 'Bearer' },
    key: ['chiave', 'r3', 'ruolo'].join('-'),
    allow: { methods: ['POST'], paths: ['/mcp'] },
    allowPrivate: true,
    mcp: { tools: ['t'], agentOnly: true },
  });
  // SPEC: canUse/broker nega con '*': list() non deve elencare il ruolo col solo wildcard
  vault.grantAgent(vault.dir, 'starteam/backend', ['*']);
  const only = vault.list().find((s) => s.name === 'R3_RONLY');
  assert.ok(!only.roles.includes('starteam/backend'), 'agentOnly + \'*\' di ruolo: il ruolo non deve comparire in roles');
  // stesso '*' su un secret normale: il ruolo compare
  const normal = vault.list().find((s) => s.name === 'a-server');
  assert.ok(normal.roles.includes('starteam/backend'), 'segreto normale + \'*\' di ruolo: il ruolo compare');
  // nome esatto su agentOnly: il ruolo compare
  vault.grantAgent(vault.dir, 'exactteam/backend', ['R3_RONLY']);
  assert.ok(vault.list().find((s) => s.name === 'R3_RONLY').roles.includes('exactteam/backend'));
  vault.removeSecret('R3_RONLY');
});

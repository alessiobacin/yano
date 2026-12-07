// Comandi dei segreti: solo da terminale, mai valori in output, permessi per team.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort } from './ports.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-vault-cli-'));
process.env.YANO_HOME = path.join(tmp, 'home');
process.env.YANO_VAULT_PORT = String(await freePort());

const bin = fileURLToPath(new URL('../bin/yano.mjs', import.meta.url));
const CONTAINER_HOME = path.join(tmp, 'container-home');

const yano = (args, { input = '', home = process.env.YANO_HOME } = {}) =>
  spawnSync(process.execPath, [bin, 'vault', ...args], { input, encoding: 'utf8', env: { ...process.env, YANO_HOME: home } });

const SSH_PW = 'Ssh-Pw-Segreta-123';
const WEB_PW = 'Web-Pw-Segreta-456';

test('init e file di controllo: 0600', () => {
  const r = yano(['init']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cassaforte creata/);
  for (const file of ['vault.key', 'policy.json', 'tokens.json', 'agent-tokens.json']) {
    const full = path.join(process.env.YANO_HOME, 'broker', file);
    assert.equal(fs.statSync(full).mode & 0o777, 0o600, file);
  }
  // niente passphrase scelta dall'utente: la chiave del servizio è generata e resta sul Mac
  assert.equal(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'vault.key'), 'utf8').trim().length >= 8, true);
  assert.notEqual(yano(['init']).status, 0, 'la seconda init non deve sovrascrivere la cassaforte');
});

test('add: il valore arriva da stdin, mai da argv e mai in output', () => {
  const added = yano(['add', 'prod-web', '--kind', 'ssh', '--host', 'deploy.example.com', '--port', '2222', '--user', 'deploy', '--auth', 'password', '--password-stdin'], { input: `${SSH_PW}\n` });
  assert.equal(added.status, 0, added.stderr);
  assert.ok(!added.stdout.includes(SSH_PW));
  const web = yano(['add', 'bank', '--kind', 'web', '--origin', 'https://app.example.com', '--login-url', 'https://app.example.com/login',
    '--user-selector', '#u', '--pass-selector', '#p', '--submit-selector', '#s', '--username', 'me@example.com', '--password-stdin'], { input: `${WEB_PW}\n` });
  assert.equal(web.status, 0, web.stderr);
  assert.ok(!web.stdout.includes(WEB_PW));

  // il valore non è nel comando: passarlo come argomento è un errore
  const inline = yano(['add', 'altro', '--kind', 'ssh', '--host', 'h', '--user', 'u', '--password', SSH_PW]);
  assert.notEqual(inline.status, 0);
  // nome ripetuto: errore chiaro
  assert.match(yano(['add', 'prod-web', '--kind', 'ssh', '--host', 'h', '--user', 'u', '--password-stdin'], { input: 'x\n' }).stderr, /già esistente/);
});

test('list: nomi, destinazioni e team, mai i valori', () => {
  const r = yano(['list']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /prod-web\s+ssh\s+deploy@deploy\.example\.com:2222/);
  assert.match(r.stdout, /bank\s+web\s+https:\/\/app\.example\.com/);
  for (const value of [SSH_PW, WEB_PW]) assert.ok(!r.stdout.includes(value), 'valore in output');
  // né nei file di stato di yano (che il container potrebbe leggere non conosce comunque)
  for (const file of ['policy.json', 'tokens.json', 'agent-tokens.json', 'approvals.json']) {
    const full = path.join(process.env.YANO_HOME, 'broker', file);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    for (const value of [SSH_PW, WEB_PW]) assert.ok(!text.includes(value), `${value} in ${file}`);
  }
});

test('edit: cambia la destinazione e la credenziale', async () => {
  const edited = yano(['edit', 'prod-web', '--user', 'root', '--password-stdin'], { input: 'Nuova-Pw-789\n' });
  assert.equal(edited.status, 0, edited.stderr);
  assert.ok(!edited.stdout.includes('Nuova-Pw-789'));
  assert.match(yano(['list']).stdout, /root@deploy\.example\.com:2222/);
  // la nuova password è quella che il broker userà: la si ritrova decifrando la cassaforte
  const vault = await import('../src/vault.mjs');
  assert.equal(vault.list().find((s) => s.name === 'prod-web').target, 'root@deploy.example.com:2222');
});

test('permessi: allow crea il token del team, deny revoca, web on/off', () => {
  assert.notEqual(yano(['allow', 'dev', 'non-esiste']).status, 0, 'segreto inesistente');
  assert.notEqual(yano(['allow', 'team-inventato', 'prod-web']).status, 0, 'team inesistente');

  const allowed = yano(['allow', 'dev', 'prod-web']);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /token del team dev/);
  assert.match(yano(['list']).stdout, /prod-web.*team: dev/);

  const tokens = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'tokens.json'), 'utf8'));
  const plain = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'agent-tokens.json'), 'utf8'));
  assert.equal(typeof tokens.teams.dev.hash, 'string');
  assert.equal(tokens.teams.dev.hash.length, 64);
  assert.equal(typeof plain.dev, 'string');
  assert.ok(!JSON.stringify(tokens).includes(plain.dev), 'il broker vede solo l\'hash');
  // il token si mostra una volta sola
  assert.match(yano(['token', 'dev']).stderr, /esiste già/);
  assert.match(yano(['token', 'dev', '--rotate']).stdout, /token di dev/);

  assert.match(yano(['web', 'dev', 'on']).stdout, /login web concesso/);
  assert.match(yano(['deny', 'dev', 'prod-web']).stdout, /dev: -/);
  assert.match(yano(['list']).stdout, /prod-web.*team: -/);
});

test('senza la chiave del Mac (dentro un container) i comandi non funzionano', async () => {
  fs.mkdirSync(CONTAINER_HOME, { recursive: true });
  const listed = yano(['list'], { home: CONTAINER_HOME });
  assert.notEqual(listed.status, 0);
  assert.match(listed.stderr, /cassaforte non inizializzata/);
  const added = yano(['add', 'x', '--kind', 'ssh', '--host', 'h', '--user', 'u', '--password-stdin'], { input: 'p\n', home: CONTAINER_HOME });
  assert.notEqual(added.status, 0);
  // e il bash dell'agente non può nemmeno provarci
  const guard = await import('../src/guard.mjs');
  assert.match(guard.localBlock('yano vault list'), /non si toccano/);
  assert.match(guard.localBlock('yano vault allow dev prod-web'), /non si toccano/);
  assert.match(guard.localBlock('cat ~/.yano/broker/agent-tokens.json'), /non si toccano/);
});

test('rm: elimina il segreto e toglie i permessi che lo citavano', () => {
  yano(['allow', 'dev', 'bank']);
  const removed = yano(['rm', 'bank']);
  assert.equal(removed.status, 0, removed.stderr);
  assert.doesNotMatch(yano(['list']).stdout, /bank/);
  const policy = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'policy.json'), 'utf8'));
  assert.deepEqual(policy.teams.dev.secrets, []);
  assert.notEqual(yano(['rm', 'bank']).status, 0);
});

test('yano secret resta un alias di yano env, con avviso', () => {
  const r = spawnSync(process.execPath, [bin, 'secret'], { encoding: 'utf8', env: { ...process.env } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /yano secret è un alias di yano env.*yano vault/);
  assert.match(r.stdout, /variabil|File:/);
});

test('status e audit: nessun valore, stato del servizio chiaro', () => {
  const status = yano(['status']);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /gestore segreti: /);
  assert.match(status.stdout, /dev\s+segreti: /);
  const audit = yano(['audit', '5']);
  assert.equal(audit.status, 0, audit.stderr);
  for (const value of [SSH_PW, WEB_PW, 'Nuova-Pw-789']) assert.ok(!audit.stdout.includes(value));
});

test('token del Mac: si legge, si ruota, e ruota anche quello di un team', () => {
  const host = yano(['token', '--host']);
  assert.equal(host.status, 0, host.stderr);
  assert.match(host.stdout, /token del Mac/);
  const shown = host.stdout.trim().split("\n").at(-1).trim();
  assert.ok(shown.length > 20);
  assert.equal(yano(['token', '--host']).stdout.trim().split("\n").at(-1).trim(), shown, 'stabile finché non si ruota');

  const rotated = yano(['token', '--host', '--rotate']);
  assert.equal(rotated.status, 0, rotated.stderr);
  const fresh = rotated.stdout.trim().split("\n").at(-1).trim();
  assert.notEqual(fresh, shown);
  const tokens = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'tokens.json'), 'utf8'));
  assert.equal(tokens.host.hash.length, 64);
  assert.notEqual(tokens.host.hash, JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'agent-tokens.json'), 'utf8')).__host);

  // un interruttore sconosciuto non passa
  assert.notEqual(yano(['token', '--host-token']).status, 0);
});

// Comandi dei segreti: solo da terminale, mai valori in output, permessi per singolo agente.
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
  assert.match(r.stdout, /vault created/);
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
  assert.match(yano(['add', 'prod-web', '--kind', 'ssh', '--host', 'h', '--user', 'u', '--password-stdin'], { input: 'x\n' }).stderr, /vault already exists:|secret "[\s\S]*" already exists: change it with yano vault edit/);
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

test('permessi: allow crea il token dell\'agente, deny revoca, web on/off; team intero vietato', () => {
  assert.notEqual(yano(['allow', 'dev/backend', 'non-esiste']).status, 0, 'segreto inesistente');
  assert.notEqual(yano(['allow', 'team-inventato/backend', 'prod-web']).status, 0, 'team inesistente');
  assert.match(yano(['allow', 'dev', 'prod-web']).stderr, /the permission belongs to the agent: use yano vault[\s\S]*\/<agent>/);
  assert.notEqual(yano(['token', 'dev']).status, 0, 'niente token di team');

  const allowed = yano(['allow', 'dev/backend', 'prod-web']);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /token of dev\/backend/);
  assert.match(yano(['list']).stdout, /prod-web.*used by: dev\/backend/);

  const tokens = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'tokens.json'), 'utf8'));
  const plain = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'agent-tokens.json'), 'utf8'));
  assert.equal(typeof tokens.agents['dev/backend'].hash, 'string');
  assert.equal(tokens.agents['dev/backend'].hash.length, 64);
  assert.equal(typeof plain['dev/backend'], 'string');
  assert.ok(!JSON.stringify(tokens).includes(plain['dev/backend']), 'il broker vede solo l\'hash');
  // il token si mostra una volta sola
  assert.match(yano(['token', 'dev/backend']).stderr, /yano: the token of dev\/backend already exists: to change it use --rotate \(the agent must be restarted\)/);
  assert.match(yano(['token', 'dev/backend', '--rotate']).stdout, /token of dev\/backend \(shown only once\):/);

  assert.match(yano(['web', 'dev/backend', 'on']).stdout, /login web concesso/);
  assert.notEqual(yano(['web', 'dev', 'on']).status, 0);
  assert.match(yano(['deny', 'dev/backend', 'prod-web']).stdout, /dev\/backend: -/);
  assert.match(yano(['list']).stdout, /prod-web.*used by: -/);
});

test('senza la chiave del Mac (dentro un container) i comandi non funzionano', async () => {
  fs.mkdirSync(CONTAINER_HOME, { recursive: true });
  const listed = yano(['list'], { home: CONTAINER_HOME });
  assert.notEqual(listed.status, 0);
  assert.match(listed.stderr, /vault not initialized: yano vault init|vault not initialized \(yano vault init\)/);
  const added = yano(['add', 'x', '--kind', 'ssh', '--host', 'h', '--user', 'u', '--password-stdin'], { input: 'p\n', home: CONTAINER_HOME });
  assert.notEqual(added.status, 0);
  // e il bash dell'agente non può nemmeno provarci
  const guard = await import('../src/guard.mjs');
  assert.match(guard.localBlock('yano vault list'), /non si toccano/);
  assert.match(guard.localBlock('yano vault allow dev prod-web'), /non si toccano/);
  assert.match(guard.localBlock('cat ~/.yano/broker/agent-tokens.json'), /non si toccano/);
});

test('rm: elimina il segreto e toglie i permessi che lo citavano', () => {
  yano(['allow', 'dev/backend', 'bank']);
  const removed = yano(['rm', 'bank']);
  assert.equal(removed.status, 0, removed.stderr);
  assert.doesNotMatch(yano(['list']).stdout, /bank/);
  const policy = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'policy.json'), 'utf8'));
  assert.deepEqual(policy.agents['dev/backend'].secrets, []);
  assert.notEqual(yano(['rm', 'bank']).status, 0);
});

test('yano secret resta un alias di yano env, con avviso', () => {
  const r = spawnSync(process.execPath, [bin, 'secret'], { encoding: 'utf8', env: { ...process.env } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /yano secret is an alias of yano env.*yano vault/);
  assert.match(r.stdout, /variabil|File:/);
});

test('status e audit: nessun valore, stato del servizio chiaro', () => {
  const status = yano(['status']);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /secrets broker:/);
  assert.match(status.stdout, /dev\/backend\s+secrets: /);
  const audit = yano(['audit', '5']);
  assert.equal(audit.status, 0, audit.stderr);
  for (const value of [SSH_PW, WEB_PW, 'Nuova-Pw-789']) assert.ok(!audit.stdout.includes(value));
});

test('token del Mac: si legge, si ruota, e ruota anche quello di un team', () => {
  const host = yano(['token', '--host']);
  assert.equal(host.status, 0, host.stderr);
  assert.match(host.stdout, /Mac token \(it never enters the containers\):|Mac token missing: yano vault init/);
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

// --- v34: seed TOTP e metodo del secondo fattore, sempre senza valori in output ---

const TOTP_SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // 20 byte ASCII, seed finto

test('totp: seed da stdin, cifrato nel vault, mai in output', () => {
  const added = yano(['add', 'TOTP_TEST', '--kind', 'totp', '--seed-stdin', '--issuer', 'Test', '--account', 'me@test'], { input: `${TOTP_SEED}\n` });
  assert.equal(added.status, 0, added.stderr);
  assert.ok(!added.stdout.includes(TOTP_SEED), 'il seed non deve comparire in output');
  const list = yano(['list']);
  assert.match(list.stdout, /TOTP_TEST\s+totp/);
  assert.ok(!list.stdout.includes(TOTP_SEED));
  // il file della cassaforte è cifrato: il seed non è in chiaro su disco
  const raw = fs.readFileSync(path.join(process.env.YANO_HOME, 'secrets', 'vault.enc'), 'utf8');
  assert.ok(!raw.includes(TOTP_SEED));
});

test('totp: base32 non valido rifiutato', () => {
  const r = yano(['add', 'TOTP_ROTTO', '--kind', 'totp', '--seed-stdin'], { input: 'non-base32!\n' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /base32/);
});

test('mfa: il metodo si dichiara solo con yano vault mfa, e si può togliere', () => {
  yano(['add', 'mfa-banca', '--kind', 'web', '--origin', 'https://app.example.com', '--login-url', 'https://app.example.com/login', '--user-selector', '#u', '--pass-selector', '#p', '--submit-selector', '#s', '--username', 'me@test', '--password-stdin'], { input: `${WEB_PW}\n` });
  const totp = yano(['mfa', 'mfa-banca', 'totp', '--secret', 'TOTP_TEST']);
  assert.equal(totp.status, 0, totp.stderr);
  assert.match(totp.stdout, /second factor totp/);
  // senza --secret il riferimento al seed non si inventa
  assert.notEqual(yano(['mfa', 'mfa-banca', 'totp']).status, 0);
  // metodo sconosciuto rifiutato
  assert.notEqual(yano(['mfa', 'mfa-banca', 'magia']).status, 0);
  // servizio non registrato
  assert.notEqual(yano(['mfa', 'non-esiste', 'totp', '--secret', 'TOTP_TEST']).status, 0);
  const push = yano(['mfa', 'mfa-banca', 'push', '--mcp', 'ANDROID_MCP', '--app', 'com.banca.app', '--text', 'Conferma accesso']);
  assert.equal(push.status, 0, push.stderr);
  const cleared = yano(['mfa', 'mfa-banca', '--clear']);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.match(cleared.stdout, /rimosso/);
});

test('sms: la chiave di firma del gateway arriva da stdin, mai in output', () => {
  const key = ['k', 'firma', 'cli', '0001'].join('-');
  yano(['add', 'mfa-sms', '--kind', 'web', '--origin', 'https://app.example.com', '--login-url', 'https://app.example.com/login', '--user-selector', '#u', '--pass-selector', '#p', '--submit-selector', '#s', '--username', 'me@test', '--password-stdin'], { input: `${WEB_PW}\n` });
  const r = yano(['mfa', 'mfa-sms', 'sms', '--sender', '+390000000000', '--code-pattern', '\\d{6}', '--key-stdin'], { input: `${key}\n` });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes(key));
  assert.ok(!yano(['list']).stdout.includes(key));
});

// --- t79: telefono Android, flag MCP e permessi del singolo ruolo ---

const ARC_KEY = ['k', 'arc', 'cli', '0001'].join('-');
const ARC_TOOLS = 'android_notification_list,android_notification_action';
const arcAdd = (extra = []) => ['add', 'ANDROID_PHONE', '--kind', 'api', '--origin', 'http://100.64.0.7:8080',
  '--header', 'Authorization', '--scheme', 'Bearer', '--methods', 'POST', '--paths', '/mcp', '--allow-private',
  '--tailnet-only', '--agent-only', '--mcp-tools', ARC_TOOLS, '--password-stdin', ...extra];

test('mcp: flag dei tool, tailnet obbligatoria, merge parziale che conserva i flag', async () => {
  const added = yano(arcAdd(), { input: `${ARC_KEY}\n` });
  assert.equal(added.status, 0, added.stderr);
  assert.ok(!added.stdout.includes(ARC_KEY), 'la chiave non compare in output');
  // elenco di tool non valido: wildcard e voci vuote rifiutate
  for (const tools of ['*', 'android_*']) {
    const bad = yano(['add', 'ALTRO_PHONE', '--kind', 'api', '--origin', 'http://100.64.0.8:8080', '--header', 'X', '--methods', 'POST', '--paths', '/mcp', '--allow-private', '--mcp-tools', tools, '--password-stdin'], { input: 'k\n' });
    assert.notEqual(bad.status, 0, tools);
  }
  // con --tailnet-only una LAN non si salva
  const lan = yano(['add', 'ALTRO_PHONE', '--kind', 'api', '--origin', 'http://192.168.1.5:8080', '--header', 'X', '--methods', 'POST', '--paths', '/mcp', '--allow-private', '--tailnet-only', '--mcp-tools', ARC_TOOLS, '--password-stdin'], { input: 'k\n' });
  assert.notEqual(lan.status, 0);
  assert.match(lan.stderr, /tailnet/);

  // edit parziale: i flag non si perdono e la chiave resta quella custodita
  const edited = yano(['edit', 'ANDROID_PHONE', '--mcp-tools', 'android_notification_list']);
  assert.equal(edited.status, 0, edited.stderr);
  const vault = await import('../src/vault.mjs');
  assert.deepEqual(vault.secret('ANDROID_PHONE').mcp, { tools: ['android_notification_list'], tailnetOnly: true, agentOnly: true });
  assert.ok(!yano(['list']).stdout.includes(ARC_KEY));
  yano(['edit', 'ANDROID_PHONE', '--mcp-tools', ARC_TOOLS]);
});

test('ruoli: grant al team rifiutato, token del ruolo mostrato una volta, deny immediato', () => {
  // un segreto riservato agli agenti non si apre al team intero
  const teamGrant = yano(['allow', 'dev', 'ANDROID_PHONE']);
  assert.notEqual(teamGrant.status, 0);
  assert.match(teamGrant.stderr, /the permission belongs to the agent: use yano vault[\s\S]*\/<agent>/);
  // ruolo inesistente: nessun permesso a nessuno
  assert.notEqual(yano(['allow', 'dev/nonesiste', 'ANDROID_PHONE']).status, 0);

  // frontend: ancora senza token, così allow lo mostra una volta sola
  const granted = yano(['allow', 'dev/frontend', 'ANDROID_PHONE']);
  assert.equal(granted.status, 0, granted.stderr);
  assert.match(granted.stdout, /dev\/frontend: ANDROID_PHONE/);
  const token = /token of dev\/frontend[^\n]*\n\n\s+(\S+)/.exec(granted.stdout)?.[1];
  assert.ok(token && token.length > 20, 'il token del ruolo va mostrato una volta');
  // il valore non sta nei file che leggono il broker né nel diario
  const tokens = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'tokens.json'), 'utf8'));
  const plain = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'agent-tokens.json'), 'utf8'));
  assert.equal(tokens.agents['dev/frontend'].hash.length, 64);
  assert.equal(plain['dev/frontend'], token);
  assert.ok(!JSON.stringify(tokens).includes(token), 'il broker vede solo l\'hash');
  const policy = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'policy.json'), 'utf8'));
  assert.deepEqual(policy.agents['dev/frontend'].secrets, ['ANDROID_PHONE']);
  assert.ok(!JSON.stringify(policy).includes(token), 'la policy non contiene credenziali');
  // il token già esistente non si ristampa
  assert.match(yano(['token', 'dev/frontend']).stderr, /already exists/);
  const rotated = yano(['token', 'dev/frontend', '--rotate']);
  assert.equal(rotated.status, 0, rotated.stderr);
  const fresh = /token of dev\/frontend[^\n]*\n\n\s+(\S+)/.exec(rotated.stdout)?.[1];
  assert.ok(fresh && fresh !== token, 'la rotazione cambia il token');
  // e nessuno dei due finisce nel registro o nell'elenco
  const audit = yano(['audit', '10']);
  for (const value of [token, fresh]) {
    assert.ok(!audit.stdout.includes(value));
    assert.ok(!yano(['list']).stdout.includes(value));
  }
  // deny del ruolo: il permesso sparisce, quello dell'altro agente resta
  assert.match(yano(['deny', 'dev/frontend', 'ANDROID_PHONE']).stdout, /dev\/frontend: -/);
  const after = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, 'broker', 'policy.json'), 'utf8'));
  assert.deepEqual(after.agents['dev/frontend'].secrets, []);
});

test('R4: vault allow/deny/token --help mostra <team>/<agente>, senza forma obsoleta', () => {
  for (const sub of ['allow', 'deny', 'token']) {
    for (const flag of ['--help', '-h']) {
      const r = yano([sub, flag]);
      assert.equal(r.status, 0, `yano vault ${sub} ${flag} deve uscire 0: ${r.stderr}`);
      assert.ok(r.stdout.includes('<team>/<agent>'), `yano vault ${sub} ${flag} deve documentare <team>/<agent>`);
      assert.ok(!r.stdout.includes('<team|team/ruolo>'), `yano vault ${sub} ${flag} non deve mostrare la forma obsoleta`);
    }
  }
  const plain = yano(['--help']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(plain.stdout.includes('<team>/<agent>'));
  assert.ok(!plain.stdout.includes('<team|team/ruolo>'));
});

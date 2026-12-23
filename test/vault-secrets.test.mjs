// CLI della cassaforte per i nuovi tipi: valori mai in output, import da .env con verifica.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort } from './ports.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-vault-secrets-'));
process.env.YANO_HOME = path.join(tmp, 'home');
const port = await freePort();
process.env.YANO_VAULT_PORT = String(port); // porta effimera: qui nessun broker parte
const HOME = process.env.YANO_HOME;
const bin = fileURLToPath(new URL('../bin/yano.mjs', import.meta.url));

const yano = (args, { input = '', cmd = 'vault' } = {}) =>
  spawnSync(process.execPath, [bin, cmd, ...args], { input, encoding: 'utf8', env: { ...process.env, YANO_HOME: HOME } });

const API_KEY = 'Fake-Api-Key-CLI-777';
const DB_PW = 'Fake-Db-Pw-CLI-888';
const GEN = 'Fake-Gen-CLI-999';
const VALUES = [API_KEY, DB_PW, GEN, 'Fake-Env-Token-555'];

const add = (args, input) => yano(['add', ...args], { input });

test('init: cassaforte pronta per i nuovi tipi', () => {
  const r = yano(['init']);
  assert.equal(r.status, 0, r.stderr);
});

test('add api: valore da stdin, mai stampato; origine obbligatoria e SSRF al salvataggio', () => {
  const ok = add(['STRIPE', '--kind', 'api', '--origin', 'http://127.0.0.1:3380', '--header', 'X-Api-Key', '--allow-private', '--password-stdin'], `${API_KEY}\n`);
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(!ok.stdout.includes(API_KEY));

  const noOrigin = add(['SENZA_ORIGINE', '--kind', 'api', '--header', 'X-Api-Key', '--password-stdin'], `${API_KEY}\n`);
  assert.notEqual(noOrigin.status, 0);
  assert.match(noOrigin.stderr, /origin/);

  const both = add(['DOPPIA', '--kind', 'api', '--origin', 'https://api.test', '--header', 'X-Api-Key', '--query', 'api_key', '--password-stdin'], `${API_KEY}\n`);
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /--header and --query/);

  // origine loopback senza --allow-private: il salvataggio fallisce
  const priv = add(['INTERNA', '--kind', 'api', '--origin', 'http://127.0.0.1:3380', '--header', 'X-Api-Key', '--password-stdin'], `${API_KEY}\n`);
  assert.notEqual(priv.status, 0);
  assert.match(priv.stderr, /allow-private|indirizzo interno/);
});

test('add db e generic: destinazione e usabilità in list', () => {
  const db = add(['DB_RO', '--kind', 'db', '--engine', 'postgres', '--host', 'db.test', '--database', 'app', '--user', 'app_ro', '--password-stdin'], `${DB_PW}\n`);
  assert.equal(db.status, 0, db.stderr);
  const gen = add(['GH', '--kind', 'generic', '--password-stdin'], `${GEN}\n`);
  assert.equal(gen.status, 0, gen.stderr);

  const list = yano(['list']);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /STRIPE\s+api\s+http:\/\/127\.0\.0\.1:3380/);
  assert.match(list.stdout, /DB_RO\s+db\s+postgres:\/\/db\.test:5432\/app/);
  assert.match(list.stdout, /GH\s+generic\s+\(stored\).*agents: no/);
  for (const value of VALUES) assert.ok(!list.stdout.includes(value), 'valore in list');
});

test('use: dichiara il programma che usa il valore (il valore non si muove)', () => {
  const use = yano(['use', 'GH', '--program', process.execPath, '--env', 'GH_TOKEN', '--mode', 'exec', '--allow-args', '--json']);
  assert.equal(use.status, 0, use.stderr);
  assert.ok(!use.stdout.includes(GEN));
  const list = yano(['list']);
  assert.match(list.stdout, /STRIPE               api     http:\/\/127\.0\.0\.1:3380                  agents: yes   used by: -/);
  // solo i generic hanno un modo d'uso
  assert.notEqual(yano(['use', 'STRIPE', '--program', process.execPath, '--env', 'X']).status, 0);
  // edit non segreto: cambia l'origine senza toccare la chiave
  const edit = yano(['edit', 'STRIPE', '--origin', 'http://127.0.0.1:3380/v1', '--methods', 'GET,POST', '--paths', '/v1/*']);
  assert.notEqual(edit.status, 0, 'origine con percorso: rifiutata');
});

test('edit api parziale: --origin conserva chiave, autenticazione, allow e allowPrivate', async () => {
  const vault = await import('../src/vault.mjs');
  const before = vault.secret('STRIPE');
  const policyBefore = JSON.stringify(vault.loadPolicy(vault.dir));
  const r = yano(['edit', 'STRIPE', '--origin', 'http://127.0.0.1:3399']);
  assert.equal(r.status, 0, r.stderr);
  const after = vault.secret('STRIPE');
  assert.equal(after.origin, 'http://127.0.0.1:3399');
  assert.equal(after.key, before.key, 'la chiave non deve cambiare');
  assert.deepEqual(after.auth, before.auth, 'autenticazione non deve cambiare');
  assert.deepEqual(after.allow, before.allow, 'metodi e percorsi non devono cambiare');
  assert.deepEqual(after.rate, before.rate);
  assert.equal(after.allowPrivate, true, 'allowPrivate custodito non deve perdersi');
  assert.equal(JSON.stringify(vault.loadPolicy(vault.dir)), policyBefore, 'la policy dei team non cambia');
});

test('import-env: il valore passa in cassaforte e .env lo perde solo dopo la verifica', () => {
  const envFile = path.join(HOME, '.env');
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(envFile, `FAKE_TOKEN=Fake-Env-Token-555\nNOME_ORDINARIO=ciao\n`, { mode: 0o600 });
  const r = yano(['import-env', 'FAKE_TOKEN']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('Fake-Env-Token-555'));
  assert.match(r.stdout, /FAKE_TOKEN moved into the vault \(generic\)\. Agents: no/);
  const after = fs.readFileSync(envFile, 'utf8');
  assert.ok(!after.includes('FAKE_TOKEN'), '.env deve perdere la variabile');
  assert.match(after, /NOME_ORDINARIO=ciao/);
  assert.match(yano(['list']).stdout, /FAKE_TOKEN\s+generic/);

  // nome assente: errore, .env intatto
  const missing = yano(['import-env', 'NON_ESISTE']);
  assert.notEqual(missing.status, 0);
  // già in cassaforte: errore, .env intatto
  fs.appendFileSync(envFile, 'FAKE_TOKEN=altro-valore-finto\n');
  const dup = yano(['import-env', 'FAKE_TOKEN']);
  assert.notEqual(dup.status, 0);
  assert.match(dup.stderr, /secret "[\s\S]*" already in the vault: use yano vault edit/);
  assert.match(fs.readFileSync(envFile, 'utf8'), /FAKE_TOKEN=altro-valore-finto/);
  // ripristina il file per i controlli successivi
  fs.writeFileSync(envFile, `NOME_ORDINARIO=ciao\nSTRIPE_API_KEY=Fake-Env-Token-555\n`, { mode: 0o600 });
});

test('import-env: un solo MCP che cita ${NOME} diventa il modo d\u0027uso (mcp)', async () => {
  const vault = await import('../src/vault.mjs');
  const envFile = path.join(HOME, '.env');
  fs.appendFileSync(envFile, 'MCP_TOKEN=Fake-Mcp-Token-556\n');
  const teams = [{ name: 't', agents: { a: { mcp: { gh: { command: 'node', args: ['--serve'], requires: ['MCP_TOKEN'] } } } } }];
  const r = vault.importEnv('MCP_TOKEN', { teams });
  assert.equal(r.mode, 'mcp');
  assert.equal(vault.secret('MCP_TOKEN').use.env, 'MCP_TOKEN');
  assert.equal(path.isAbsolute(vault.secret('MCP_TOKEN').use.command), true, 'comando risolto in percorso assoluto');
  assert.ok(!fs.readFileSync(envFile, 'utf8').includes('MCP_TOKEN'));
  // due forme discordi: errore e .env resta intatto
  fs.appendFileSync(envFile, 'DOPPIO=MCP-Doppio-557\n');
  const many = [
    { name: 't', agents: { a: { mcp: { uno: { command: process.execPath, args: ['-a'], requires: ['DOPPIO'] } } } } },
    { name: 'u', agents: { a: { mcp: { due: { command: process.execPath, args: ['-b'], requires: ['DOPPIO'] } } } } },
  ];
  assert.throws(() => vault.importEnv('DOPPIO', { teams: many }), /--use-program/);
  assert.match(fs.readFileSync(envFile, 'utf8'), /DOPPIO=MCP-Doppio-557/);
  // un MCP solo "disponibile" (mcpAvailable, non ancora acceso) vale come modo d'uso
  fs.appendFileSync(envFile, 'DISP_TOKEN=Fake-Disp-Token-558\n');
  const available = [{ name: 't', agents: { a: { mcp: {} } }, mcpAvailable: { ctx: { config: { command: 'node', args: ['-y', 'finto'] }, needs: ['DISP_TOKEN'], roles: ['a'] } } }];
  const disp = vault.importEnv('DISP_TOKEN', { teams: available });
  assert.equal(disp.mode, 'mcp');
  assert.deepEqual(vault.secret('DISP_TOKEN').use.args, ['-y', 'finto']);
  assert.equal(path.isAbsolute(vault.secret('DISP_TOKEN').use.command), true);
});

test('yano env: avviso per i nomi che sembrano segreti, nessun valore', () => {
  const r = yano(['list'], { cmd: 'env' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /YANO_OWNER                   yano                         Your name: it is how the agents address you/);
  assert.doesNotMatch(r.stdout, /NOME_ORDINARIO: sembra un segreto/);
  for (const value of VALUES) assert.ok(!r.stdout.includes(value), 'valore in yano env');
});

test('status, audit, list: mai il valore dei segreti', () => {
  for (const [cmd, args] of [['vault', ['status']], ['vault', ['audit', '20']], ['vault', ['list']]]) {
    const r = yano(args, { cmd });
    assert.equal(r.status, 0, r.stderr);
    for (const value of [...VALUES, 'Fake-Mcp-Token-556']) assert.ok(!r.stdout.includes(value), `${cmd} ${args} ha stampato un valore`);
  }
});

test('edit api parziale: --scheme non perde il nome dell intestazione', async () => {
  const vault = await import('../src/vault.mjs');
  const before = vault.secret('STRIPE');
  assert.equal(before.auth.name, 'X-Api-Key');
  const r = yano(['edit', 'STRIPE', '--scheme', 'Token']);
  assert.equal(r.status, 0, r.stderr);
  const after = vault.secret('STRIPE');
  assert.equal(after.auth.name, 'X-Api-Key', 'il nome dell intestazione non deve tornare al default');
  assert.equal(after.auth.scheme, 'Token');
  assert.equal(after.key, before.key, 'la chiave non si tocca senza --password-stdin');
});

test('percorsi: ogni comando legge e scrive solo sotto YANO_HOME, mai nel HOME dell utente', () => {
  const sentinel = path.join(tmp, 'home-sentinel');
  fs.mkdirSync(sentinel, { recursive: true });
  const sandbox = path.join(tmp, 'yano-sandbox');
  // HOME dell'utente finto: se qualcosa scrive "a casa", lo si vede qui
  const env = () => {
    const e = { ...process.env, HOME: sentinel, YANO_HOME: sandbox, YANO_VAULT_PORT: String(port) };
    delete e.YSECRET_HOME;
    return e;
  };
  const run = (args) => spawnSync(process.execPath, [bin, 'vault', ...args], { input: '', encoding: 'utf8', env: env() });
  assert.equal(run(['init']).status, 0);
  const add = spawnSync(process.execPath, [bin, 'vault', 'add', 'GEN', '--kind', 'generic', '--password-stdin'], {
    input: 'valore-finto-xyz\n',
    encoding: 'utf8',
    env: env(),
  });
  assert.equal(add.status, 0, add.stderr);
  const list = run(['list']);
  assert.equal(list.status, 0, list.stderr);
  assert.ok(list.stdout.includes(sandbox), 'list deve stampare il percorso sotto YANO_HOME');
  assert.ok(fs.existsSync(path.join(sandbox, 'secrets', 'vault.enc')), 'la cassaforte sta sotto YANO_HOME');
  assert.deepEqual(fs.readdirSync(sentinel), [], 'nessun file scritto nel HOME dell utente');
  assert.equal(run(['audit', '5']).status, 0);
});

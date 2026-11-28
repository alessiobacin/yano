// Il gestore segreti è un servizio di yano: parte e si ferma con yano, e health lo controlla davvero.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-vault-health-'));
process.env.YANO_HOME = path.join(tmp, 'home');
process.env.YANO_VAULT_PORT = '3210'; // porta riservata a questo task

const vault = await import('../src/vault.mjs');
const health = await import('../src/health.mjs');

test('nessuna cassaforte: health lo dice, non finge che vada tutto bene', async () => {
  assert.equal(vault.initialized(), false);
  const check = await health.checkVault();
  assert.equal(check.ok, false);
  assert.match(check.detail, /vault init/);
  assert.equal((await vault.start()).started, false);
});

test('init: cassaforte, chiave e token del Mac, tutti 0600', () => {
  vault.init({ secret: 'passphrase-di-prova' });
  assert.equal(vault.initialized(), true);
  assert.equal(fs.statSync(vault.keyFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(vault.home, 'vault.enc')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(vault.dir, 'tokens.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(vault.dir, 'agent-tokens.json')).mode & 0o777, 0o600);
  // niente contiene il valore della passphrase in chiaro tranne la chiave del servizio
  assert.ok(!fs.readFileSync(path.join(vault.home, 'vault.enc'), 'utf8').includes('passphrase-di-prova'));
  // i token dei team si creano a mano, non all'init
  assert.equal(vault.agentToken(vault.dir, 'dev'), null);
});

test('parte, risponde davvero, non parte due volte, si ferma', async () => {
  const started = await vault.start();
  assert.equal(started.started, true);
  assert.equal(Number.isInteger(vault.pid()), true);
  assert.notEqual(vault.pid(), process.pid, 'gira fuori dal processo di yano');

  const check = await health.checkVault();
  assert.equal(check.ok, true, check.detail);
  assert.match(check.detail, /3210/);

  // health controlla la risposta, non solo che ci sia un processo
  const again = await vault.start();
  assert.deepEqual(again, { started: false, reason: 'già attivo' });

  assert.deepEqual(await vault.stop(), { stopped: true });
  assert.equal(vault.pid(), null);
  assert.equal((await health.checkVault()).ok, false);
  assert.equal(fs.existsSync(vault.pidFile), false);
});

test('i controlli di yano includono il gestore segreti', async () => {
  const names = (await health.checkAll({ probe: false, boxes: false })).map((c) => c.name);
  assert.ok(names.includes('segreti'), names.join(', '));
});

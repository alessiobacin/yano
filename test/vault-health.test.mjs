// Il gestore segreti è un servizio di yano: parte e si ferma con yano, e health lo controlla davvero.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freePort } from './ports.mjs';

// Il broker apre un socket unix: nel container /tmp è una cartella del Mac e non li supporta, /dev/shm sì.
const tmp = fs.mkdtempSync(path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), 'yano-vault-health-'));
process.env.YANO_HOME = path.join(tmp, 'home');
const port = await freePort();
process.env.YANO_VAULT_PORT = String(port); // porta effimera: niente collisioni in parallelo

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
  assert.match(check.detail, new RegExp(String(port)));

  // health controlla la risposta, non solo che ci sia un processo
  const again = await vault.start();
  assert.deepEqual(again, { started: false, reason: 'already running' });

  assert.deepEqual(await vault.stop(), { stopped: true });
  assert.equal(vault.pid(), null);
  assert.equal((await health.checkVault()).ok, false);
  assert.equal(fs.existsSync(vault.pidFile), false);
});

test('i controlli di yano includono il gestore segreti', async () => {
  const names = (await health.checkAll({ probe: false, boxes: false })).map((c) => c.name);
  assert.ok(names.includes('segreti'), names.join(', '));
});

test('il gestore segreti dice il commit che esegue, e check() vede quello vecchio', { timeout: 60_000 }, async () => {
  const { REV } = await import('../src/rev.mjs');
  assert.match(REV, /^[0-9a-f]{40}$/);
  await vault.start();
  try {
    // /v1/health porta il commit: additivo, il resto invariato.
    const token = JSON.parse(fs.readFileSync(path.join(vault.dir, 'agent-tokens.json'), 'utf8')).__host;
    const body = await (await fetch(`${vault.url()}/v1/health`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal(body.ok, true);
    assert.equal(body.rev, REV);

    // Lo stesso commit: ok come prima, col commit nel dettaglio.
    const ok = await vault.check();
    assert.equal(ok.ok, true, ok.detail);
    assert.equal(ok.rev, REV);
    assert.match(ok.detail, new RegExp(REV.slice(0, 7)));
    assert.equal((await vault.check({ rev: REV })).ok, true);

    // Un commit diverso: vecchio, mai un'eccezione.
    const stale = await vault.check({ rev: '0'.repeat(40) });
    assert.equal(stale.ok, false);
    assert.equal(stale.stale, true);
    assert.match(stale.detail, /running [0-9a-f]{7}, expected 0000000 \(yano up\)/);
  } finally {
    await vault.stop();
  }
});

test('restart(): processo nuovo, stesso servizio, ancora sano', { timeout: 60_000 }, async () => {
  await vault.start();
  const before = vault.pid();
  const again = await vault.restart();
  assert.equal(again.started, true);
  assert.notEqual(vault.pid(), before, 'il gestore segreti è un processo nuovo');
  assert.equal((await vault.check()).ok, true);
  await vault.stop();
  assert.equal(vault.pid(), null);
});

test('subito dopo il riavvio conta solo che risponda: il commit servito può essere un altro', () => {
  // L'aggiornamento riavvia il gestore segreti dal processo vecchio, che ha ancora il REV di prima:
  // il nuovo processo serve il commit nuovo, quindi confrontarlo col chiamante lo farebbe sembrare
  // guasto e il riavvio fallirebbe sempre.
  assert.equal(vault.alive({ ok: true, rev: '0'.repeat(40) }), true, 'commit diverso, ma è vivo');
  assert.equal(vault.alive({ ok: true }), true);
  assert.equal(vault.alive({ ok: false, rev: 'a'.repeat(40) }), false, 'risponde ma non è sano');
  assert.equal(vault.alive(null), false, 'non risponde');
  assert.equal(vault.alive(undefined), false);
});

test('restart() riesce anche se chi chiama esegue un altro commit (è il caso dell\'aggiornamento)', { timeout: 60_000 }, async () => {
  const { execFileSync } = await import('node:child_process');
  await vault.start();
  // Un repository diverso: il processo che parte da disco serve QUEL commit, mentre chi chiama
  // (questo processo) resta sul suo. È esattamente la situazione dell'aggiornamento: i servizi
  // sono riavviati dal motore vecchio, prima che il motore nuovo prenda il posto.
  const other = fs.mkdtempSync(path.join(tmp, 'altro-commit-'));
  execFileSync('git', ['init', '-q', '-b', 'main', other]);
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: other });
  const before = vault.pid();
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(other, '.git'); // il figlio legge il HEAD da qui
  try {
    const r = await vault.restart();
    assert.equal(r.started, true, 'il gestore nuovo parte anche se il commit servito è diverso');
    assert.notEqual(vault.pid(), before, 'processo nuovo');
    // Il giudizio «vecchio» resta corretto e serve all\'health: è il riavvio che non deve dipenderne.
    const c = await vault.check();
    assert.equal(c.stale, true);
    assert.match(c.detail, /running .{7}, expected .{7}/);
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
    await vault.stop();
  }
});

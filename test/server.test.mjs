// yano server add|check su un server finto a 127.0.0.1:3350 (porta riservata a questo task).
// Terminale locale, mai agenti: creazione, ripetizione, differenze, rifiuti, nessun valore in output.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startFakeSsh } from '../broker/test/helpers/fakessh.mjs';
import { createHost } from '../broker/test/helpers/fakehost.mjs';
import { PROFILE, generateDeployKey, renderSudoers } from '../broker/lib/broker/deploy.mjs';

const PORT = 3350;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-server-cli-'));
const ADMIN_KEY = generateDeployKey();
const keyFile = path.join(HOME, 'admin-key.pem');
fs.writeFileSync(keyFile, ADMIN_KEY.privateKey, { mode: 0o600 });

let running = null;
after(async () => {
  if (running) await running.close();
});

/** Un solo server finto per volta sulla porta riservata. */
async function host({ deploy = false, marker = null, ...patch } = {}) {
  if (running) await running.close();
  const fake = createHost({ deployMarker: marker, ...patch });
  const sshd = await startFakeSsh({ port: PORT, user: ['ubuntu', 'deploy'], password: 'pw', acceptKey: true, onCommand: fake.onCommand });
  running = sshd;
  if (deploy) {
    fake.state.users.deploy = { uid: 1001, gid: 1001, home: '/home/deploy', shell: '/bin/bash', locked: true, groups: ['deploy'] };
    fake.write('/home/deploy/.ssh/authorized_keys', `${ADMIN_KEY.publicKey}\n`, 'deploy', '0600');
    fake.write('/etc/sudoers.d/yano-deploy', renderSudoers(PROFILE), 'root', '0440');
    Object.assign(fake.state.appDir, { exists: true, owner: 'deploy', group: 'deploy', mode: '755' });
  }
  trustHost(sshd.knownHostsLine());
  return { fake, sshd };
}

const secretsDir = () => path.join(HOME, 'secrets');
function trustHost(line) {
  fs.mkdirSync(secretsDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(secretsDir(), 'known_hosts'), line + '\n', { mode: 0o600 });
}

// spawn asincrono: il server finto vive in questo processo e deve poter rispondere
function cli(args, { input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'bin', 'yano.mjs'), ...args], {
      env: { ...process.env, YANO_HOME: HOME },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}

const addArgs = (name, extra = []) => [
  'server', 'add', name, '--host', '127.0.0.1', '--port', String(PORT), '--user', 'ubuntu',
  '--auth', 'key', '--key-file', keyFile, '--sudo', 'nopasswd', '--app-dir', '/var/www', ...extra,
];

const initVault = async () => {
  const r = await cli(['vault', 'init']);
  assert.equal(r.status, 0, r.stderr);
};
await initVault();

test('yano server add prepara il server: utente deploy, chiave, sudoers, accesso provato', async () => {
  const { fake } = await host();
  const r = await cli(addArgs('COMMON', ['--yes']));
  assert.equal(r.status, 0, r.stderr + r.stdout);
  // segreto registrato (solo nomi in output)
  assert.match((await cli(['vault', 'list'])).stdout, /COMMON/);
  // utente deploy: shell prevista, password bloccata
  assert.equal(fake.state.users.deploy.locked, true);
  assert.equal(fake.state.users.deploy.shell, '/bin/bash');
  // authorized_keys: solo la nuova riga
  const keys = fake.read('/home/deploy/.ssh/authorized_keys').content.trim().split('\n');
  assert.equal(keys.length, 1);
  assert.match(keys[0], /^ssh-ed25519 \S+ yano-deploy$/);
  // sudoers valido, senza ALL, senza shell né editor
  const sudoers = fake.read('/etc/sudoers.d/yano-deploy');
  assert.equal(sudoers.owner, 'root');
  assert.ok(!/\bALL\b/.test(sudoers.content));
  assert.ok(!/(^|\s)(bash|sh|vi|nano)(\s|$)/.test(sudoers.content));
  assert.equal(fake.state.appDir.owner, 'deploy');
  // nessun valore in output: né password, né chiavi
  assert.ok(!r.stdout.includes(ADMIN_KEY.privateKey.split('\n')[1]));
  assert.match(r.stdout, /ok/);
});

test('yano server check due volte: la seconda non modifica nulla', async () => {
  const { fake } = await host();
  await cli(addArgs('DUE', ['--yes']));
  const writes = fake.state.writes.length;
  const r = await cli(['server', 'check', 'DUE', '--yes']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /niente da fare/);
  assert.equal(fake.state.writes.length, writes, 'la seconda esecuzione non scrive');
});

test('yano server check mostra le differenze e rispondendo n non cambia nulla (uscita 1)', async () => {
  const { fake } = await host();
  await cli(addArgs('DIFF', ['--yes']));
  Object.assign(fake.state.appDir, { owner: 'root', group: 'root' });
  const writes = fake.state.writes.length;
  const r = await cli(['server', 'check', 'DIFF'], { input: 'n\n' });
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stdout, /differenza/);
  assert.match(r.stdout, /\/var\/www/);
  assert.equal(fake.state.writes.length, writes, 'rispondendo n il server resta com era');
});

test('sudoers che non passa visudo -cf: nessun file installato, uscita 1', async () => {
  const { fake } = await host();
  await cli(addArgs('BADSUDO', ['--yes']));
  fake.state.visudoBroken = true;
  fake.state.files.delete('/etc/sudoers.d/yano-deploy');
  const before = fake.state.writes.length;
  const r = await cli(['server', 'check', 'BADSUDO', '--yes']);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.equal(fake.read('/etc/sudoers.d/yano-deploy'), undefined, 'nessun file installato');
  const done = fake.state.writes.slice(before);
  assert.ok(done.some((w) => /^cat > \/tmp\/yano-deploy[.][A-Za-z0-9]{8}\/sudoers[.]new$/.test(w)), 'si scrive nella cartella temporanea di questa esecuzione');
  assert.ok(!done.some((w) => /yano-deploy[.]sudoers[.](tmp|bak)/.test(w)), 'nessun nome fisso nel temporaneo');
  assert.ok(!done.some((w) => w.startsWith('install -m 0440')), 'niente installato dopo visudo fallito');
});

test('utente deploy esistente senza marker: unmanaged, con conferma', async () => {
  const { fake } = await host({ marker: '{"managedBy":"altro"}' });
  const r = await cli(addArgs('UNMANAGED', ['--yes']));
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /unmanaged/);
  assert.ok(fake.state.writes.length > 0);
});

test('yano server e yano vault bloccati nel bash degli agenti', async () => {
  const { localBlock } = await import('../src/guard.mjs');
  for (const c of ['yano server add COMMON', 'node bin/yano.mjs server check COMMON', 'yano vault list']) {
    assert.ok(localBlock(c), c);
  }
  assert.equal(localBlock('yano status t1'), null);
});

test('flusso guidato: più risposte di fila vengono lette tutte (nessuna domanda saltata)', async () => {
  const { fake } = await host();
  // host, porta, utente, tipo di accesso, file della chiave, sudo, directory: una riga per domanda
  const input = `${PORT}\nubuntu\nkey\n${keyFile}\nnopasswd\n/var/www\n`;
  const r = await cli(['server', 'add', 'GUIDATO', '--host', '127.0.0.1', '--yes'], { input });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match((await cli(['vault', 'list'])).stdout, /GUIDATO/);
  // la porta letta è quella giusta, non il default 22
  assert.equal(fake.state.users.deploy !== undefined, true, 'deploy preparato sulla porta risposta');
});

test('stdin che finisce senza --yes: esce 1 subito, senza attese', async () => {
  await host();
  const started = Date.now();
  const r = await cli(['server', 'add', 'SENZAINPUT', '--host', '127.0.0.1', '--yes'], { input: '' });
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.ok(Date.now() - started < 10_000, `troppo lento: ${Date.now() - started}ms`);
});

test('stato non leggibile (unknown): nessuna modifica e uscita 1', async () => {
  const { fake } = await host();
  await cli(addArgs('CIECO', ['--yes']));
  fake.state.readBroken = true;
  const writes = fake.state.writes.length;
  const r = await cli(['server', 'check', 'CIECO', '--yes']);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stdout, /stato di deploy: unknown/);
  assert.equal(fake.state.writes.length, writes, 'unknown non deve scrivere nulla');
});

test('add senza sudo: si ferma con un messaggio chiaro e non tocca il server', async () => {
  const { fake } = await host();
  const writes = fake.state.writes.length;
  const r = await cli(['server', 'add', 'NOSUDO', '--host', '127.0.0.1', '--port', String(PORT), '--user', 'ubuntu',
    '--auth', 'key', '--key-file', keyFile, '--sudo', 'nessuno', '--app-dir', '/var/www', '--yes']);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stderr + r.stdout, /serve sudo/);
  assert.equal(fake.state.writes.length, writes, 'niente scritture sul server');
});

test('se la validazione finale fallisce, il sudoers che c era viene rimesso (non cancellato)', async () => {
  const { fake } = await host();
  await cli(addArgs('RIPRISTINO', ['--yes']));
  // deriva: stesso elenco ma contenuto diverso, quindi il piano vuole reinstallarlo
  const drifted = fake.read('/etc/sudoers.d/yano-deploy').content.replace('# gestito da yano', '# modificato a mano');
  fake.write('/etc/sudoers.d/yano-deploy', drifted, 'root', '0440');
  fake.state.finalCheckBroken = true;
  const r = await cli(['server', 'check', 'RIPRISTINO', '--yes']);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.equal(fake.read('/etc/sudoers.d/yano-deploy').content, drifted, 'il file di prima torna al suo posto');
});

test('add non registra il segreto se sudo non funziona', async () => {
  const { fake } = await host({ sudoPassword: 'un-altra-password' });
  const r = await cli(['server', 'add', 'SUDOROTTO', '--host', '127.0.0.1', '--port', String(PORT), '--user', 'ubuntu',
    '--auth', 'key', '--key-file', keyFile, '--sudo', 'password', '--sudo-password-stdin', '--app-dir', '/var/www', '--yes'],
  { input: 'password-sbagliata\n' });
  assert.equal(r.status, 1, r.stderr + r.stdout);
  // niente segreto a metà: senza sudo non si è registrato nulla
  assert.ok(!(await cli(['vault', 'list'])).stdout.includes('SUDOROTTO'), 'il segreto non deve restare registrato');
  assert.equal(fake.state.writes.length, 0, 'nessuna scrittura sul server');
});

test('check --sudo nessuno non toglie sudo senza conferma', async () => {
  await host();
  await cli(addArgs('TOGLISUDO', ['--yes']));
  // senza --yes non si azzera niente (nessuna risposta -> annullato)
  const no = await cli(['server', 'check', 'TOGLISUDO', '--sudo', 'nessuno']);
  assert.equal(no.status, 1, no.stderr + no.stdout);
  // sudo è ancora lì: il server resta controllabile
  const still = await cli(['server', 'check', 'TOGLISUDO', '--yes']);
  assert.equal(still.status, 0, still.stderr + still.stdout);
  // con --yes la rimozione è esplicita e il comando lo dice
  const gone = await cli(['server', 'check', 'TOGLISUDO', '--sudo', 'nessuno', '--yes']);
  assert.equal(gone.status, 1, gone.stderr + gone.stdout);
  assert.match(gone.stdout, /sudo rimosso/);
  const after = await cli(['server', 'check', 'TOGLISUDO', '--yes']);
  assert.equal(after.status, 1, after.stderr + after.stdout);
  assert.match(after.stdout, /manca sudo/);
});

// Segreti registrati prima della v13 (senza blocco deploy): un semplice `vault add`.
const vaultAdd = (name) => cli(['vault', 'add', name, '--kind', 'ssh', '--host', '127.0.0.1', '--port', String(PORT),
  '--user', 'ubuntu', '--auth', 'key', '--key-file', keyFile]);

test('check su un segreto v2: non tocca il server e dice come aggiungere sudo', async () => {
  const { fake } = await host();
  assert.equal((await vaultAdd('VECCHIO')).status, 0);
  const writes = fake.state.writes.length;
  const r = await cli(['server', 'check', 'VECCHIO', '--yes']);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.equal(fake.state.writes.length, writes, 'un segreto v2 non deve cambiare il server');
  assert.match(r.stdout + r.stderr, /yano server check VECCHIO --sudo/);
});

test('check --sudo su un segreto v2: registra sudo e prepara deploy', async () => {
  const { fake } = await host();
  assert.equal((await vaultAdd('VECCHIO2')).status, 0);
  const r = await cli(['server', 'check', 'VECCHIO2', '--sudo', 'nopasswd', '--yes']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(fake.state.writes.length > 0, 'ora il server viene preparato');
  assert.ok(fake.read('/etc/sudoers.d/yano-deploy'), 'sudoers installato');
  assert.ok(fake.read('/home/deploy/.yano-deploy'), 'marker scritto');
  // la seconda volta: niente da fare, sempre 0
  const again = await cli(['server', 'check', 'VECCHIO2', '--yes']);
  assert.equal(again.status, 0, again.stderr + again.stdout);
  assert.match(again.stdout, /niente da fare/);
});

test('--credentials vuoto non è accettato in silenzio', async () => {
  const r = await cli(['task', '-', 't', 'd', 'dev', '--credentials', '']);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stderr, /--credentials/);
});

test('host key ignota: nessuna accettazione automatica nemmeno con --yes', async () => {
  const { fake } = await host();
  fs.rmSync(path.join(secretsDir(), 'known_hosts'), { force: true });
  const writes = fake.state.writes.length;
  const r = await cli(addArgs('NOKEY', ['--yes']), { input: 'n\n' });
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stderr + r.stdout, /riconosci|non è stata confermata/);
  assert.equal(fake.state.writes.length, writes, 'niente scritture sul server');
});

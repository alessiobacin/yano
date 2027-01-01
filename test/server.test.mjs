// yano server add|check su un server finto a 127.0.0.1 su una porta effimera.
// Terminale locale, mai agenti: creazione, ripetizione, differenze, rifiuti, nessun valore in output.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startFakeSsh } from '../broker/test/helpers/fakessh.mjs';
import { createHost } from '../broker/test/helpers/fakehost.mjs';
import { CTL_PATH, CTL_SCRIPT, PROFILE, generateDeployKey, renderSudoers } from '../broker/lib/broker/deploy.mjs';

let PORT;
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
  const sshd = await startFakeSsh({ port: 0, user: ['ubuntu', 'deploy'], password: 'pw', acceptKey: true, onCommand: fake.onCommand });
  running = sshd;
  PORT = sshd.port;
  if (deploy) {
    fake.state.users.deploy = { uid: 1001, gid: 1001, home: '/home/deploy', shell: '/bin/bash', locked: true, groups: ['deploy'] };
    fake.write('/home/deploy/.ssh/authorized_keys', `${ADMIN_KEY.publicKey}\n`, 'deploy', '0600');
    fake.write('/etc/sudoers.d/yano-deploy', renderSudoers(PROFILE), 'root', '0440');
    fake.write(CTL_PATH, CTL_SCRIPT, 'root', '0755');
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
  assert.ok(!/NOPASSWD:.*\bALL\b|\(ALL\b/.test(sudoers.content), 'ALL solo come campo host');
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
  assert.match(r.stdout, /nothing to do/);
  assert.equal(fake.state.writes.length, writes, 'la seconda esecuzione non scrive');
});

test('yano server check mostra le differenze e rispondendo n non cambia nulla (uscita 1)', async () => {
  const { fake } = await host();
  await cli(addArgs('DIFF', ['--yes']));
  Object.assign(fake.state.appDir, { owner: 'root', group: 'root' });
  const writes = fake.state.writes.length;
  const r = await cli(['server', 'check', 'DIFF'], { input: 'n\n' });
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stdout, /difference/);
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
  assert.ok(done.some((w) => /^tee \/tmp\/yano-deploy[.][A-Za-z0-9]{8}\/sudoers[.]new$/.test(w)), 'si scrive nella cartella temporanea di questa esecuzione');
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
  assert.match(r.stdout, /deploy state: unknown/);
  assert.equal(fake.state.writes.length, writes, 'unknown non deve scrivere nulla');
});

test('add senza sudo: si ferma con un messaggio chiaro e non tocca il server', async () => {
  const { fake } = await host();
  const writes = fake.state.writes.length;
  const r = await cli(['server', 'add', 'NOSUDO', '--host', '127.0.0.1', '--port', String(PORT), '--user', 'ubuntu',
    '--auth', 'key', '--key-file', keyFile, '--sudo', 'nessuno', '--app-dir', '/var/www', '--yes']);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stderr + r.stdout, /sudo is needed/);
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
  assert.match(gone.stdout, /sudo removed/);
  const after = await cli(['server', 'check', 'TOGLISUDO', '--yes']);
  assert.equal(after.status, 1, after.stderr + after.stdout);
  assert.match(after.stdout, /sudo missing/);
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
  assert.match(again.stdout, /nothing to do/);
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
  assert.match(r.stderr + r.stdout, /recogni|was not confirmed/);
  assert.equal(fake.state.writes.length, writes, 'niente scritture sul server');
});

// ── una persona al terminale: le domande si ripetono invece di buttare via tutto ──
process.env.YANO_HOME = HOME; // prima dell'import: la cassaforte legge la home una volta sola
const { serverCommand } = await import('../src/server.mjs');

function person(answers) {
  const io = {
    asked: [], out: [], close() {}, tty: () => true,
    ask: async (question) => { io.asked.push(question); return answers.length ? answers.shift() : ''; },
    log: (m) => io.out.push(String(m)),
    error: (m) => io.out.push(String(m)),
  };
  return io;
}
const saved = async () => (await cli(['vault', 'list'])).stdout;

async function withUserHome(fn) {
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-userhome-'));
  fs.mkdirSync(path.join(userHome, '.ssh'), { mode: 0o700 });
  fs.writeFileSync(path.join(userHome, '.ssh', 'id_ed25519'), ADMIN_KEY.privateKey, { mode: 0o600 });
  const real = process.env.HOME;
  process.env.HOME = userHome;
  try { return await fn(); } finally {
    process.env.HOME = real;
    fs.rmSync(userHome, { recursive: true, force: true });
  }
}

test('risposta sbagliata o file inesistente: si ripete la domanda, senza ristampare quello che è stato scritto', async () => {
  await host();
  await withUserHome(async () => {
    const io = person([String(PORT), 'ubuntu', 'hunter2-typed-here', 'KEY', '/nowhere/at/all', '~/.ssh/id_ed25519', 'nopass', 'nopasswd', '', '', 'n', 'y']);
    assert.equal(await serverCommand('add', ['RIPROVA', '--host', '127.0.0.1'], io), 0, io.out.join('\n'));
    assert.match(io.out.join('\n'), /try again/);
    assert.ok(![...io.out, ...io.asked].join('\n').includes('hunter2'));
  });
  assert.match(await saved(), /RIPROVA/);
});

test('Invio alla domanda della chiave usa quella di ~/.ssh', async () => {
  await host();
  await withUserHome(async () => {
    const io = person([String(PORT), 'ubuntu', '', '', 'nopasswd', '', '', '', 'y']);
    assert.equal(await serverCommand('add', ['PREDEFINITA', '--host', '127.0.0.1'], io), 0, io.out.join('\n'));
    assert.match(io.asked.join('\n'), /Private key file \[.*id_ed25519\]/);
  });
});

test('gestione completa: sudo pieno per deploy, niente domanda sul gruppo docker, cartelle lasciate come sono', async () => {
  const { fake } = await host();
  await withUserHome(async () => {
    const io = person([String(PORT), 'ubuntu', '', '', 'nopasswd', '', 'y', 'y']);
    assert.equal(await serverCommand('add', ['PIENO', '--host', '127.0.0.1'], io), 0, io.out.join('\n'));
    assert.ok(!io.asked.some((q) => q.startsWith('docker group')));
    assert.match(io.out.join('\n'), /FULL administration: any command as root/);
    assert.match(io.out.join('\n'), /WARNING: no backup disk/);
  });
  assert.match(fake.read('/etc/sudoers.d/yano-deploy').content, /^deploy ALL = \(ALL:ALL\) NOPASSWD: ALL$/m);
  assert.equal(fake.state.appDir.exists, false, 'le cartelle delle applicazioni non si toccano');
});

test('accesso rifiutato: messaggio chiaro e niente salvato', async () => {
  await host();
  const io = person([String(PORT), 'Ubuntu', 'key', keyFile, 'nopasswd', '', '']);
  await assert.rejects(
    serverCommand('add', ['RIFIUTATO', '--host', '127.0.0.1'], io),
    /could not log in as Ubuntu@127\.0\.0\.1: the server refused the login\. Nothing was saved/,
  );
  assert.doesNotMatch(await saved(), /RIFIUTATO/);
});

test('in automazione la risposta sbagliata resta un errore, mai ristampata', async () => {
  await host();
  const r = await cli(['server', 'add', 'AUTOMA', '--host', '127.0.0.1'], { input: `${PORT}\nubuntu\nsegreto-scritto-qui\n` });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /"key" or "password" \(nothing was saved\)/);
  assert.ok(!`${r.stdout}${r.stderr}`.includes('segreto-scritto-qui'));
});

test('chiave con passphrase: riconosciuta e aperta solo con quella giusta', async () => {
  const { keyProblem } = await import('../broker/lib/broker/ssh.mjs');
  const { createRequire } = await import('node:module');
  const ssh2 = createRequire(new URL('../broker/package.json', import.meta.url))('ssh2');
  const locked = ssh2.utils.generateKeyPairSync('ed25519', { passphrase: 'pp', cipher: 'aes256-cbc', rounds: 16 });
  assert.equal(keyProblem(locked.private), 'passphrase');
  assert.equal(keyProblem(locked.private, 'wrong'), 'passphrase');
  assert.equal(keyProblem(locked.private, 'pp'), null);
  assert.equal(keyProblem(ADMIN_KEY.privateKey), null);
  assert.equal(keyProblem('not a key'), 'invalid');
  assert.equal(keyProblem(ADMIN_KEY.publicKey), 'invalid');
});

test('server add/check: finché nessun agente ha il server lo dice, e lo autorizza solo con un sì', async () => {
  const vault = await import('../src/vault.mjs');
  await host();
  const granted = () => Object.entries(vault.loadPolicy(vault.dir).agents ?? {}).filter(([, a]) => a.secrets?.includes('ACCESSO')).map(([k]) => k).sort();
  await withUserHome(async () => {
    const no = person([String(PORT), 'ubuntu', '', '', 'nopasswd', '', '', '', 'y']);
    assert.equal(await serverCommand('add', ['ACCESSO', '--host', '127.0.0.1'], no), 0, no.out.join('\n'));
    assert.match(no.asked.join('\n'), /No agent can use ACCESSO yet/);
    assert.match(no.out.join('\n'), /WARNING: no agent can use ACCESSO/);
    assert.deepEqual(granted(), []);
  });

  const yes = person(['y']);
  await serverCommand('check', ['ACCESSO', '--yes'], yes);
  assert.deepEqual(granted(), ['remediation/fixer', 'remediation/triage', 'remediation/verifier'], yes.out.join('\n'));

  const again = person([]);
  await serverCommand('check', ['ACCESSO', '--yes'], again);
  assert.ok(!again.asked.some((q) => /No agent can use/.test(q)));
});

test('server delete --access toglie solo l\'autorizzazione; senza, toglie il server e l\'accesso di yano', async () => {
  const vault = await import('../src/vault.mjs');
  const { fake } = await host();
  const granted = () => Object.entries(vault.loadPolicy(vault.dir).agents ?? {}).filter(([, a]) => a.secrets?.includes('VIA')).map(([k]) => k).sort();
  await withUserHome(async () => {
    const add = person([String(PORT), 'ubuntu', '', '', 'nopasswd', '', '', '', 'y', 'y']);
    assert.equal(await serverCommand('add', ['VIA', '--host', '127.0.0.1'], add), 0, add.out.join('\n'));
  });
  vault.grant(vault.dir, 'remediation/fixer', ['VIA']);
  vault.grant(vault.dir, 'remediation/triage', ['VIA']);
  vault.grant(vault.dir, 'dev/tutto', ['*']);

  await assert.rejects(serverCommand('delete', ['VIA'], person(['n'])), /cancelled/);
  assert.match(await saved(), /VIA/);

  await serverCommand('delete', ['VIA', '--access', '--agent', 'remediation/fixer', '--yes'], person([]));
  assert.ok(!granted().includes('remediation/fixer'));
  assert.ok(granted().includes('remediation/triage'));
  await serverCommand('delete', ['VIA', '--access'], person(['y']));
  assert.deepEqual(granted(), []);
  assert.match(await saved(), /VIA/);
  assert.equal(fake.state.scripts.length, 0, 'togliere l\'autorizzazione non tocca il server');

  fake.state.scriptBroken = true;
  await assert.rejects(serverCommand('delete', ['VIA', '--yes'], person([])), /was not deleted.*--keep-server/);
  assert.match(await saved(), /VIA/);
  fake.state.scriptBroken = false;

  const key = vault.secret('VIA').deploy.publicKey.split(' ')[1];
  const del = person(['y']);
  assert.equal(await serverCommand('delete', ['VIA'], del), 0, del.out.join('\n'));
  assert.match(fake.state.scripts.at(-1), new RegExp(key.replace(/[+]/g, '\\+')));
  assert.doesNotMatch(await saved(), /VIA/);
  assert.ok(vault.loadPolicy(vault.dir).agents['dev/tutto'].secrets.includes('*'), 'chi aveva "*" lo conserva');

  await assert.rejects(serverCommand('delete', ['VIA', '--yes'], person([])), /not registered/);
});

test('lo script che toglie l\'accesso leva solo la chiave di yano e le sue regole sudo', async () => {
  const { revokeScript } = await import('../broker/lib/broker/deploy.mjs');
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-revoke-'));
  fs.mkdirSync(path.join(dir, '.ssh'));
  const keys = path.join(dir, '.ssh', 'authorized_keys');
  const sudoers = path.join(dir, 'sudoers');
  const mine = generateDeployKey().publicKey;
  const other = generateDeployKey('altro').publicKey;
  const run = (options) => spawnSync('bash', ['-s'], { encoding: 'utf8', input: `getent() { echo 'deploy:x:1:1::${dir}:/bin/bash'; }\n${revokeScript({ publicKey: mine, sudoersPath: sudoers, ...options })}` });
  try {
    fs.writeFileSync(keys, `${other}\n${mine}\n`);
    fs.writeFileSync(sudoers, 'x');
    assert.equal(run({}).status, 0);
    assert.equal(fs.readFileSync(keys, 'utf8'), `${other}\n`);
    assert.ok(!fs.existsSync(sudoers));
    fs.writeFileSync(keys, `${mine}\n`);
    fs.writeFileSync(sudoers, 'x');
    assert.equal(run({ sudoers: false }).status, 0, 'anche quando non resta nessuna chiave');
    assert.equal(fs.readFileSync(keys, 'utf8').trim(), '');
    assert.ok(fs.existsSync(sudoers));
    assert.throws(() => revokeScript({ publicKey: 'x; rm -rf /' }), /invalid/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

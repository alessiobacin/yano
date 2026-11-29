// Profilo deploy senza server: piano puro, sudoers chiuso, validazione visudo obbligatoria.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ssh2 from 'ssh2';
import {
  PROFILE, SUDO_COMMANDS, applyDeploy, generateDeployKey, observeDeploy, planDeploy, renderSudoers,
} from '../lib/broker/deploy.mjs';
import { createHost } from './helpers/fakehost.mjs';

const { utils } = ssh2;
const KEY = utils.generateKeyPairSync('ed25519').public.split(' ').slice(0, 2).join(' ') + ' yano-deploy';
const profile = { ...PROFILE, publicKey: KEY };

const observed = (patch = {}) => ({
  user: { name: 'deploy', exists: true, home: '/home/deploy', shell: '/bin/bash', locked: true, groups: ['deploy'], readFailed: false },
  marker: { managedBy: 'yano', user: 'deploy', createdAt: '2026-01-01T00:00:00.000Z' },
  appDir: { path: '/var/www', exists: true, owner: 'deploy', group: 'deploy', mode: '755' },
  authorizedKeys: `${KEY}\n`,
  sudoers: { exists: true, content: renderSudoers(profile), valid: true },
  docker: false,
  ...patch,
});

/** Server finto: risponde alle sole letture, registra ciò che gli arriva. */
function fakeRun(answers = {}) {
  const calls = [];
  const run = async (command, opts = {}) => {
    calls.push({ command, stdin: opts.stdin });
    for (const [re, answer] of Object.entries(answers)) {
      if (new RegExp(re).test(command)) return typeof answer === 'function' ? answer(command) : { code: 0, stdout: answer, stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  run.calls = calls;
  return run;
}

test('piano: utente assente -> missing con creazione, chiave, sudoers, marker, appDir', () => {
  const plan = planDeploy(observed({ user: { ...observed().user, exists: false, shell: null, groups: [] }, marker: null, appDir: { path: '/var/www', exists: false }, authorizedKeys: '', sudoers: { exists: false, content: '', valid: null } }), profile);
  assert.equal(plan.state, 'missing');
  const ids = plan.actions.map((a) => a.id);
  for (const id of ['user', 'authorized-key', 'sudoers', 'marker', 'appDir']) assert.ok(ids.includes(id), id);
  assert.ok(plan.differs.length > 0);
});

test('piano: tutto a posto -> ready senza azioni; seconda esecuzione non tocca nulla', () => {
  const plan = planDeploy(observed(), profile);
  assert.equal(plan.state, 'ready');
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.differs, []);
});

test('piano: differenze mostrate (appDir di un altro proprietario, gruppo docker acceso)', () => {
  const plan = planDeploy(observed({ appDir: { path: '/var/www', exists: true, owner: 'root', group: 'root', mode: '755' }, docker: true }), profile);
  assert.equal(plan.state, 'differs');
  assert.ok(plan.differs.some((d) => d.includes('/var/www') && d.includes('root')));
  assert.ok(plan.actions.some((a) => a.id === 'docker-remove'));
  // chiedere docker lo aggiunge, con l'avviso che equivale a root
  const withDocker = planDeploy(observed(), { ...profile, docker: true });
  assert.ok(withDocker.actions.some((a) => a.id === 'docker-add' && a.describe.includes('root')));
});

test('piano: utente esistente senza marker -> unmanaged, non si sovrascrive in silenzio', () => {
  const plan = planDeploy(observed({ marker: null }), profile);
  assert.equal(plan.state, 'unmanaged');
  assert.ok(plan.differs.some((d) => d.includes('.yano-deploy')));
  assert.ok(plan.actions.some((a) => a.id === 'marker'));
});

test('piano: marker di un altro strumento -> unmanaged, non ready', () => {
  const plan = planDeploy(observed({ marker: { managedBy: 'altro' } }), profile);
  assert.equal(plan.state, 'unmanaged');
  assert.ok(plan.actions.some((a) => a.id === 'marker'));
});

test('piano: lettura fallita -> unknown, nessuna azione', () => {
  const plan = planDeploy(observed({ user: { ...observed().user, readFailed: true } }), profile);
  assert.equal(plan.state, 'unknown');
  assert.deepEqual(plan.actions, []);
});

test('sudoers: nessun ALL, nessuna shell o editor, un comando per riga', () => {
  const text = renderSudoers(profile);
  assert.ok(!/\bALL\b/.test(text), text);
  for (const bad of ['bash', 'sh ', 'vi', 'nano', 'sed', 'tee', 'chown', 'chmod', 'rm ', 'dd ', 'sudo']) {
    assert.ok(!new RegExp(`(^|[\\s:,/])${bad.trim()}([\\s,]|$)`).test(text), `${bad} in ${text}`);
  }
  const lines = text.trim().split('\n');
  assert.equal(lines[0], '# gestito da yano: non modificare a mano');
  assert.equal(lines.length, SUDO_COMMANDS.length + 1);
  assert.ok(text.includes('restart yano-*.service'));
});

test('sudoers: un comando vietato viene rifiutato prima di scrivere', () => {
  for (const command of ['ALL', '/bin/bash', '/usr/bin/tee /etc/passwd', 'sudo -i', '/usr/bin/vi /etc/sudoers']) {
    assert.throws(() => renderSudoers({ ...profile, sudo: [command] }), /non ammesso/);
  }
});

test('applyDeploy: sudoers non valido -> nessun file installato, errore, temp tolto', async () => {
  const run = fakeRun({ '^sudo visudo -cf': () => ({ code: 1, stdout: '', stderr: 'parse error' }) });
  const plan = planDeploy(observed({ sudoers: { exists: false, content: '', valid: null } }), profile);
  const sudoers = plan.actions.find((a) => a.id === 'sudoers');
  await assert.rejects(() => applyDeploy(run, [sudoers]), /sudoers/);
  assert.ok(!run.calls.some((c) => c.command.includes('install -m 0440 -o root -g root /tmp/yano-deploy.sudoers.tmp')), 'il file nuovo non deve essere installato');
  assert.ok(run.calls.some((c) => c.command === 'sudo rm -f /tmp/yano-deploy.sudoers.tmp'), 'il file temporaneo si toglie');
});

test('applyDeploy: se la validazione fallisce PRIMA dell install, un sudoers vivo resta intatto', async () => {
  // server con un sudoers valido già installato
  const host = createHost({});
  const live = renderSudoers(profile);
  host.write('/etc/sudoers.d/yano-deploy', live, 'root', '0440');
  host.state.visudoBroken = true; // il controllo sul file temporaneo fallisce
  const run = async (command, opts = {}) => host.exec(command.replace(/^sudo /, ''), { stdin: opts.stdin ?? '' }, { user: 'root' }, true);
  const plan = planDeploy(observed({ sudoers: { exists: true, content: live, valid: false } }), profile);
  const sudoers = plan.actions.find((a) => a.id === 'sudoers');
  await assert.rejects(() => applyDeploy(run, [sudoers]), /sudoers/);
  // il file vivo non si tocca: era valido prima, è valido dopo
  assert.equal(host.read('/etc/sudoers.d/yano-deploy')?.content, live, 'il sudoers vivo è stato cancellato');
});

test('applyDeploy: la copia di sicurezza del sudoers non resta sul server dopo un esito positivo', async () => {
  const run = fakeRun();
  const plan = planDeploy(observed({ sudoers: { exists: false, content: '', valid: null } }), profile);
  const sudoers = plan.actions.find((a) => a.id === 'sudoers');
  await applyDeploy(run, [sudoers]);
  // una copia vecchia rimasta in giro verrebbe "ripristinata" a un guasto successivo
  assert.ok(run.calls.some((c) => c.command === 'sudo rm -f /tmp/yano-deploy.sudoers.bak'), 'la copia di sicurezza va tolta');
});

test('applyDeploy: se la validazione finale fallisce, il sudoers di prima viene ripristinato (non cancellato)', async () => {
  const run = fakeRun({ '^sudo visudo -c$': () => ({ code: 1, stdout: '', stderr: 'parse error' }) });
  const plan = planDeploy(observed({ sudoers: { exists: false, content: '', valid: null } }), profile);
  const sudoers = plan.actions.find((a) => a.id === 'sudoers');
  await assert.rejects(() => applyDeploy(run, [sudoers]), /sudoers/);
  // prima dell'install si salva una copia di quello che c'era
  assert.ok(run.calls.some((c) => c.command.includes('cp -p /etc/sudoers.d/yano-deploy /tmp/yano-deploy.sudoers.bak')), 'manca il backup');
  // e in caso di errore si rimette quello di prima; solo se non c'era si toglie
  const restore = run.calls.map((c) => c.command).find((c) => c.includes('/tmp/yano-deploy.sudoers.bak /etc/sudoers.d/yano-deploy'));
  assert.ok(restore, 'manca il ripristino');
  assert.match(restore, /install -m 0440 -o root -g root \/tmp\/yano-deploy\.sudoers\.bak \/etc\/sudoers\.d\/yano-deploy/);
  assert.match(restore, /&& rm -f \/tmp\/yano-deploy\.sudoers\.bak; else rm -f \/etc\/sudoers\.d\/yano-deploy/);
});

test('applyDeploy: piano pronto applicato in ordine, stdout mai usato come verità', async () => {
  const run = fakeRun();
  const plan = planDeploy(observed({ user: { ...observed().user, exists: false, shell: null, groups: [] }, marker: null, appDir: { path: '/var/www', exists: false }, authorizedKeys: '', sudoers: { exists: false, content: '', valid: null } }), profile);
  const { applied } = await applyDeploy(run, plan.actions);
  assert.deepEqual(applied, ['user', 'appDir', 'authorized-key', 'sudoers', 'marker']);
  assert.ok(run.calls.some((c) => c.command.startsWith('sudo useradd') && c.command.includes('--user-group deploy')));
  assert.ok(run.calls.some((c) => c.command.includes('sudo passwd -l deploy')));
  assert.ok(run.calls.some((c) => c.stdin === `${KEY}\n`), 'la chiave si aggiunge da stdin');
  assert.ok(run.calls.some((c) => c.command.startsWith('sudo cat > /tmp/yano-deploy.sudoers.tmp') && c.stdin.includes('# gestito da yano')));
  // ogni passo passa da sudo: senza, su un host vero fallirebbe tutto
  assert.ok(run.calls.every((c) => c.command.startsWith('sudo ')), run.calls.map((c) => c.command).join(' | '));
});

test('osservazione: usa solo comandi di lettura', async () => {
  const run = fakeRun({
    '^id -u deploy$': '1001\n',
    '^getent passwd deploy$': 'deploy:x:1001:1001::/home/deploy:/bin/bash\n',
    '^id -nG deploy$': 'deploy\n',
    '^(sudo )?passwd -S deploy$': 'deploy L 01/01/2026 0 99999 7 -1\n',
    '^(sudo )?cat .*authorized_keys$': `${KEY}\n`,
    '^stat -c': 'deploy deploy 755\n',
    '^(sudo )?cat /etc/sudoers.d/yano-deploy$': renderSudoers(profile),
    '^(sudo )?cat .*[.]yano-deploy$': '{"managedBy":"yano","user":"deploy"}\n',
    '^(sudo )?visudo -cf': '',
  });
  const o = await observeDeploy(run, profile);
  assert.equal(o.user.exists, true);
  assert.equal(o.user.locked, true);
  assert.equal(o.appDir.owner, 'deploy');
  assert.equal(o.sudoers.valid, true);
  assert.equal(o.marker.managedBy, 'yano');
  for (const { command } of run.calls) {
    // sola lettura; le voci privilegiate passano da sudo (il broker riscrive sudo, non l'agente)
    assert.match(command, /^(sudo )?(id|getent|cat|stat|passwd -S|visudo -c)/, command);
  }
  assert.equal(planDeploy(o, profile).state, 'ready');
});

test('chiave di deploy: si usa ssh-keygen quando è disponibile', () => {
  const pair = utils.generateKeyPairSync('ed25519');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-fakebin-'));
  const bin = path.join(dir, 'ssh-keygen');
  // finto ssh-keygen: legge -f e scrive la coppia (come farebbe quello vero)
  fs.writeFileSync(bin, `#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -f) f="$2"; shift 2;; *) shift;; esac; done\ncat > "$f" <<'P'
${pair.private}
P\ncat > "$f.pub" <<'U'
${pair.public} yano-deploy
U\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${dir}:${before}`;
  try {
    const key = generateDeployKey();
    assert.match(key.privateKey, /^-----BEGIN OPENSSH PRIVATE KEY-----/);
    assert.match(key.publicKey, /^ssh-ed25519 \S+ yano-deploy$/);
  } finally {
    process.env.PATH = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('chiave di deploy: senza ssh-keygen si passa a ssh2, verificata (mai getPublicSSH)', () => {
  const before = process.env.PATH;
  process.env.PATH = path.join(os.tmpdir(), 'non-esiste-questo-bin');
  try {
    const key = generateDeployKey();
    assert.equal(utils.parseKey(key.privateKey).type, 'ssh-ed25519');
    assert.equal(utils.parseKey(key.publicKey).type, 'ssh-ed25519');
    assert.match(key.publicKey, /^ssh-ed25519 \S+ yano-deploy$/);
  } finally {
    process.env.PATH = before;
  }
});

test('chiave di deploy: 50 generazioni di fila si leggono sempre, senza getPublicSSH', () => {
  for (let i = 0; i < 50; i++) {
    const { privateKey, publicKey } = generateDeployKey();
    assert.equal(utils.parseKey(privateKey).type, 'ssh-ed25519');
    assert.equal(utils.parseKey(publicKey).type, 'ssh-ed25519');
    assert.match(publicKey, /^ssh-ed25519 [A-Za-z0-9+/=]+ yano-deploy$/);
  }
});

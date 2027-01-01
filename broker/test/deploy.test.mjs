// Profilo deploy senza server: piano puro, sudoers chiuso, validazione visudo obbligatoria.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import ssh2 from 'ssh2';
import {
  CTL_PATH, CTL_SCRIPT, PROFILE, SUDO_COMMANDS, applyDeploy, generateDeployKey, observeDeploy, planDeploy, renderSudoers,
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
  ctl: CTL_SCRIPT,
  docker: false,
  ...patch,
});

/** Server finto: risponde alle sole letture, registra ciò che gli arriva. */
function fakeRun(answers = {}) {
  const calls = [];
  let temps = 0;
  const run = async (command, opts = {}) => {
    calls.push({ command, stdin: opts.stdin });
    for (const [re, answer] of Object.entries(answers)) {
      if (new RegExp(re).test(command)) return typeof answer === 'function' ? answer(command) : { code: 0, stdout: answer, stderr: '' };
    }
    // come un host vero: una cartella temporanea nuova per ogni esecuzione
    if (/^sudo mktemp -d \/tmp\/yano-deploy[.]XXXXXXXX$/.test(command)) return { code: 0, stdout: `/tmp/yano-deploy.finto${String(temps++).padStart(4, '0')}\n`, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  run.calls = calls;
  return run;
}

/** Lo stesso, ma sull'host finto vero: file e permessi cambiano davvero. */
const hostRun = (host, calls = []) => async (command, opts = {}) => {
  calls.push(command);
  return host.exec(command.replace(/^sudo /, ''), { stdin: opts.stdin ?? '' }, { user: 'root' }, true);
};

const sudoersAction = (state = { exists: false, content: '', valid: null }) =>
  planDeploy(observed({ sudoers: state }), profile).actions.find((a) => a.id === 'sudoers');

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
  // ALL solo come campo host, mai come comando o utente concesso
  assert.ok(text.trim().split('\n').slice(1).every((l) => /^deploy ALL = \(root\) NOPASSWD: \/(?!.*\bALL\b)/.test(l)), text);
  for (const bad of ['bash', 'sh ', 'vi', 'nano', 'sed', 'tee', 'chown', 'chmod', 'rm ', 'dd ', 'sudo']) {
    assert.ok(!new RegExp(`(^|[\\s:,/])${bad.trim()}([\\s,]|$)`).test(text), `${bad} in ${text}`);
  }
  const lines = text.trim().split('\n');
  assert.equal(lines[0], '# gestito da yano: non modificare a mano');
  assert.equal(lines.length, SUDO_COMMANDS.length + 1);
  assert.deepEqual(SUDO_COMMANDS, [CTL_PATH]);
  assert.ok(!text.includes('*'), 'nessuna wildcard nel sudoers');
});

test('sudoers: visudo rifiuta wildcard negli argomenti, il file generato passa', () => {
  const host = createHost({});
  const old = 'deploy ALL = (root) NOPASSWD: /usr/bin/systemctl restart yano-*.service\n';
  host.write('/tmp/sudoers.new', old, 'root', '0600');
  assert.equal(host.exec('visudo -cf /tmp/sudoers.new', {}, { user: 'root' }, true).code, 1);
  host.write('/tmp/sudoers.new', renderSudoers(profile), 'root', '0600');
  assert.equal(host.exec('visudo -cf /tmp/sudoers.new', {}, { user: 'root' }, true).code, 0);
});

test('wrapper: verbo e unità validati prima di systemctl/journalctl', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-ctl-'));
  for (const bin of ['systemctl', 'journalctl']) {
    fs.writeFileSync(path.join(dir, bin), `#!/bin/sh\necho ${bin} "$@"\n`, { mode: 0o755 });
  }
  const script = path.join(dir, 'ctl');
  // sul container i binari veri non ci sono: si puntano ai finti, la logica resta quella del file
  fs.writeFileSync(script, CTL_SCRIPT.replace(/\/usr\/bin\//g, `${dir}/`), { mode: 0o755 });
  const run = (...args) => spawnSync('/bin/sh', [script, ...args], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}` } });
  assert.equal(run('restart', 'yano-sito.service').stdout.trim(), 'systemctl --no-pager restart yano-sito.service');
  assert.equal(run('log', 'yano-sito.service').stdout.trim(), 'journalctl --no-pager -u yano-sito.service');
  for (const args of [['rm', 'yano-sito.service'], ['restart', 'yano-sito.service;id'], ['restart', 'yano-'], ['restart', 'yano-sito.timer'], ['restart', '-sito'], ['restart', 'ssh.service'], ['restart', 'yano-sito.service', 'ssh.service'], ['restart', 'yano-a/../x.service']]) {
    const r = run(...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.equal(r.stdout, '');
  }
});

test('sudoers: un comando vietato viene rifiutato prima di scrivere', () => {
  for (const command of ['ALL', '/bin/bash', '/usr/bin/tee /etc/passwd', 'sudo -i', '/usr/bin/vi /etc/sudoers', '/usr/bin/systemctl restart yano-*.service']) {
    assert.throws(() => renderSudoers({ ...profile, sudo: [command] }), /non ammesso/);
  }
});

test('applyDeploy: sudoers non valido -> nessun file installato, errore, temp tolto', async () => {
  const run = fakeRun({ '^sudo visudo -cf': () => ({ code: 1, stdout: '', stderr: 'parse error' }) });
  await assert.rejects(() => applyDeploy(run, [sudoersAction()]), /sudoers/);
  const all = run.calls.map((c) => c.command);
  const cat = all.find((c) => c.startsWith('sudo tee /tmp/'));
  const dir = cat.split(' ')[2].replace(/\/sudoers[.]new$/, '');
  assert.ok(!all.some((c) => c.startsWith(`sudo install -m 0440 -o root -g root ${dir}/sudoers.new `)), 'il file nuovo non deve essere installato');
  assert.ok(all.includes(`sudo rm -rf ${dir}`), 'la cartella temporanea si toglie');
});

test('applyDeploy: sudoers usa una cartella mktemp fresca per esecuzione, non nomi fissi', async () => {
  const host = createHost({});
  const perRun = [[], []];
  await applyDeploy(hostRun(host, perRun[0]), [sudoersAction()]);
  await applyDeploy(hostRun(host, perRun[1]), [sudoersAction({ exists: true, content: '# diverso\n', valid: true })]);
  assert.equal(host.state.tmpDirs.length, 2, 'una cartella per esecuzione');
  const [d1, d2] = host.state.tmpDirs;
  assert.notEqual(d1, d2, 'la seconda esecuzione non riusa la cartella della prima');
  for (const [i, calls] of perRun.entries()) {
    const dir = [d1, d2][i];
    for (const c of calls) {
      assert.ok(!/yano-deploy[.]sudoers[.](tmp|bak)/.test(c), `nome fisso: ${c}`);
      if (c.startsWith('sudo mktemp -d ')) continue; // qui il template XXXXXXXX è il punto
      for (const p of c.match(/\/tmp\/yano-deploy[.]\S*/g) ?? []) {
        assert.ok(p === dir || p.startsWith(`${dir}/`), `${p} non sta in ${dir}: ${c}`);
      }
    }
    assert.ok(calls.includes(`sudo tee ${dir}/sudoers.new > /dev/null`), 'il nuovo file sta nella cartella di questa esecuzione');
  }
});

test('applyDeploy: mktemp fallisce -> nessun altro passo, vivo intatto', async () => {
  const host = createHost({});
  const live = renderSudoers(profile);
  host.write('/etc/sudoers.d/yano-deploy', live, 'root', '0440');
  const calls = [];
  const run = async (command, opts = {}) => {
    calls.push(command);
    if (command.startsWith('sudo mktemp ')) return { code: 1, stdout: '', stderr: 'no space left' };
    return hostRun(host)(command, opts);
  };
  await assert.rejects(() => applyDeploy(run, [sudoersAction({ exists: true, content: renderSudoers(profile), valid: false })]), /sudoers/);
  assert.deepEqual(calls, ['sudo mktemp -d /tmp/yano-deploy.XXXXXXXX'], 'nessun altro comando dopo mktemp fallito');
  assert.equal(host.read('/etc/sudoers.d/yano-deploy').content, live, 'il vivo non si tocca');
});

test('applyDeploy: copia di sicurezza fallita -> ci si ferma prima di scrivere, vivo intatto, temp tolto', async () => {
  const host = createHost({});
  const live = renderSudoers(profile);
  host.write('/etc/sudoers.d/yano-deploy', live, 'root', '0440');
  host.state.cpBroken = true;
  const calls = [];
  await assert.rejects(() => applyDeploy(hostRun(host, calls), [sudoersAction({ exists: true, content: renderSudoers(profile), valid: false })]), /sudoers/);
  assert.ok(!calls.some((c) => c.startsWith('sudo tee ')), 'niente file nuovo dopo una copia fallita');
  assert.ok(!calls.some((c) => c.startsWith('sudo visudo -cf ')), 'niente validazione dopo una copia fallita');
  assert.ok(!calls.some((c) => c.startsWith('sudo install -m 0440')), 'niente install dopo una copia fallita');
  assert.equal(host.read('/etc/sudoers.d/yano-deploy').content, live, 'il vivo non si tocca');
  assert.deepEqual([...host.state.files.keys()].filter((k) => k.startsWith('/tmp/yano-deploy.')), [], 'la cartella temporanea è stata tolta');
});

test('applyDeploy: un .bak piantato da un altro utente non viene mai letto né installato', async () => {
  const host = createHost({});
  // escalation riprodotta: un deploy senza privilegi pianta una regola che dà una shell
  host.write('/tmp/yano-deploy.sudoers.bak', 'deploy = (root) NOPASSWD: /bin/bash\n', 'deploy', '0644');
  host.state.finalCheckBroken = true;
  const calls = [];
  await assert.rejects(() => applyDeploy(hostRun(host, calls), [sudoersAction()]), /sudoers/);
  assert.equal(host.read('/etc/sudoers.d/yano-deploy'), undefined, 'il file piantato non è finito in /etc/sudoers.d');
  assert.ok(!calls.some((c) => c.includes('/tmp/yano-deploy.sudoers.bak')), 'il file piantato non viene nemmeno letto');
});

test('applyDeploy: ripristino solo se l install è avvenuto e solo da una copia valida di questa esecuzione', async () => {
  // (a) copia di questa esecuzione non valida per visudo -> il vivo si toglie, non si ripristina
  const host = createHost({});
  host.write('/etc/sudoers.d/yano-deploy', '# copia rotta: nessuna regola\n', 'root', '0440');
  host.state.finalCheckBroken = true;
  await assert.rejects(() => applyDeploy(hostRun(host), [sudoersAction({ exists: true, content: 'x', valid: true })]), /sudoers/);
  assert.equal(host.read('/etc/sudoers.d/yano-deploy'), undefined, 'copia non valida: il vivo va tolto');

  // (b) fallimento prima dell'install -> sentinella assente, nessun ripristino, vivo intatto
  const host2 = createHost({});
  const live = renderSudoers(profile);
  host2.write('/etc/sudoers.d/yano-deploy', live, 'root', '0440');
  host2.state.visudoBroken = true;
  await assert.rejects(() => applyDeploy(hostRun(host2), [sudoersAction({ exists: true, content: live, valid: false })]), /sudoers/);
  assert.equal(host2.read('/etc/sudoers.d/yano-deploy').content, live, 'install mai avvenuto: il vivo resta');
});

test('applyDeploy: esito positivo -> sudoers atteso 0440 root:root e niente residui nel temporaneo', async () => {
  const host = createHost({});
  host.write('/etc/sudoers.d/yano-deploy', '# versione vecchia\n', 'root', '0440');
  await applyDeploy(hostRun(host), [sudoersAction({ exists: true, content: 'x', valid: true })]);
  const live = host.read('/etc/sudoers.d/yano-deploy');
  assert.equal(live.content, renderSudoers(profile));
  assert.equal(live.owner, 'root');
  assert.equal(live.mode, '0440');
  const ctl = host.read(CTL_PATH);
  assert.equal(ctl.content, CTL_SCRIPT);
  assert.equal(ctl.owner, 'root');
  assert.equal(ctl.mode, '0755');
  assert.deepEqual([...host.state.files.keys()].filter((k) => k.startsWith('/tmp/yano-deploy.')), [], 'niente resta dopo');
});

test('applyDeploy: se la validazione fallisce PRIMA dell install, un sudoers vivo resta intatto', async () => {
  // server con un sudoers valido già installato
  const host = createHost({});
  const live = renderSudoers(profile);
  host.write('/etc/sudoers.d/yano-deploy', live, 'root', '0440');
  host.state.visudoBroken = true; // il controllo sul file temporaneo fallisce
  await assert.rejects(() => applyDeploy(hostRun(host), [sudoersAction({ exists: true, content: live, valid: false })]), /sudoers/);
  // il file vivo non si tocca: era valido prima, è valido dopo
  assert.equal(host.read('/etc/sudoers.d/yano-deploy')?.content, live, 'il sudoers vivo è stato cancellato');
});

test('applyDeploy: la copia di sicurezza non resta sul server dopo un esito positivo', async () => {
  const host = createHost({});
  host.write('/etc/sudoers.d/yano-deploy', '# diverso\n', 'root', '0440');
  await applyDeploy(hostRun(host), [sudoersAction({ exists: true, content: 'x', valid: true })]);
  // una copia vecchia rimasta in giro verrebbe "ripristinata" a un guasto successivo
  assert.deepEqual([...host.state.files.keys()].filter((k) => k.startsWith('/tmp/yano-deploy.')), [], 'la copia di sicurezza va tolta');
});

test('applyDeploy: se la validazione finale fallisce, il sudoers di prima viene ripristinato (non cancellato)', async () => {
  const host = createHost({});
  const live = renderSudoers(profile);
  host.write('/etc/sudoers.d/yano-deploy', live, 'root', '0440');
  host.state.finalCheckBroken = true;
  await assert.rejects(() => applyDeploy(hostRun(host), [sudoersAction({ exists: true, content: '# altro\n', valid: true })]), /sudoers/);
  // prima dell'install si salva una copia di quello che c'era, e in caso di errore si rimette
  const after = host.read('/etc/sudoers.d/yano-deploy');
  assert.equal(after.content, live, 'il file di prima torna al suo posto');
  assert.equal(after.owner, 'root');
  assert.equal(after.mode, '0440');
  assert.deepEqual([...host.state.files.keys()].filter((k) => k.startsWith('/tmp/yano-deploy.')), [], 'niente resta dopo');
});

test('applyDeploy: piano pronto applicato in ordine, stdout mai usato come verità', async () => {
  const run = fakeRun();
  const plan = planDeploy(observed({ user: { ...observed().user, exists: false, shell: null, groups: [] }, marker: null, appDir: { path: '/var/www', exists: false }, authorizedKeys: '', sudoers: { exists: false, content: '', valid: null } }), profile);
  const { applied } = await applyDeploy(run, plan.actions);
  assert.deepEqual(applied, ['user', 'appDir', 'authorized-key', 'sudoers', 'marker']);
  assert.ok(run.calls.some((c) => c.command.startsWith('sudo useradd') && c.command.includes('--user-group deploy')));
  assert.ok(run.calls.some((c) => c.command.includes('sudo passwd -l deploy')));
  assert.ok(run.calls.some((c) => c.stdin === `${KEY}\n`), 'la chiave si aggiunge da stdin');
  assert.ok(run.calls.some((c) => /^sudo tee \/tmp\/yano-deploy[.]\w+\/sudoers[.]new > \/dev\/null$/.test(c.command) && c.stdin.includes('# gestito da yano')));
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
    '^(sudo )?cat /usr/local/sbin/yano-deploy-ctl$': CTL_SCRIPT,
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

test('piano: sudoers giusto ma wrapper mancante o cambiato -> si rimette', async () => {
  const host = createHost({});
  host.write('/etc/sudoers.d/yano-deploy', renderSudoers(profile), 'root', '0440');
  for (const content of [null, '#!/bin/sh\nexec /bin/sh\n']) {
    if (content) host.write(CTL_PATH, content, 'root', '0755');
    const plan = planDeploy(await observeDeploy(hostRun(host, []), profile), profile);
    assert.ok(plan.actions.some((a) => a.id === 'sudoers'), String(content));
    assert.ok(plan.differs.some((d) => d.includes(CTL_PATH)));
    assert.ok(!plan.differs.some((d) => d.startsWith('sudoers of')));
  }
});

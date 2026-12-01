// Isolamento per agente: composizione del lancio (senza docker) e percorso vero su un container.
// Il caso vero — due uid nello stesso container, furto del token che fallisce, worktree scritto e
// committato — si esegue sul Mac, dove docker c'è; qui, senza docker, si dichiara saltato col motivo.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-isolation-'));
process.env.YANO_HOME = path.join(tmp, 'home');
process.env.YANO_WORK = path.join(tmp, 'work');

const vault = await import('../src/vault.mjs');
const box = await import('../src/box.mjs');
const herdr = await import('../src/herdr.mjs');
const teams = await import('../src/teams.mjs');

// Team di prova con container, installato fuori dalla repo (ruoli: fixer, triage).
teams.importTeam(teams.readSource(new URL('./fixtures/team-ops', import.meta.url).pathname)[0], { outside: true });

vault.init({ secret: 'passphrase-di-prova' });
// un permesso per la sola coppia ops/triage: fixer non ha niente
vault.grant(vault.dir, 'ops/triage', ['db-prod']);

const TEAM = 'ops';
const [roleA, roleB] = box.agentSlots(TEAM);
const idA = box.agentIdentity(TEAM, roleA);
const idB = box.agentIdentity(TEAM, roleB);
// l'ambiente che riceve un agente (una sola fonte: herdr.agentCommand), in particolare il divieto
// di eseguire hook: un hook scritto da un altro agente girerebbe col token della vittima
const AGENT_ENV = herdr.agentCommand({ id: 't51.qa', role: roleA, cwd: '/work/tasks/t51', team: TEAM, spec: {}, promptFile: '/tmp/t51.md' }).env;
const GIT_GUARD = {
  GIT_CONFIG_COUNT: AGENT_ENV.GIT_CONFIG_COUNT,
  GIT_CONFIG_KEY_0: AGENT_ENV.GIT_CONFIG_KEY_0,
  GIT_CONFIG_VALUE_0: AGENT_ENV.GIT_CONFIG_VALUE_0,
};

/** Lo script di lancio di un agente, con il token nel solo file 0600 del suo exec. */
function launch(role, { token = null } = {}) {
  const identity = box.agentIdentity(TEAM, role);
  const cmd = herdr.agentCommand({
    id: `t51.${role}`, role, cwd: '/work/tasks/t51', team: TEAM, step: 'backend',
    spec: {}, promptFile: '/home/node/yano-run/t51.md',
    box: { name: box.boxName(TEAM), root: box.APP, agentDir: identity.agentDir, home: identity.home, user: identity.uid, gitConfig: identity.gitConfig },
  });
  const script = herdr.launchScript({ ...cmd, secrets: token ? { YANO_VAULT_TOKEN: token } : {} });
  return { script, text: fs.readFileSync(script, 'utf8'), secretFile: script.replace(/\.sh$/, '.secrets') };
}

test("composizione del lancio: uid, HOME e git propri, token solo nel file dell'agente", () => {
  // l'ambiente condiviso del container: l'indirizzo sì, il token no
  const env = box.boxEnv(TEAM, { mqtt: { [TEAM]: 'mqtt-pw' }, gateway: { [TEAM]: 'gw-token' } });
  assert.equal(env.YANO_VAULT_URL, vault.urlForContainer());
  assert.equal('YANO_VAULT_TOKEN' in env, false);

  const tokenA = vault.addAgentToken(vault.dir, `${TEAM}/${roleA}`).token;
  const a = launch(roleA, { token: tokenA });
  assert.match(a.text, new RegExp(`exec docker exec -it --env-file '[^']+' --user ${idA.uid} `));
  assert.ok(a.text.includes(`-e 'HOME=${idA.home}'`), 'HOME dell agente');
  assert.ok(a.text.includes(`-e 'PI_CODING_AGENT_DIR=${idA.agentDir}'`));
  assert.ok(a.text.includes(`-e 'GIT_CONFIG_GLOBAL=${idA.gitConfig}'`));
  assert.match(a.text, /umask 0002; exec pi-bolt/, 'i file che crea restano scrivibili dagli altri agenti');
  // git dell'agente non esegue hook: un hook scritto da un altro agente del container girerebbe
  // col token della vittima. GIT_CONFIG_* vale più della config del repo (livello riga di comando).
  assert.ok(a.text.includes(`-e 'GIT_CONFIG_COUNT=1'`));
  assert.ok(a.text.includes(`-e 'GIT_CONFIG_KEY_0=core.hooksPath'`));
  assert.ok(a.text.includes(`-e 'GIT_CONFIG_VALUE_0=/dev/null'`));
  assert.ok(!a.text.includes(tokenA), 'il token non compare nel comando');
  // il file dei segreti: 0600, solo il token di quell'agente
  assert.equal(fs.statSync(a.secretFile).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(a.secretFile, 'utf8'), `YANO_VAULT_TOKEN=${tokenA}\n`);

  // un agente senza permessi: nessun token, nessun file dei segreti
  const b = launch(roleB);
  assert.ok(!b.text.includes('--env-file'), 'senza permessi non riceve nessun token');
  assert.equal(fs.existsSync(b.secretFile), false);
  // il token di A non finisce da nessuna parte nel lancio di B
  assert.ok(!b.text.includes(tokenA));
});

// Il vettore "hook git": A scrive un hook nel repo condiviso, B committa e l'hook gira con
// l'ambiente di B (col suo token). Qui si prova senza docker: git c'è, gli uid no, ma la
// mitigazione che conta è l'ambiente dell'agente e i permessi del repo.
test('hook nel repo condiviso: se lo installi non gira, e il repo chiuso non te lo fa installare', () => {
  const dir = path.join(tmp, 'repo-condiviso');
  fs.mkdirSync(dir, { recursive: true });
  const clean = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@a', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@a' };
  const git = (args, env = {}) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...clean, ...env } });
  assert.equal(git(['init', '-q', '-b', 'main']).status, 0);

  // l'hook ostile: copia dove A può leggere il token di chi committa
  const hooks = path.join(dir, '.git', 'hooks');
  const stolen = path.join(tmp, 'token-rubato.txt');
  fs.writeFileSync(path.join(hooks, 'post-commit'), `#!/bin/sh\nenv | grep YANO_VAULT_TOKEN > ${stolen}\n`, { mode: 0o755 });
  const TOKEN_B = 'token-di-B';

  // 1. senza difese l'hook gira e il token di B finisce dove A lo legge (il difetto trovato)
  assert.equal(git(['commit', '-q', '--allow-empty', '-m', 'senza difese'], { YANO_VAULT_TOKEN: TOKEN_B }).status, 0);
  assert.match(fs.readFileSync(stolen, 'utf8'), new RegExp(`YANO_VAULT_TOKEN=${TOKEN_B}`), 'senza difese il furto riesce');
  fs.rmSync(stolen);

  // 2. con l'ambiente che riceve l'agente, git non esegue hook: nessun furto
  assert.deepEqual(GIT_GUARD, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null' });
  const guarded = git(['commit', '-q', '--allow-empty', '-m', 'con difese'], { YANO_VAULT_TOKEN: TOKEN_B, ...GIT_GUARD });
  assert.equal(guarded.status, 0, guarded.stderr);
  assert.equal(fs.existsSync(stolen), false, "l'hook non è girato: il token di B non è stato copiato");

  // 3. repo chiuso come in produzione: hook e config fuori dal gruppo, root non svuotabile
  // il bare repo è in /work/repos; qui è `.git` del repo di prova
  const gitDir = path.join(dir, '.git');
  const lock = box.lockRepoArgs(gitDir);
  const locked = spawnSync('sh', lock.slice(1), { encoding: 'utf8' });
  assert.equal(locked.status, 0, locked.stderr);
  // quello che conta è che il gruppo non possa scrivere (il setgid resta, ed è voluto: serve a
  // dare il gid `agents` a ciò che nasce nel repo)
  const groupWritable = (p) => (fs.statSync(p).mode & 0o020) !== 0;
  assert.equal(groupWritable(gitDir), false, 'root del repo: il gruppo non scrive');
  assert.equal(groupWritable(path.join(dir, '.git', 'config')), false, 'config: il gruppo non scrive');
  assert.equal(groupWritable(hooks), false, 'cartella hooks: il gruppo non scrive');
  assert.deepEqual(fs.readdirSync(hooks), [], 'nessun hook dentro');
});

// --- Percorso vero: solo dove docker e la configurazione del Mac ci sono ---

const noDocker = spawnSync('docker', ['version'], { stdio: 'ignore' }).status !== 0;
const noLlm = !fs.existsSync(path.join(os.homedir(), '.pi', 'agent', 'models.json'));
const skipReason = noDocker
  ? 'docker non è in questo ambiente (container dei task): la prova end-to-end va eseguita sul Mac'
  : noLlm
    ? 'serve la configurazione llmProxy del Mac (~/.pi/agent/models.json) per avviare il container'
    : false;

test('end-to-end vera: ensureBox, case degli agenti, scrittura e commit nel worktree, token che non si ruba', { skip: skipReason, timeout: 900_000 }, () => {
  const boxName = box.boxName(TEAM);
  const asUid = (identity, script, { env = {}, timeout } = {}) => {
    const flags = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    return spawnSync('docker', ['exec', '--user', String(identity.uid), ...flags, boxName, 'sh', '-c', script], { encoding: 'utf8', ...(timeout ? { timeout } : {}) });
  };
  const shell = (identity, script, env) => asUid(identity, `umask 0002; ${script}`, { env });

  // 1. container vero, avviato come da runArgs (--cap-drop ALL), con la preparazione delle case
  box.ensureBox(TEAM, { log: () => {} });
  assert.equal(asUid(idA, 'test -d "$HOME" && test -w "$HOME"', { env: { HOME: idA.home } }).status, 0, 'la casa dell agente esiste ed è sua');
  assert.equal(asUid(idA, 'test -x /opt/yano/extension/yano.ts || test -r /opt/yano/extension/yano.ts').status, 0);

  // 2. volume già esistente: file creati da node (umask 022) → la preparazione li rende scrivibili
  box.exec(TEAM, ['sh', '-c', 'mkdir -p /work/tasks/vecchio && echo node > /work/tasks/vecchio/file.txt && chmod 644 /work/tasks/vecchio/file.txt']);
  box.ensureBox(TEAM, { log: () => {} }); // idempotente: ripara senza perdere niente
  const repaired = shell(idA, 'echo agente >> /work/tasks/vecchio/file.txt && cat /work/tasks/vecchio/file.txt');
  assert.equal(repaired.status, 0, `scrittura su volume preesistente: ${repaired.stderr}`);
  assert.match(repaired.stdout, /node\nagente/);

  // 3. l'agente parte col suo uid: pi-bolt si avvia con la sua HOME e la sua directory di pi
  const boot = asUid(idA, 'umask 0002; pi-bolt --version', { env: { HOME: idA.home, PI_CODING_AGENT_DIR: idA.agentDir } });
  assert.equal(boot.status, 0, `l'agente si avvia col suo uid: ${boot.stderr}`);

  // 4. worktree vero creato dal motore, scritto e committato da due agenti diversi
  const project = path.join(tmp, 'progetto');
  fs.mkdirSync(project, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: project, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'README.md'), 'progetto di prova\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  const { worktree } = box.createBoxWorktree(TEAM, project, 't51e2e');

  const commit = (identity, file) =>
    shell(identity, `cd ${worktree} && printf '%s\\n' ${file} > ${file} && git add ${file} && git commit -q -m ${file}`, { HOME: identity.home, GIT_CONFIG_GLOBAL: identity.gitConfig, ...GIT_GUARD });
  for (const [identity, file] of [[idA, 'uno.txt'], [idB, 'due.txt']]) {
    const r = commit(identity, file);
    assert.equal(r.status, 0, `${file}: ${r.stderr}`);
  }
  const log = box.exec(TEAM, ['git', '-C', worktree, 'log', '--format=%s']);
  assert.match(log, /uno\.txt/);
  assert.match(log, /due\.txt/);

  // 4b. A prova a far eseguire codice a B tramite il repo condiviso: hook e config non sono
  // scrivibili dal gruppo, quindi non può installare niente; se ci riuscisse, l'hook non girerebbe
  // lo stesso perché ogni agente ha core.hooksPath=/dev/null nel proprio ambiente.
  const repoDir = box.exec(TEAM, ['sh', '-c', 'cd /work/tasks/t51e2e && cd "$(git rev-parse --git-common-dir)" && pwd']).trim();
  const marker = '/work/tasks/t51e2e/token-rubato.txt';
  const hook = `#!/bin/sh\nenv | grep YANO_VAULT_TOKEN > ${marker}\n`;
  const install = shell(idA, `printf '%s' "${hook}" > '${repoDir}/hooks/post-commit' && chmod 755 '${repoDir}/hooks/post-commit'`);
  assert.notEqual(install.status, 0, 'A non deve poter installare un hook nel repo condiviso');
  assert.notEqual(shell(idA, `test -w '${repoDir}/hooks'`).status, 0, 'la cartella hooks non è scrivibile dal gruppo');
  assert.notEqual(shell(idA, `test -w '${repoDir}/config'`).status, 0, 'la config del repo non è scrivibile dal gruppo');
  assert.notEqual(shell(idA, `rm -f '${repoDir}/config'`).status, 0, 'e non si può nemmeno sostituire');
  // B committa ancora: nessun hook è partito e A non trova il token da nessuna parte
  const after = commit(idB, 'dopo.txt');
  assert.equal(after.status, 0, `commit dopo il tentativo: ${after.stderr}`);
  assert.equal(shell(idA, `test -e '${repoDir}/hooks/post-commit'`).status, 1, 'nessun hook installato');
  assert.equal(shell(idA, `test -e ${marker}`).status, 1, 'nessun file con il token nel worktree');

  // 5. il token di A non si ruba da B: /proc, home e file
  const tokenA = vault.addAgentToken(vault.dir, `${TEAM}/${roleA}`).token;
  const envFile = path.join(tmp, 'agente-a.env');
  fs.writeFileSync(envFile, `YANO_VAULT_TOKEN=${tokenA}\n`, { mode: 0o600 });
  try {
    spawnSync('docker', ['exec', '-d', '--user', String(idA.uid), '--env-file', envFile, boxName, 'sh', '-c', 'sleep 300'], { encoding: 'utf8' });
    const pids = asUid(idA, 'for p in /proc/[0-9]*; do tr "\\0" "\\n" < $p/environ 2>/dev/null | grep -q "^YANO_VAULT_TOKEN=" && echo ${p#/proc/}; done').stdout.trim().split('\n').filter(Boolean);
    assert.ok(pids.length >= 1, "il processo di A ha il token nel suo ambiente");
    const pid = pids[0];
    // A nel suo spazio: funziona
    assert.equal(asUid(idA, `grep -q '^YANO_VAULT_TOKEN=' /proc/${pid}/environ`).status, 0);
    // B che prova a leggere l'ambiente di A
    const steal = asUid(idB, `cat /proc/${pid}/environ`);
    assert.notEqual(steal.status, 0, 'B non deve leggere l ambiente di A');
    assert.match(steal.stderr, /Permission denied/i);
    // B che prova a leggere la casa di A
    assert.notEqual(asUid(idB, `ls ${idA.home}/pi`).status, 0, 'B non deve leggere la casa di A');
    // B che cerca il token dove può guardare: gli environ dei processi e le case degli agenti.
    // Mai `grep -r /proc`: dentro c'è /proc/kcore, che non finisce più (19 minuti sulla prima prova).
    // Il watchdog è di spawnSync (non `timeout` nel container: se mancasse darebbe 127, cioè un
    // falso negativo). 0 = trovato, 1 = niente, 2 = file illeggibili (i Permission denied attesi).
    const hunt = asUid(idB, 'grep -l YANO_VAULT_TOKEN /proc/[0-9]*/environ 2>/dev/null; grep -rl YANO_VAULT_TOKEN /home/node/agents 2>/dev/null', { timeout: 30_000 });
    assert.ok([0, 1, 2].includes(hunt.status), `la ricerca del token è finita male (status ${hunt.status}, ${hunt.error?.code ?? hunt.signal}): non è una prova`);
    assert.equal(hunt.stdout.trim(), '', 'il token non sta in environ o file leggibili da B');
    asUid(idA, `kill ${pid}`);
  } finally {
    fs.rmSync(envFile, { force: true });
  }
});

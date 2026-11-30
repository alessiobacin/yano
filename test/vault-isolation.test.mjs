// v27: il token del broker è dell'agente, non del team. Qui si prova che il lancio consegna solo il
// token di quell'agente e che, dentro il container, un agente non può leggere il token del fratello.
// Solo segreti finti e YANO_HOME temporaneo: mai ~/.yano né ~/.ssh veri.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-vault-isolation-'));
process.env.YANO_HOME = path.join(tmp, 'home');
process.env.YANO_VAULT_PORT = '3100'; // porta riservata a questo task

const vault = await import('../src/vault.mjs');
const boxes = await import('../src/box.mjs');
const herdr = await import('../src/herdr.mjs');

// Segreto finto, costruito a pezzi: il valore non sta negli appunti di nessuno.
const FAKE_PW = ['Ssh', 'Finta', 't45'].join('-');
vault.init({ secret: 'passphrase-di-prova' });
vault.addSecret('a-server', { kind: 'ssh', host: '127.0.0.1', port: 22, user: 'deploy', auth: { type: 'password', password: FAKE_PW } });
vault.grant(vault.dir, 'dev/backend', ['a-server']);
vault.grant(vault.dir, 'dev/qa', ['a-server']);
const TOKEN_A = vault.addAgentToken(vault.dir, 'dev/backend').token;
const TOKEN_B = vault.addAgentToken(vault.dir, 'dev/qa').token;

const launchOf = (role) => {
  const identity = boxes.agentIdentity('dev', role);
  const info = vault.agentVault('dev', role, vault.urlForContainer());
  const command = herdr.agentCommand({
    id: `t45.${role}`,
    role,
    cwd: '/work/tasks/t45',
    team: 'dev',
    spec: {},
    promptFile: `/home/node/yano-run/t45.${role}.md`,
    box: { name: boxes.boxName('dev'), root: boxes.APP, agentDir: identity.agentDir, home: identity.home, user: identity.uid, gitConfig: identity.gitConfig },
  });
  const sipt = herdr.launchScript({ ...command, secrets: { YANO_VAULT_URL: info.url, YANO_VAULT_TOKEN: info.token } });
  return {
    identity,
    info,
    script: sipt,
    text: fs.readFileSync(sipt, 'utf8'),
    secretsFile: path.join(path.dirname(sipt), `t45.${role}.secrets`),
  };
};

test('il lancio di A porta solo il token di A, con uid, HOME e sessione propri', () => {
  const a = launchOf('backend');
  const b = launchOf('qa');
  // slot = ordine alfabetico dei ruoli: backend 2001/a1, qa 2004/a4
  assert.equal(a.identity.uid, 2001);
  assert.equal(a.identity.home, '/home/node/agents/a1');
  assert.equal(a.identity.agentDir, '/home/node/agents/a1/pi');
  assert.equal(b.identity.uid, 2004);
  assert.equal(b.identity.home, '/home/node/agents/a4');

  for (const [mine, other] of [[a, b], [b, a]]) {
    // uid e HOME dell'agente: /proc e home dei fratelli restano fuori portata
    assert.match(mine.text, new RegExp(`--user ${mine.identity.uid} `));
    assert.ok(mine.text.includes(`'HOME=${mine.identity.home}'`), 'HOME dell\'agente');
    assert.ok(mine.text.includes(`'PI_CODING_AGENT_DIR=${mine.identity.agentDir}'`), 'sessione di pi dell\'agente');
    assert.ok(mine.text.includes("'GIT_CONFIG_GLOBAL=/home/node/agents/.gitconfig'"));
    assert.match(mine.text, /--env-file '[^']+'/);
    // nel comando (argv) non c'è nessun token: viaggia solo nel file dei segreti di questo exec
    assert.ok(!mine.text.includes(mine.info.token), 'token nel comando');
    assert.ok(!mine.text.includes(other.info.token), 'token di un altro agente nel comando');
    // il file dei segreti è solo tuo e contiene un solo token, quello di questo agente
    assert.equal(fs.statSync(mine.secretsFile).mode & 0o777, 0o600);
    const secrets = fs.readFileSync(mine.secretsFile, 'utf8');
    assert.equal(secrets.match(/^YANO_VAULT_TOKEN=/gm)?.length, 1, 'un solo token per exec');
    assert.ok(secrets.includes(`YANO_VAULT_TOKEN=${mine.info.token}`));
    assert.ok(!secrets.includes(other.info.token), 'il token del fratello non è in questo file');
    assert.ok(!secrets.includes(FAKE_PW), 'nessun valore di segreto');
  }
  // un uid distinto per agente: è la base di hasAgents/killAgents (un uid non legge /proc altrui)
  const uids = boxes.agentUids('dev');
  assert.equal(new Set(uids).size, uids.length, 'uid distinti');
  assert.ok(uids.length >= 2);
  assert.equal(boxes.slotUid(0), 2001);
  // oltre 16 agenti l'immagine non ha utenti: errore, non un uid riusato da due agenti
  assert.throws(() => boxes.slotUid(boxes.AGENTS_MAX), /massimo 16 agenti/);
  // i due agenti vedono solo i propri segreti dal broker
  assert.deepEqual(a.info.secrets.map((s) => s.name), ['a-server']);
  assert.equal(a.info.token, TOKEN_A);
  assert.equal(b.info.token, TOKEN_B);
  // l'ambiente del container non contiene il token (sarebbe di tutti): solo l'indirizzo
  const env = boxes.boxEnv('dev', { mqtt: { dev: 'm' }, gateway: { dev: 'g' } });
  assert.equal(env.YANO_VAULT_URL, vault.urlForContainer());
  assert.equal('YANO_VAULT_TOKEN' in env, false);
});

// --- Prova reale: due utenti nello stesso container ---
const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 120_000 });
const hasBaseImage = () => docker('image', 'inspect', 'yano-base:latest').status === 0;

test('nel container A non legge il token di B: /proc, home e file del fratello', { skip: hasBaseImage() ? false : 'immagine yano-base:latest non disponibile: prova di isolamento reale saltata (docker assente o immagine non costruita)' }, () => {
  const name = `yano-t45-iso-${process.pid}`;
  const uidA = 2001;
  const uidB = 2002;
  const homeA = '/home/node/agents/a1';
  const homeB = '/home/node/agents/a2';
  const run = (...args) => docker('exec', name, ...args);
  const asA = (...args) => docker('exec', '--user', String(uidA), name, ...args);
  const asB = (...args) => docker('exec', '--user', String(uidB), name, ...args);
  try {
    assert.equal(docker('run', '-d', '--rm', '--name', name, '--user', '0', 'yano-base:latest', 'sleep', '120').status, 0, 'container di prova');
    // B tiene il suo token nell'ambiente e un file nella sua home
    // in background (-d): il processo di B deve essere ancora vivo mentre A prova a leggerlo
    const started = docker('exec', '-d', '--user', String(uidB), name, 'sh', '-c', `echo 'token-di-B' > ${homeB}/b.token; echo $$ > ${homeB}/b.pid; exec sleep 60`);
    assert.equal(started.status, 0, started.stderr);
    for (let i = 0; i < 50 && asB('test', '-s', `${homeB}/b.pid`).status !== 0; i++) spawnSync('sleep', ['0.1']);
    const pidB = asB('cat', `${homeB}/b.pid`).stdout.trim();
    assert.match(pidB, /^\d+$/);
    // l'owner legge il proprio environ (root senza CAP_SYS_PTRACE no: Yama blocca cross-uid)
    const environB = asB('cat', `/proc/${pidB}/environ`);
    assert.equal(environB.status, 0);

    // A non legge l'environ di B, né la home di B, né il suo file del token
    for (const target of [`/proc/${pidB}/environ`, homeB, `${homeB}/b.token`]) {
      const r = asA('cat', target);
      assert.notEqual(r.status, 0, `A non deve leggere ${target}`);
      assert.match(r.stderr, /Permission denied|EACCES/, target);
    }
    // nel container vero /work è il volume del lavoro: l'immagine di base da sola non ce l'ha
    assert.equal(run('mkdir', '-p', '/work').status, 0);
    // nemmeno cercando in giro: nel proprio spazio non c'è il token di B
    assert.equal(asA('grep', '-rq', 'token-di-B', homeA, '/work').status, 1, 'nessuna traccia del token di B');
    // A nel suo spazio funziona: HOME e sessione sono sue
    assert.equal(asA('sh', '-c', `echo ok > ${homeA}/a.txt && cat ${homeA}/a.txt`).stdout.trim(), 'ok');
    // e il worktree condiviso resta scrivibile da tutti gli agenti (g+rwX, setgid)
    assert.equal(run('sh', '-c', 'mkdir -p /work/prova-t45 && chmod 2775 /work/prova-t45 && echo share > /work/prova-t45/x').status, 0);
    assert.equal(asA('cat', '/work/prova-t45/x').stdout.trim(), 'share');
    assert.equal(asB('cat', '/work/prova-t45/x').stdout.trim(), 'share', 'la collaborazione sul worktree non si perde');
  } finally {
    docker('rm', '-f', name);
  }
});

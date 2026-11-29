// yano server add|check: il percorso comodo per un server SSH con utente deploy.
// Solo terminale locale (la chiave della cassaforte sta qui), mai avviato da un agente:
// src/guard.mjs blocca `yano server` nel bash degli agenti. Qui passano password e chiavi,
// chieste di nascosto: non finiscono in chat, in argv, nei log o nell'output.
import fs from 'node:fs';
import readline from 'node:readline';
import * as vault from './vault.mjs';
import { normalizeSecret } from '../broker/lib/model.mjs';
import { lookupHostKeys, openSession, scanHostKey } from '../broker/lib/broker/ssh.mjs';
import { PROFILE, applyDeploy, generateDeployKey, observeDeploy, planDeploy } from '../broker/lib/broker/deploy.mjs';

const FLAGS = {
  '--host': 'host', '--port': 'port', '--user': 'user', '--auth': 'auth', '--key-file': 'keyFile',
  '--sudo': 'sudo', '--app-dir': 'appDir', '--deploy-user': 'deployUser',
};
const BOOL = new Set(['--docker', '--yes', '--password-stdin', '--sudo-password-stdin']);

function parseFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (BOOL.has(arg)) out[arg.slice(2)] = true;
    else if (!FLAGS[arg]) throw new Error(`opzione non valida: ${arg}`);
    else if (argv[i + 1] === undefined) throw new Error(`manca il valore di ${arg}`);
    else out[FLAGS[arg]] = argv[++i];
  }
  return out;
}

const isYes = (answer) => /^(s|si|sì|y|yes)$/i.test(String(answer).trim());

function defaultIo() {
  // Lettore a coda: readline può consegnare più righe insieme e `question` ne terrebbe una sola.
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY === true });
  const lines = [];
  const waiters = [];
  let ended = false;
  rl.on('line', (line) => {
    const next = waiters.shift();
    if (next) next(line.trim());
    else lines.push(line.trim());
  });
  // EOF senza risposta (automazione senza --yes) vale come "no": niente attese eterne
  rl.on('close', () => {
    ended = true;
    while (waiters.length) waiters.shift()('');
  });
  const ask = (question, { secret = false } = {}) => {
    if (ended) return Promise.resolve('');
    process.stdout.write(question);
    if (secret) rl._writeToOutput = () => {};
    else delete rl._writeToOutput;
    if (lines.length) {
      process.stdout.write('\n');
      return Promise.resolve(lines.shift());
    }
    return new Promise((resolve) => waiters.push((value) => {
      delete rl._writeToOutput;
      resolve(value);
    }));
  };
  const close = () => {
    ended = true;
    try { rl.close(); } catch {}
  };
  return { ask, close, log: (m) => console.log(m), error: (m) => console.error(m), tty: () => process.stdin.isTTY === true };
}

async function stdinValue() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

/** Una connessione per fase: l'osservazione fa molti comandi di fila. */
const open = (secret, as) => openSession({ secret, home: vault.home, as, timeoutMs: 30000 });
const asRun = (session) => (command, opts = {}) => session.run(command, opts);

const hostPart = (host, port) => (Number(port) === 22 ? host : `[${host}]:${port}`);
const profileOf = (secret, publicKey) => ({
  user: secret.deploy?.user ?? PROFILE.user,
  appDir: secret.deploy?.appDir ?? PROFILE.appDir,
  docker: !!secret.deploy?.docker,
  sudo: PROFILE.sudo,
  ...(publicKey ? { publicKey } : {}),
});

/** Impronta dell'host: se la chiave è nota deve combaciare; se è ignota la conferma l'utente. */
async function trustHost(secret, io) {
  const known = lookupHostKeys(vault.home, secret.host, secret.port);
  const scanned = await scanHostKey({ host: secret.host, port: secret.port });
  if (known.length) {
    if (!known.some((k) => k.equals(scanned.blob))) {
      throw new Error(`HOST_KEY_MISMATCH: la host key di ${secret.host}:${secret.port} è diversa da quella nota (nessuna scrittura)`);
    }
    return { added: false, fingerprint: scanned.fingerprint };
  }
  io.log(`Host key di ${secret.host}:${secret.port}: ${scanned.fingerprint} (${scanned.type})`);
  // nessuna accettazione automatica, nemmeno con --yes: la conferma è dell'utente
  const answer = await io.ask('La riconosci? [s/N] ');
  if (!isYes(answer)) throw new Error('annullato: la host key non è stata confermata (niente è stato scritto)');
  vault.addHostKey(hostPart(secret.host, secret.port), `${hostPart(secret.host, secret.port)} ${scanned.type} ${scanned.blob.toString('base64')}`);
  io.log(`host key salvata per ${hostPart(secret.host, secret.port)}`);
  return { added: true, fingerprint: scanned.fingerprint };
}

async function confirmPlan(plan, flags, io, { name, state }) {
  io.log(`stato di deploy: ${state}`);
  for (const d of plan.differs) io.log(`  differenza: ${d}`);
  if (!plan.actions.length) {
    io.log('niente da fare');
    return false;
  }
  io.log('farò esattamente questo:');
  for (const action of plan.actions) io.log(`  - ${action.describe}`);
  if (flags.yes) return true;
  if (!io.tty()) throw new Error(`conferma necessaria: aggiungi --yes oppure rilancia da un terminale (yano server check ${name})`);
  const answer = await io.ask(`Procedo su ${name}? [s/N] `);
  if (!isYes(answer)) throw new Error('annullato: nessuna modifica al server');
  return true;
}

function assertHostKeyKnown(secret) {
  if (!lookupHostKeys(vault.home, secret.host, secret.port).length) {
    throw new Error(`host key di ${secret.host}:${secret.port} non nota: aggiungila con yano vault hostkey add ${hostPart(secret.host, secret.port)}`);
  }
}

async function probeSudo(secret, admin, io) {
  if (!secret.sudo) {
    io.log('sudo: non configurato (i comandi con sudo non partono)');
    return;
  }
  let probe;
  try {
    probe = await admin.run('sudo true');
  } catch (e) {
    throw new Error(`sudo non funziona: ${e.message}`);
  }
  if (probe.code !== 0) throw new Error(`sudo non funziona (uscita ${probe.code}): la password è giusta?`);
  io.log(`sudo: ${secret.sudo.mode} (funziona)`);
}

async function applyAndVerify(secret, plan, io, admin) {
  await applyDeploy(asRun(admin), plan.actions);
  // il nuovo accesso si prova davvero, prima di dichiarare riuscito
  let deploy = null;
  try {
    deploy = await open(secret, 'deploy');
    const probe = await deploy.run('id -u');
    if (probe.code !== 0) throw new Error(`uscita ${probe.code}${probe.stderr.trim() ? `: ${probe.stderr.trim().slice(0, 120)}` : ''}`);
  } catch (e) {
    throw new Error(`preparazione fatta ma l'accesso di ${secret.deploy?.user ?? 'deploy'} non funziona: ${e.message} — riprova con yano server check`);
  } finally {
    deploy?.close();
  }
  const after = await observeDeploy(asRun(admin), profileOf(secret));
  const next = planDeploy(after, profileOf(secret, secret.deploy?.publicKey));
  if (next.state !== 'ready') {
    throw new Error(`dopo la preparazione lo stato è ${next.state}, non ready (${next.differs.join('; ')}): riprova con yano server check`);
  }
  return after;
}

function summary(secret, observed, name) {
  const lines = [
    `${name}: ok — ${secret.deploy?.user ?? 'deploy'}@${secret.host}:${secret.port}`,
    `  directory applicazioni: ${secret.deploy?.appDir ?? PROFILE.appDir} (proprietario ${secret.deploy?.user ?? 'deploy'})`,
    `  sudo: ${secret.deploy ? PROFILE.sudo.length : 0} comandi concessi (niente ALL, niente shell o editor)`,
    `  docker: ${secret.deploy?.docker ? 'attivo (equivale a root)' : 'non attivo'}`,
  ];
  if (observed) lines.push(`  chiavi autorizzate di deploy: ${observed.authorizedKeys.split('\n').filter(Boolean).length}`);
  return lines.join('\n');
}

/** `yano server add <nome>`: guidato, prova davvero connessione, sudo, deploy. */
export async function addCommand(name, argv, io = defaultIo()) {
  if (!name) throw new Error('uso: yano server add <nome> [--host …] [--user …]');
  const flags = parseFlags(argv);
  if (vault.list().some((s) => s.name === name)) throw new Error(`segreto "${name}" già registrato: yano server check ${name}`);
  if (!vault.initialized()) throw new Error('cassaforte non inizializzata: yano vault init');

  const host = flags.host ?? (await io.ask('Host del server: '));
  const port = Number(flags.port ?? (await io.ask('Porta ssh [22]: '))) || 22;
  const user = flags.user ?? (await io.ask('Utente amministratore (quello che può sudo): '));
  const authMode = flags.auth ?? (flags.keyFile ? 'key' : await io.ask('Accesso amministratore: key o password [key]: ') || 'key');
  let auth;
  if (authMode === 'key') {
    const file = flags.keyFile ?? (await io.ask('File della chiave privata: '));
    auth = { type: 'key', privateKey: fs.readFileSync(file, 'utf8') };
  } else if (authMode === 'password') {
    const password = flags['password-stdin'] ? await stdinValue() : await io.ask('Password ssh (non viene mostrata): ', { secret: true });
    auth = { type: 'password', password };
  } else throw new Error('accesso amministratore: key o password');

  const sudoMode = flags.sudo ?? (await io.ask('sudo: password, nopasswd o nessuno [password]: ') || 'password');
  let sudo;
  if (sudoMode === 'password') {
    const password = flags['sudo-password-stdin'] ? await stdinValue() : await io.ask('Password di sudo (non viene mostrata): ', { secret: true });
    sudo = { mode: 'password', password };
  } else if (sudoMode === 'nopasswd') sudo = { mode: 'nopasswd' };
  else if (sudoMode !== 'nessuno' && sudoMode !== 'none') throw new Error('sudo: password, nopasswd o nessuno');

  const appDir = flags.appDir ?? (await io.ask('Directory delle applicazioni [/var/www]: ') || '/var/www');
  let docker = !!flags.docker;
  if (!docker && io.tty()) {
    const answer = await io.ask('Gruppo docker? Equivale a root sul server (sconsigliato) [s/N] ');
    docker = isYes(answer);
  }

  const key = generateDeployKey();
  const def = normalizeSecret(name, {
    kind: 'ssh', host, port, user, auth,
    ...(sudo ? { sudo } : {}),
    deploy: { user: flags.deployUser ?? PROFILE.user, appDir, docker, privateKey: key.privateKey, publicKey: key.publicKey },
  });

  const trust = await trustHost(def, io);
  const admin = await open(def, 'admin');
  let after;
  let state;
  try {
    // senza sudo non si prepara nulla: è la credenziale di amministrazione che serve
    if (!def.sudo) throw new Error(`serve sudo per preparare il server: registra la password (o nopasswd) con yano server add ${name}`);
    // si prova sudo PRIMA di salvare: un segreto a metà, con credenziali sbagliate, bloccherebbe il nome
    await probeSudo(def, admin, io);
    vault.addSecret(name, def);
    io.log(`segreto ${name} salvato (nessun valore mostrato)`);
    const observed = await observeDeploy(asRun(admin), profileOf(def));
    const plan = planDeploy(observed, profileOf(def, key.publicKey));
    if (plan.state === 'unknown') throw new Error(`stato del server non leggibile: nessuna modifica fatta (yano server check ${name})`);
    const go = await confirmPlan(plan, flags, io, { name, state: plan.state });
    after = go ? await applyAndVerify(def, plan, io, admin) : observed;
    state = go ? 'ready' : plan.state;
  } finally {
    admin.close();
  }
  io.log(summary(def, after, name));
  if (trust.added) io.log('  host key: aggiunta dopo la tua conferma');
  // solo ready è un successo: unknown, differs o absent escono 1
  return state === 'ready' ? 0 : 1;
}

/** `yano server check <nome>`: ripetibile senza effetti collaterali. */
/** Come ottiene root l'amministratore, dai flag (password chiesta di nascosto). */
async function sudoFromFlags(flags, io) {
  const mode = flags.sudo;
  if (mode === 'password') {
    const password = flags['sudo-password-stdin'] ? await stdinValue() : await io.ask('Password di sudo (non viene mostrata): ', { secret: true });
    return { mode: 'password', password };
  }
  if (mode === 'nopasswd') return { mode: 'nopasswd' };
  if (mode === 'nessuno' || mode === 'none') return null;
  throw new Error('sudo: password, nopasswd o nessuno');
}

export async function checkCommand(name, argv, io = defaultIo()) {
  if (!name) throw new Error('uso: yano server check <nome>');
  const flags = parseFlags(argv);
  let secret = vault.secret(name);
  if (!secret) throw new Error(`segreto "${name}" non registrato: yano server add ${name}`);
  if (secret.kind !== 'ssh') throw new Error(`${name} non è un server ssh (kind ${secret.kind})`);
  // Un segreto vecchio (v2) non si tocca: senza sudo non si può leggere né preparare nulla.
  if (!secret.sudo && !flags.sudo) {
    io.log(`${name}: manca sudo (nessuna modifica fatta) — yano server check ${name} --sudo`);
    return 1;
  }
  if (flags.sudo) {
    const sudo = await sudoFromFlags(flags, io);
    if (!sudo) {
      // togliere la credenziale di amministrazione è una modifica: serve la conferma esplicita
      const answer = flags.yes ? 's' : await io.ask(`Togliere sudo a ${name}? Il server non sarà più preparabile né controllabile. [s/N] `);
      if (!isYes(answer)) {
        io.log(`annullato: sudo di ${name} non è stato toccato`);
        return 1;
      }
      vault.editSecret(name, { sudo: null });
      io.log(`sudo rimosso per ${name} (per ripreparare: yano server check ${name} --sudo)`);
      return 1;
    }
    const patch = { sudo };
    // un segreto v2 che passa da qui diventa un server gestito: stessa chiave custodita, profilo deploy
    if (!secret.deploy) {
      const key = generateDeployKey();
      patch.deploy = {
        user: flags.deployUser ?? PROFILE.user, appDir: flags.appDir ?? PROFILE.appDir, docker: !!flags.docker,
        privateKey: key.privateKey, publicKey: key.publicKey,
      };
    }
    vault.editSecret(name, patch);
    secret = vault.secret(name);
    io.log(`sudo salvato per ${name}${patch.deploy ? ' (profilo deploy creato)' : ''} (nessun valore mostrato)`);
  }
  assertHostKeyKnown(secret);
  const admin = await open(secret, 'admin');
  let after;
  let state;
  try {
    await probeSudo(secret, admin, io);
    const observed = await observeDeploy(asRun(admin), profileOf(secret));
    const plan = planDeploy(observed, profileOf(secret, secret.deploy?.publicKey));
    const go = await confirmPlan(plan, flags, io, { name, state: plan.state });
    after = go ? await applyAndVerify(secret, plan, io, admin) : observed;
    state = go ? 'ready' : plan.state;
  } finally {
    admin.close();
  }
  io.log(summary(secret, after, name));
  return state === 'ready' ? 0 : 1;
}

/** `yano server <add|check>`: un solo ingresso, stesso io iniettabile nei test. */
export async function serverCommand(sub, rest, io) {
  const own = !io;
  const out = io ?? defaultIo();
  const [name, ...argv] = rest;
  try {
    if (sub === "add") return await addCommand(name, argv, out);
    if (sub === "check") return await checkCommand(name, argv, out);
    throw new Error("uso: yano server add <nome> | yano server check <nome>");
  } finally {
    out.close?.();
  }
}

export { parseFlags };


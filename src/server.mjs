// yano server add|check: il percorso comodo per un server SSH con utente deploy.
// Solo terminale locale (la chiave della cassaforte sta qui), mai avviato da un agente:
// src/guard.mjs blocca `yano server` nel bash degli agenti. Qui passano password e chiavi,
// chieste di nascosto: non finiscono in chat, in argv, nei log o nell'output.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import * as vault from './vault.mjs';
import { normalizeSecret } from '../broker/lib/model.mjs';
import { keyProblem, lookupHostKeys, openSession, scanHostKey } from '../broker/lib/broker/ssh.mjs';
import { PROFILE, applyDeploy, generateDeployKey, observeDeploy, planDeploy, revokeScript } from '../broker/lib/broker/deploy.mjs';
import { backupLine, runBackup } from '../broker/lib/broker/backup.mjs';
import { mountScript, unmountScript } from '../broker/lib/broker/disk.mjs';
import * as serverwatch from './serverwatch.mjs';

const FLAGS = {
  '--host': 'host', '--port': 'port', '--user': 'user', '--auth': 'auth', '--key-file': 'keyFile',
  '--sudo': 'sudo', '--app-dir': 'appDir', '--deploy-user': 'deployUser',
  '--share': 'share', '--path': 'path', '--agent': 'agent',
};
const BOOL = new Set(['--docker', '--yes', '--password-stdin', '--sudo-password-stdin', '--full', '--backup', '--access', '--keep-server']);

function parseFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (BOOL.has(arg)) out[arg.slice(2)] = true;
    else if (!FLAGS[arg]) throw new Error(`invalid option: ${arg}`);
    else if (argv[i + 1] === undefined) throw new Error(`missing value for ${arg}`);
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
      if (secret && process.stdin.isTTY) process.stdout.write('\n');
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

/** Ripete la domanda (solo da terminale, 3 volte) finché la risposta vale. La risposta sbagliata
 *  non si ristampa mai: può essere una password finita nel posto sbagliato. */
async function retry(io, attempt, expected) {
  for (let left = 3; left > 0; left--) {
    const value = await attempt();
    if (value !== undefined) return value;
    if (!io.tty() || left === 1) break;
    io.log(`  ${expected}: try again`);
  }
  throw new Error(`${expected} (nothing was saved)`);
}

/** Domanda a scelta chiusa; con il flag il valore sbagliato resta un errore immediato. */
async function choose(io, { given, question, choices, fallback, expected }) {
  const pick = (value) => {
    const word = String(value).trim().toLowerCase() || fallback;
    return Object.hasOwn(choices, word) ? choices[word] : undefined;
  };
  if (given === undefined) return retry(io, async () => pick(await io.ask(question)), expected);
  const value = pick(given);
  if (value === undefined) throw new Error(expected);
  return value;
}

const required = (io, question, expected, opts) => retry(io, async () => (await io.ask(question, opts)) || undefined, expected);

const expandHome = (file) => String(file).replace(/^~(?=\/|$)/, os.homedir());
const defaultKeyFile = () => ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((n) => path.join(os.homedir(), '.ssh', n)).find((f) => fs.existsSync(f));

/** La chiave dell'amministratore: file (con `~`, predefinito quello in ~/.ssh) e passphrase se serve. */
async function askKey(flags, io) {
  let privateKey;
  if (flags.keyFile !== undefined) {
    privateKey = fs.readFileSync(expandHome(flags.keyFile), 'utf8');
  } else {
    // il predefinito si propone solo a una persona: l'automazione dichiara sempre il file
    const fallback = io.tty() ? defaultKeyFile() : undefined;
    privateKey = await retry(io, async () => {
      const typed = (await io.ask(`Private key file${fallback ? ` [${fallback}]` : ''}: `)) || fallback;
      if (!typed) return undefined;
      let text;
      try { text = fs.readFileSync(expandHome(typed), 'utf8'); } catch { return undefined; }
      return keyProblem(text) === 'invalid' ? undefined : text;
    }, 'that is not a readable private key file');
  }
  const problem = keyProblem(privateKey);
  if (problem === 'invalid') throw new Error('the key file is not a private key (nothing was saved)');
  if (!problem) return { type: 'key', privateKey };
  const passphrase = await retry(io, async () => {
    const value = await io.ask('Key passphrase (not shown): ', { secret: true });
    return value && !keyProblem(privateKey, value) ? value : undefined;
  }, 'the passphrase does not open the key');
  return { type: 'key', privateKey, passphrase };
}

/** Una connessione per fase: l'osservazione fa molti comandi di fila. */
const open = (secret, as) => openSession({ secret, home: vault.home, as, timeoutMs: 30000 });
const asRun = (session) => (command, opts = {}) => session.run(command, opts);

const hostPart = (host, port) => (Number(port) === 22 ? host : `[${host}]:${port}`);
const profileOf = (secret, publicKey) => ({
  user: secret.deploy?.user ?? PROFILE.user,
  appDir: secret.deploy?.appDir ?? PROFILE.appDir,
  docker: !!secret.deploy?.docker,
  full: secret.management === 'full',
  sudo: PROFILE.sudo,
  ...(publicKey ? { publicKey } : {}),
});

/** Impronta dell'host: se la chiave è nota deve combaciare; se è ignota la conferma l'utente. */
async function trustHost(secret, io) {
  const known = lookupHostKeys(vault.home, secret.host, secret.port);
  const scanned = await scanHostKey({ host: secret.host, port: secret.port });
  if (known.length) {
    if (!known.some((k) => k.equals(scanned.blob))) {
      throw new Error(`HOST_KEY_MISMATCH: the host key of ${secret.host}:${secret.port} differs from the known one (nothing written)`);
    }
    return { added: false, fingerprint: scanned.fingerprint };
  }
  io.log(`Host key of ${secret.host}:${secret.port}: ${scanned.fingerprint} (${scanned.type})`);
  // nessuna accettazione automatica, nemmeno con --yes: la conferma è dell'utente
  const answer = await io.ask('Do you recognize it? [y/N] ');
  if (!isYes(answer)) throw new Error('cancelled: the host key was not confirmed (nothing was written)');
  vault.addHostKey(hostPart(secret.host, secret.port), `${hostPart(secret.host, secret.port)} ${scanned.type} ${scanned.blob.toString('base64')}`);
  io.log(`host key saved for ${hostPart(secret.host, secret.port)}`);
  return { added: true, fingerprint: scanned.fingerprint };
}

async function confirmPlan(plan, flags, io, { name, state }) {
  io.log(`deploy state: ${state}`);
  for (const d of plan.differs) io.log(`  difference: ${d}`);
  if (!plan.actions.length) {
    io.log('nothing to do');
    return false;
  }
  io.log('this is exactly what I will do:');
  for (const action of plan.actions) io.log(`  - ${action.describe}`);
  if (flags.yes) return true;
  if (!io.tty()) throw new Error(`confirmation required: add --yes or run it again from a terminal (yano server check ${name})`);
  const answer = await io.ask(`Proceed on ${name}? [y/N] `);
  if (!isYes(answer)) throw new Error('cancelled: no change to the server');
  return true;
}

function assertHostKeyKnown(secret) {
  if (!lookupHostKeys(vault.home, secret.host, secret.port).length) {
    throw new Error(`host key of ${secret.host}:${secret.port} unknown: add it with yano vault hostkey add ${hostPart(secret.host, secret.port)}`);
  }
}

async function probeSudo(secret, admin, io) {
  if (!secret.sudo) {
    io.log('sudo: not configured (commands with sudo will not run)');
    return;
  }
  let probe;
  try {
    probe = await admin.run('sudo true');
  } catch (e) {
    throw new Error(`sudo does not work: ${e.message}`);
  }
  if (probe.code !== 0) throw new Error(`sudo does not work (exit ${probe.code}): is the password right?`);
  // `env` davanti: il comando parte così com'è, senza la password, per sapere se il server la chiede
  const unused = secret.sudo.mode === 'password' && (await admin.run('env sudo -k -n true')).code === 0;
  io.log(`sudo: ${secret.sudo.mode} (${unused ? 'this server does not ask for it now: stored, not verified' : 'works'})`);
}

async function applyAndVerify(secret, plan, io, admin) {
  await applyDeploy(asRun(admin), plan.actions);
  // il nuovo accesso si prova davvero, prima di dichiarare riuscito
  let deploy = null;
  try {
    deploy = await open(secret, 'deploy');
    const probe = await deploy.run('id -u');
    if (probe.code !== 0) throw new Error(`exit ${probe.code}${probe.stderr.trim() ? `: ${probe.stderr.trim().slice(0, 120)}` : ''}`);
  } catch (e) {
    throw new Error(`preparation done but the access of ${secret.deploy?.user ?? 'deploy'} does not work: ${e.message} — retry with yano server check`);
  } finally {
    deploy?.close();
  }
  const after = await observeDeploy(asRun(admin), profileOf(secret));
  const next = planDeploy(after, profileOf(secret, secret.deploy?.publicKey));
  if (next.state !== 'ready') {
    throw new Error(`after the preparation the state is ${next.state}, not ready (${next.differs.join('; ')}): retry with yano server check`);
  }
  return after;
}

function summary(secret, observed, name) {
  const lines = [
    `${name}: ok — ${secret.deploy?.user ?? 'deploy'}@${secret.host}:${secret.port}`,
    ...(secret.management === 'full'
      ? ['  management: FULL — the agents administer the whole server; deletions, database changes, reboots and access changes ask you after a backup']
      : [
          `  applications folder: ${secret.deploy?.appDir ?? PROFILE.appDir} (owner ${secret.deploy?.user ?? 'deploy'})`,
          `  management: limited — sudo for ${secret.deploy ? PROFILE.sudo.length : 0} commands on yano services only (yano server manage ${name} full)`,
          `  docker: ${secret.deploy?.docker ? 'enabled (same as root)' : 'not enabled'}`,
        ]),
    ...(secret.mounts ?? []).map((m) => `  disk: ${m.path} (${m.storage}${m.backup ? ', backups' : ''})`),
    ...(secret.management === 'full' && !secret.mounts?.some((m) => m.backup) ? [`  WARNING: no backup disk — yano server mount ${name} <disk> --backup`] : []),
  ];
  if (observed) lines.push(`  authorized deploy keys: ${observed.authorizedKeys.split('\n').filter(Boolean).length}`);
  return lines.join('\n');
}

/** `yano server add <nome>`: guidato, prova davvero connessione, sudo, deploy. */
export async function addCommand(name, argv, io = defaultIo()) {
  if (!name) throw new Error('usage: yano server add <name> [--host …] [--user …]');
  const flags = parseFlags(argv);
  if (vault.list().some((s) => s.name === name)) throw new Error(`secret "${name}" already registered: yano server check ${name}`);
  if (!vault.initialized()) throw new Error('vault not initialized: yano vault init');

  const host = flags.host ?? (await required(io, 'Server address (IP or host name): ', 'the server address is required'));
  const port = Number(flags.port ?? (await retry(io, async () => {
    const typed = (await io.ask('SSH port [22]: ')) || '22';
    return /^\d+$/.test(typed) && Number(typed) >= 1 && Number(typed) <= 65535 ? typed : undefined;
  }, 'the port is a number between 1 and 65535')));
  const user = flags.user ?? (await required(io, 'Administrator user, exactly as on the server, case matters (the one that can sudo): ', 'the user is required'));
  const authMode = await choose(io, {
    given: flags.auth ?? (flags.keyFile ? 'key' : undefined),
    question: `How do you log in as ${user}? Type the word "key" (SSH key file) or "password", not the password itself [key]: `,
    choices: { key: 'key', password: 'password' },
    fallback: 'key',
    expected: 'administrator access: answer with the word "key" or "password"',
  });
  let auth;
  if (authMode === 'key') auth = await askKey(flags, io);
  else {
    const password = flags['password-stdin'] ? await stdinValue() : await required(io, 'ssh password (not shown): ', 'the password cannot be empty', { secret: true });
    auth = { type: 'password', password };
  }

  const sudoMode = await choose(io, {
    given: flags.sudo,
    question: 'sudo on the server: type "password" if sudo asks for one, "nopasswd" if it never does [password]: ',
    choices: { password: 'password', nopasswd: 'nopasswd', none: 'none', nessuno: 'none' },
    fallback: 'password',
    expected: 'sudo: answer with "password", "nopasswd" or "none"',
  });
  let sudo;
  if (sudoMode === 'password') {
    const password = flags['sudo-password-stdin'] ? await stdinValue() : await required(io, 'sudo password (not shown): ', 'the sudo password cannot be empty', { secret: true });
    sudo = { mode: 'password', password };
  } else if (sudoMode === 'nopasswd') sudo = { mode: 'nopasswd' };

  const appDir = flags.appDir ?? (await io.ask('Applications folder [/var/www]: ') || '/var/www');
  let full = !!flags.full;
  if (!full && io.tty()) {
    full = isYes(await io.ask('Full management? The agents can repair, install and configure anything (root); deletions, database changes, reboots and access changes still ask you, after a backup [y/N] '));
  }
  let docker = !!flags.docker;
  if (!docker && !full && io.tty()) {
    const answer = await io.ask('docker group? It equals root on the server (not recommended) [y/N] ');
    docker = isYes(answer);
  }

  const key = generateDeployKey();
  const def = normalizeSecret(name, {
    kind: 'ssh', host, port, user, auth,
    ...(sudo ? { sudo } : {}),
    ...(full ? { management: 'full' } : {}),
    deploy: { user: flags.deployUser ?? PROFILE.user, appDir, docker, privateKey: key.privateKey, publicKey: key.publicKey },
  });

  const trust = await trustHost(def, io);
  const admin = await open(def, 'admin').catch((e) => {
    const why = e.code === 'SSH_AUTH_FAILED' ? 'the server refused the login' : e.message;
    throw new Error(`could not log in as ${def.user}@${def.host}: ${why}. Nothing was saved: check the user name (case matters) and the ${def.auth.type}, then run yano server add ${name} again`);
  });
  let after;
  let state;
  try {
    // senza sudo non si prepara nulla: è la credenziale di amministrazione che serve
    if (!def.sudo) throw new Error(`sudo is needed to prepare the server: register the password (or nopasswd) with yano server add ${name}`);
    // si prova sudo PRIMA di salvare: un segreto a metà, con credenziali sbagliate, bloccherebbe il nome
    await probeSudo(def, admin, io).catch((e) => { throw new Error(`${e.message} (nothing was saved)`); });
    vault.addSecret(name, def);
    io.log(`secret ${name} saved (no value shown)`);
    const observed = await observeDeploy(asRun(admin), profileOf(def));
    const plan = planDeploy(observed, profileOf(def, key.publicKey));
    if (plan.state === 'unknown') throw new Error(`server state not readable: no change made (yano server check ${name})`);
    const go = await confirmPlan(plan, flags, io, { name, state: plan.state });
    after = go ? await applyAndVerify(def, plan, io, admin) : observed;
    state = go ? 'ready' : plan.state;
  } finally {
    admin.close();
  }
  io.log(summary(def, after, name));
  if (trust.added) io.log('  host key: added after your confirmation');
  if (state === 'ready') await offerAccess(name, io);
  // solo ready è un successo: unknown, differs o absent escono 1
  return state === 'ready' ? 0 : 1;
}

// Registrare un server non lo apre a nessun agente: qui lo si chiede, o si dice il comando da dare.
const REMEDIATION = ['triage', 'fixer', 'verifier'].map((role) => `remediation/${role}`);
async function offerAccess(name, io) {
  const agents = Object.values(vault.loadPolicy(vault.dir).agents ?? {});
  if (agents.some((a) => a.secrets?.includes(name) || a.secrets?.includes('*'))) return;
  if (io.tty() && isYes(await io.ask(`No agent can use ${name} yet. Allow the remediation team (triage, fixer, verifier) to use it? [y/N] `))) {
    for (const agent of REMEDIATION) {
      vault.grant(vault.dir, agent, [name]);
      if (!vault.agentToken(vault.dir, agent)) vault.addAgentToken(vault.dir, agent);
    }
    io.log(`  access: ${REMEDIATION.join(', ')} (to remove: yano vault deny <agent> ${name})`);
  } else io.log(`  WARNING: no agent can use ${name} yet — yano vault allow remediation/fixer ${name} (same for remediation/triage and remediation/verifier)`);
}

/** `yano server check <nome>`: ripetibile senza effetti collaterali. */
/** Come ottiene root l'amministratore, dai flag (password chiesta di nascosto). */
async function sudoFromFlags(flags, io) {
  const mode = flags.sudo;
  if (mode === 'password') {
    const password = flags['sudo-password-stdin'] ? await stdinValue() : await io.ask('sudo password (not shown): ', { secret: true });
    return { mode: 'password', password };
  }
  if (mode === 'nopasswd') return { mode: 'nopasswd' };
  if (mode === 'nessuno' || mode === 'none') return null;
  throw new Error('sudo: password, nopasswd or none');
}

export async function checkCommand(name, argv, io = defaultIo()) {
  if (!name) throw new Error('usage: yano server check <name>');
  const flags = parseFlags(argv);
  let secret = vault.secret(name);
  if (!secret) throw new Error(`secret "${name}" not registered: yano server add ${name}`);
  if (secret.kind !== 'ssh') throw new Error(`${name} is not an ssh server (kind ${secret.kind})`);
  // Un segreto vecchio (v2) non si tocca: senza sudo non si può leggere né preparare nulla.
  if (!secret.sudo && !flags.sudo) {
    io.log(`${name}: sudo missing (nothing changed) — yano server check ${name} --sudo`);
    return 1;
  }
  if (flags.sudo) {
    const sudo = await sudoFromFlags(flags, io);
    if (!sudo) {
      // togliere la credenziale di amministrazione è una modifica: serve la conferma esplicita
      const answer = flags.yes ? 'y' : await io.ask(`Remove sudo from ${name}? The server will no longer be preparable or checkable. [y/N] `);
      if (!isYes(answer)) {
        io.log(`cancelled: sudo of ${name} was not touched`);
        return 1;
      }
      vault.editSecret(name, { sudo: null });
      io.log(`sudo removed for ${name} (to prepare it again: yano server check ${name} --sudo)`);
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
    io.log(`sudo saved for ${name}${patch.deploy ? ' (deploy profile created)' : ''} (no value shown)`);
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
  if (state === 'ready') await offerAccess(name, io);
  return state === 'ready' ? 0 : 1;
}

/** Il server registrato, con le credenziali di amministratore: serve a ciò che cambia il server. */
function managedServer(name, usage) {
  if (!name) throw new Error(`usage: ${usage}`);
  const secret = vault.secret(name);
  if (!secret) throw new Error(`server "${name}" not registered: yano server add ${name}`);
  if (secret.kind !== 'ssh' || !secret.deploy || !secret.sudo) throw new Error(`${name} is not a prepared server: yano server check ${name}`);
  assertHostKeyKnown(secret);
  return secret;
}

const openAdmin = (secret, timeoutMs) => openSession({ secret, home: vault.home, as: 'admin', timeoutMs });

async function confirm(io, flags, question) {
  if (flags.yes) return;
  if (!io.tty()) throw new Error('confirmation required: add --yes or run it from a terminal');
  if (!isYes(await io.ask(`${question} [y/N] `))) throw new Error('cancelled: no change to the server');
}

/** `yano server delete <name>`: toglie l'autorizzazione agli agenti (--access, --agent) oppure tutto il server. */
export async function deleteCommand(name, argv, io = defaultIo()) {
  const usage = 'yano server delete <name> [--access [--agent <team/agent>]] [--keep-server] [--yes]';
  if (!name) throw new Error(`usage: ${usage}`);
  const flags = parseFlags(argv);
  const secret = vault.secret(name);
  if (!secret) throw new Error(`server "${name}" not registered`);
  if (secret.kind !== 'ssh') throw new Error(`${name} is not an ssh server (kind ${secret.kind}): yano vault rm ${name}`);
  const policy = vault.loadPolicy(vault.dir);
  const agents = Object.entries(policy.agents ?? {});
  const holders = [
    ...agents.filter(([, a]) => a.secrets?.includes(name)).map(([k]) => k),
    ...(policy.orchestrator?.secrets?.includes(name) ? ['orchestrator'] : []),
  ];
  const star = agents.filter(([, a]) => a.secrets?.includes('*')).map(([k]) => k);

  if (flags.access || flags.agent) {
    const wanted = flags.agent ? holders.filter((h) => h === flags.agent) : holders;
    if (star.length) io.log(`still allowed through "*": ${star.join(', ')} (yano vault deny <team>/<agent> ${name})`);
    if (!wanted.length) {
      io.log(flags.agent ? `${flags.agent} has no access to ${name} by name` : `no agent has access to ${name} by name`);
      return flags.agent ? 1 : 0;
    }
    await confirm(io, flags, `Remove access to ${name} from ${wanted.join(', ')}? The server stays registered.`);
    for (const who of wanted) {
      if (who === 'orchestrator') vault.revokeOrchestrator(vault.dir, [name]);
      else vault.revoke(vault.dir, who, [name]);
    }
    io.log(`${name}: access removed from ${wanted.join(', ')} (to give it again: yano server check ${name})`);
    if (secret.management === 'full' && wanted.length === holders.length) io.log(`  the automatic check is still on for ${name}: yano server watch off ${name}`);
    return 0;
  }

  const clean = !!(secret.deploy && secret.sudo) && !flags['keep-server'];
  const address = (s) => `${s.host}:${s.port ?? 22}`;
  // due registrazioni dello stesso server condividono le regole sudo: si toglie solo la chiave di questa
  const shared = vault.list().some((s) => {
    if (s.name === name || s.kind !== 'ssh') return false;
    const other = vault.secret(s.name);
    return !!other.deploy && address(other) === address(secret);
  });
  io.log(`deleting ${name} (${secret.user}@${secret.host}):`);
  if (holders.length) io.log(`  - agents lose access: ${holders.join(', ')}`);
  if (clean) {
    for (const m of secret.mounts ?? []) io.log(`  - unmount ${m.storage} from ${m.path} (the files on the disk stay${m.backup ? '; the nightly backup stops' : ''})`);
    io.log(`  - on the server: remove yano's deploy key${shared ? ' (sudo rules stay: another registration uses them)' : ' and its sudo rules'}; the user ${secret.deploy.user}, applications and data stay`);
  } else io.log(`  - the server is not touched${secret.deploy ? `: the user ${secret.deploy.user}, its key and sudo rules stay there` : ''}`);
  io.log('  - forget the server and its stored credentials on this Mac (cannot be undone)');
  await confirm(io, flags, `Delete ${name}?`);

  if (clean) {
    try {
      assertHostKeyKnown(secret);
      const admin = await openAdmin(secret, 5 * 60_000);
      try {
        const run = async (script) => {
          const r = await admin.run('sudo bash -s', { stdin: script });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ') || `exit ${r.code}`);
        };
        for (const m of secret.mounts ?? []) await run(unmountScript({ storage: m.storage, path: m.path, backup: !!m.backup }));
        await run(revokeScript({ user: secret.deploy.user, publicKey: secret.deploy.publicKey, sudoers: !shared }));
      } finally {
        admin.close();
      }
    } catch (error) {
      throw new Error(`the server could not be cleaned up: ${error.message} — ${name} was not deleted. If the server is gone: yano server delete ${name} --keep-server`);
    }
  }
  vault.removeSecret(name);
  serverwatch.configure({ off: serverwatch.config().off.filter((n) => n !== name) });
  io.log(`${name} deleted`);
  return 0;
}

/** `yano server manage <name> full|limited` */
export async function manageCommand(name, argv, io = defaultIo()) {
  const [mode, ...rest] = argv;
  const usage = 'yano server manage <name> full|limited';
  if (mode !== 'full' && mode !== 'limited') throw new Error(`usage: ${usage}`);
  const flags = parseFlags(rest);
  const current = managedServer(name, usage);
  const wanted = { ...current, ...(mode === 'full' ? { management: 'full' } : {}) };
  if (mode === 'limited') delete wanted.management;
  const admin = await openAdmin(current, 60000);
  try {
    await probeSudo(current, admin, io);
    const plan = planDeploy(await observeDeploy(asRun(admin), profileOf(wanted)), profileOf(wanted, current.deploy.publicKey));
    if (await confirmPlan(plan, flags, io, { name, state: plan.state })) await applyAndVerify(wanted, plan, io, admin);
  } finally {
    admin.close();
  }
  vault.editSecret(name, { management: wanted.management ?? null });
  io.log(summary(wanted, null, name));
  return 0;
}

/** `yano server mount <name> <disk> [--path /mnt/x] [--backup]` */
export async function mountCommand(name, argv, io = defaultIo()) {
  const [storage, ...rest] = argv;
  const usage = 'yano server mount <name> <disk> [--path /mnt/…] [--backup]';
  if (!storage || storage.startsWith('--')) throw new Error(`usage: ${usage}`);
  const flags = parseFlags(rest);
  const secret = managedServer(name, usage);
  const disk = vault.secret(storage);
  if (disk?.kind !== 'storage') throw new Error(`"${storage}" is not a registered disk: yano storage add ${storage}`);
  const mountPath = flags.path ?? (flags.backup ? '/mnt/backup' : `/mnt/${storage.toLowerCase()}`);
  const backup = !!flags.backup;
  const others = (secret.mounts ?? []).filter((m) => m.path !== mountPath && m.storage !== storage).map((m) => (backup ? { storage: m.storage, path: m.path } : m));
  const mounts = [...others, { storage, path: mountPath, ...(backup ? { backup: true } : {}) }];
  // valida percorso e nome prima di toccare il server
  normalizeSecret(name, { ...secret, mounts });
  io.log(`on ${name} I will:`);
  io.log('  - install cifs-utils if missing');
  io.log(`  - save the key of ${storage} in /etc/yano/${storage}.cred, readable by root only`);
  io.log(`  - mount ${disk.share} on ${mountPath} (also after a reboot, via /etc/fstab) and try a write`);
  if (backup) io.log('  - back up databases, configuration and applications there every night, keeping 14 days');
  await confirm(io, flags, `Proceed on ${name}?`);
  const admin = await openAdmin(secret, 15 * 60_000);
  try {
    const r = await admin.run('sudo bash -s', { stdin: mountScript({ disk, storage, path: mountPath, server: name, backup, owner: backup ? 'root' : secret.deploy.user }) });
    if (r.code !== 0) throw new Error(`the disk was not mounted: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')} (nothing was saved)`);
  } finally {
    admin.close();
  }
  vault.editSecret(name, { mounts });
  io.log(`${name}: ${disk.share} mounted on ${mountPath}${backup ? ' — backups every night and before delicate operations' : ''}`);
  if (backup) io.log(`  first backup now: yano server backup ${name}`);
  return 0;
}

/** `yano server unmount <name> <disk>`: smonta e toglie la chiave; i file sul disco restano. */
export async function unmountCommand(name, argv, io = defaultIo()) {
  const [storage, ...rest] = argv;
  const usage = 'yano server unmount <name> <disk>';
  if (!storage) throw new Error(`usage: ${usage}`);
  const flags = parseFlags(rest);
  const secret = managedServer(name, usage);
  const mount = secret.mounts?.find((m) => m.storage === storage);
  if (!mount) throw new Error(`${storage} is not mounted on ${name}`);
  await confirm(io, flags, `Unmount ${mount.path} from ${name}? The files on the disk stay${mount.backup ? '; the nightly backup stops' : ''}`);
  const admin = await openAdmin(secret, 60000);
  try {
    const r = await admin.run('sudo bash -s', { stdin: unmountScript({ storage, path: mount.path, backup: !!mount.backup }) });
    if (r.code !== 0) throw new Error(`unmount failed: ${r.stderr.trim().slice(0, 200)}`);
  } finally {
    admin.close();
  }
  vault.editSecret(name, { mounts: secret.mounts.filter((m) => m !== mount && m.storage !== storage) });
  io.log(`${name}: ${mount.path} unmounted`);
  return 0;
}

/** `yano server backup <name>`: un backup adesso. */
export async function backupCommand(name, argv, io = defaultIo()) {
  const secret = managedServer(name, 'yano server backup <name>');
  io.log(`backing up ${name}… (databases, configuration, applications)`);
  const admin = await openAdmin(secret, 60 * 60_000);
  try {
    // lo script vuole root: la sessione di amministratore lo ottiene col sudo registrato
    const run = (command, opts) => admin.run(command.replace(/^sudo -n /, 'sudo '), opts);
    const result = await runBackup({ run, server: name, secret, label: 'manual' });
    io.log(backupLine(result));
    return result.ok ? 0 : 1;
  } finally {
    admin.close();
  }
}

/** `yano storage add <name>`: un disco di rete (storage box). La password si chiede di nascosto. */
export async function storageCommand(sub, rest, io = defaultIo()) {
  try {
    const [name, ...argv] = rest;
    if (sub === 'list' || !sub) {
      const disks = vault.list().filter((s) => s.kind === 'storage');
      io.log(disks.length ? disks.map((d) => `${d.name}  ${d.target}`).join('\n') : 'no disks: yano storage add <name>');
      return 0;
    }
    if (sub !== 'add' || !name) throw new Error('usage: yano storage add <name> [--share //host/folder] [--user …] | yano storage list');
    const flags = parseFlags(argv);
    if (!vault.initialized()) throw new Error('vault not initialized: yano vault init');
    if (vault.list().some((s) => s.name === name)) throw new Error(`secret "${name}" already registered`);
    const share = flags.share ?? (await required(io, 'Share (like //u123456-sub1.your-storagebox.de/u123456-sub1): ', 'the share is required'));
    const user = flags.user ?? (await retry(io, async () => (await io.ask(`User [${share.slice(2).split('.')[0]}]: `)) || share.slice(2).split('.')[0], 'the user is required'));
    const password = flags['password-stdin'] ? await stdinValue() : await required(io, 'Password of the disk (not shown): ', 'the password cannot be empty', { secret: true });
    vault.addSecret(name, { kind: 'storage', share, user, password });
    io.log(`disk ${name} saved (no value shown). Mount it: yano server mount <server> ${name} [--backup]`);
    return 0;
  } finally {
    io.close?.();
  }
}

const SERVER_USAGE = 'usage: yano server add|check <name> | delete <name> [--access [--agent <team/agent>]] [--keep-server] | manage <name> full|limited | mount <name> <disk> [--backup] | unmount <name> <disk> | backup <name> | watch [status|on|off [<name>]|check|coolify <secret|none>]';

/** `yano server watch`: il controllo automatico dei server completi e di Coolify. */
async function watchCommand(sub, argv, io) {
  const cfg = serverwatch.config();
  const full = vault.list().filter((s) => s.kind === 'ssh' && s.management === 'full').map((s) => s.name);
  const server = argv[0];
  if (server && sub !== 'coolify' && !full.includes(server)) throw new Error(`${server} is not a server in full management (yano server manage ${server} full)`);
  if (sub === 'on' || sub === 'off') {
    if (server) serverwatch.configure({ off: sub === 'off' ? [...new Set([...cfg.off, server])] : cfg.off.filter((n) => n !== server) });
    else serverwatch.configure({ on: sub === 'on' });
    io.log(`automatic check ${sub}${server ? ` for ${server}` : ''}`);
    return 0;
  }
  if (sub === 'coolify') {
    if (!server) throw new Error('usage: yano server watch coolify <secret|none>');
    if (server !== 'none' && !vault.list().some((s) => s.name === server && s.kind === 'api')) {
      throw new Error(`no api secret "${server}": yano vault add ${server} --kind api --origin https://<your coolify> --header Authorization --scheme Bearer --methods GET --paths '/api/v1/*'`);
    }
    serverwatch.configure({ coolify: server === 'none' ? null : server });
    io.log(server === 'none' ? 'Coolify is no longer checked' : `Coolify is checked with the secret ${server}`);
    return 0;
  }
  if (sub === 'check') {
    // solo guarda e stampa: nessun task
    const found = [];
    for (const name of server ? [server] : full) {
      const r = await vault.serverFacts(name);
      if (r.ok) found.push(...serverwatch.serverProblems(name, r.facts).map((p) => p.text));
      else found.push(`${name}: cannot check — ${r.reason}`);
    }
    if (!server && cfg.coolify) {
      const r = await vault.coolifyResources(cfg.coolify);
      if (r.ok) found.push(...serverwatch.coolifyProblems(r.resources, serverwatch.readState().coolify).problems.map((p) => p.text));
      else found.push(`Coolify: cannot check — ${r.reason}`);
    }
    io.log(found.length ? found.join('\n') : 'no problems');
    return 0;
  }
  if (sub && sub !== 'status') throw new Error(SERVER_USAGE);
  const state = serverwatch.readState();
  io.log([
    `automatic check: ${cfg.on ? `on, every ${cfg.everyMin} minutes, at most ${cfg.maxTasksPerDay} repair tasks a day (team ${cfg.team})` : 'off'}`,
    `servers: ${full.length ? full.map((n) => (cfg.off.includes(n) ? `${n} (off)` : n)).join(', ') : 'none in full management'}`,
    `Coolify: ${cfg.coolify ?? 'not connected (yano server watch coolify <secret>)'}`,
    `last check: ${state.at ?? 'never'}`,
    ...Object.values(state.problems ?? {}).map((p) => `  ${p.text}${p.taskId ? ` → ${p.taskId}` : ''}`),
  ].join('\n'));
  return 0;
}

/** `yano server <add|check>`: un solo ingresso, stesso io iniettabile nei test. */
export async function serverCommand(sub, rest, io) {
  const own = !io;
  const out = io ?? defaultIo();
  const [name, ...argv] = rest;
  try {
    if (sub === "add") return await addCommand(name, argv, out);
    if (sub === "check") return await checkCommand(name, argv, out);
    const more = { delete: deleteCommand, manage: manageCommand, mount: mountCommand, unmount: unmountCommand, backup: backupCommand, watch: watchCommand }[sub];
    if (more) return await more(name, argv, out);
    throw new Error(SERVER_USAGE);
  } finally {
    out.close?.();
  }
}

export { parseFlags };


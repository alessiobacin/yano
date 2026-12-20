import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { YError } from '../errors.mjs';
import { emptyVault, home, loadVault, vaultFile, writeVault } from '../vault.mjs';
import { normalizeSecret } from '../model.mjs';
import { AGENT_KEY_HINT, addAgentToken, grant, isAgentKey, loadPolicy, removeAgentToken, revoke } from '../broker/policy.mjs';
import { readAudit } from '../audit.mjs';
import { ask, hidden, passphrase } from './prompt.mjs';

// Policy e token stanno nella cartella di controllo (in yano: `~/.yano/broker`).
const controlDir = () => process.env.YSECRET_CONTROL || home();

function openAdmin(pass) {
  const h = home();
  mkdirSync(h, { recursive: true, mode: 0o700 });
  const vault = existsSync(vaultFile(h)) ? loadVault(h, pass) : emptyVault();
  return { h, vault, save: () => writeVault(h, pass, vault) };
}

/** Valore sensibile: da stdin (automazione) o da prompt nascosto. Mai da argv. */
async function secretValue(flags, label) {
  if (flags['password-stdin']) return hidden('');
  return hidden(`${label}: `);
}

export async function cmdInit() {
  const pass = (await passphrase()) || '';
  if (pass.length < 8) throw new YError('BAD_REQUEST', 'passphrase troppo corta (minimo 8 caratteri)');
  const h = home();
  if (existsSync(vaultFile(h))) throw new YError('BAD_REQUEST', `cassaforte già esistente: ${vaultFile(h)}`);
  mkdirSync(h, { recursive: true, mode: 0o700 });
  writeVault(h, pass, emptyVault());
  process.stdout.write(`cassaforte creata in ${vaultFile(h)} (0600)\n`);
  return 0;
}

export async function cmdAdd(name, flags) {
  if (!name) throw new YError('BAD_REQUEST', 'uso: ysecret add <nome>');
  const pass = await passphrase();
  const { vault, save } = openAdmin(pass);
  if (vault.secrets[name]) throw new YError('BAD_REQUEST', `segreto "${name}" già esistente: rimuovilo prima`);

  const kind = flags.kind ?? (await ask('tipo (ssh|web): '));
  let def;
  if (kind === 'ssh') {
    def = {
      kind,
      host: flags.host ?? (await ask('host ssh: ')),
      port: Number(flags.port ?? (await ask('porta [22]: ', '22'))),
      user: flags.user ?? (await ask('utente ssh: ')),
      auth: {},
    };
    const authType = flags.auth ?? (flags['key-file'] ? 'key' : (await ask('autenticazione (password|key) [password]: ', 'password')).toLowerCase());
    if (authType === 'key') {
      def.auth.type = 'key';
      def.auth.privateKey = flags['key-file'] ? readFileSync(flags['key-file'], 'utf8') : await hidden('chiave privata (incolla, invio per finire): ');
    } else {
      def.auth.type = 'password';
      def.auth.password = await secretValue(flags, 'password ssh');
    }
  } else if (kind === 'web') {
    def = {
      kind,
      origin: flags.origin ?? (await ask('origine esatta (schema://host[:porta]): ')),
      loginUrl: flags['login-url'] ?? (await ask('url di login: ')),
      fields: {
        user: flags['user-selector'] ?? (await ask('selettore campo utente: ')),
        pass: flags['pass-selector'] ?? (await ask('selettore campo password: ')),
        submit: flags['submit-selector'] ?? (await ask('selettore pulsante invio: ')),
      },
      username: flags.username ?? (await ask('utente del sito: ')),
    };
    def.password = await secretValue(flags, 'password del sito');
  } else {
    throw new YError('BAD_REQUEST', 'kind deve essere ssh o web');
  }

  vault.secrets[name] = normalizeSecret(name, def);
  save();
  process.stdout.write(`segreto "${name}" salvato (${kind})\n`);
  return 0;
}

export async function cmdRm(name) {
  if (!name) throw new YError('BAD_REQUEST', 'uso: ysecret rm <nome>');
  const pass = await passphrase();
  const { vault, save } = openAdmin(pass);
  if (!vault.secrets[name]) throw new YError('NOT_FOUND', `segreto "${name}" non registrato`);
  delete vault.secrets[name];
  save();
  // un permesso su un segreto che non esiste più è rumore: si toglie a ogni agente
  for (const key of Object.keys(loadPolicy(controlDir()).agents)) revoke(controlDir(), key, [name]);
  process.stdout.write(`segreto "${name}" eliminato\n`);
  return 0;
}

export async function cmdToken(action, key, flags) {
  if (!action || !key) throw new YError('BAD_REQUEST', 'uso: ysecret token add|rm <team>/<agente> [--allow a,b]');
  // L'identità è una coppia team/agente: un token senza permessi in policy non varrebbe niente.
  if (!isAgentKey(key)) throw new YError('BAD_REQUEST', AGENT_KEY_HINT);
  const dir = controlDir();
  if (action === 'add') {
    const pass = await passphrase();
    const { vault } = openAdmin(pass);
    const allow = (flags.allow ?? '*').split(',').map((s) => s.trim()).filter(Boolean);
    for (const name of allow) {
      if (name !== '*' && !vault.secrets[name]) throw new YError('BAD_REQUEST', `segreto sconosciuto in --allow: ${name}`);
    }
    const { token } = addAgentToken(dir, key); // ruota: il token precedente smette di valere
    const policy = grant(dir, key, allow);
    process.stdout.write(`token per "${key}" (mostrato una sola volta, conservalo):\n${token}\n`);
    process.stdout.write(`permessi: ${policy.agents[key].secrets.join(', ') || '-'}\n`);
    return 0;
  }
  if (action === 'rm') {
    revoke(dir, key, ['*']);
    removeAgentToken(dir, key);
    process.stdout.write(`token di "${key}" revocato (permessi tolti)\n`);
    return 0;
  }
  throw new YError('BAD_REQUEST', 'azione token: add o rm');
}

/** Host key: si incolla una riga in formato known_hosts, niente accettazione automatica. */
export async function cmdHostkey(target) {
  if (!target) throw new YError('BAD_REQUEST', 'uso: ysecret hostkey add <host[:porta]> < riga known_hosts');
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const lines = Buffer.concat(chunks)
    .toString('utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (!lines.length) throw new YError('BAD_REQUEST', 'nessuna riga known_hosts in stdin');
  const parsed = lines.map((l) => {
    const parts = l.split(/\s+/);
    if (parts.length < 3) throw new YError('BAD_REQUEST', `riga known_hosts non valida: ${l.slice(0, 40)}`);
    return [...parts.slice(0, 3), target].join(' '); // 4° campo: commento = nome del segreto/host
  });
  const h = home();
  mkdirSync(h, { recursive: true, mode: 0o700 });
  const file = join(h, 'known_hosts');
  appendFileSync(file, parsed.join('\n') + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  process.stdout.write(`host key aggiunta in ${file}: ${target}\n`);
  return 0;
}

export async function cmdAudit(limit) {
  const entries = readAudit(home(), Number(limit) || 50);
  if (!entries.length) {
    process.stdout.write('registro vuoto\n');
    return 0;
  }
  for (const e of entries) process.stdout.write(JSON.stringify(e) + '\n');
  return 0;
}

/** Elenco locale (amministrazione): nomi e destinazioni, mai valori. */
export async function cmdListLocal() {
  const pass = await passphrase();
  const { vault } = openAdmin(pass);
  const names = Object.keys(vault.secrets);
  if (!names.length) {
    process.stdout.write('nessun segreto in cassaforte\n');
    return 0;
  }
  for (const name of names) {
    const s = vault.secrets[name];
    const where = s.kind === 'ssh' ? `${s.user}@${s.host}:${s.port}` : s.origin;
    const clients = Object.entries(loadPolicy(controlDir()).agents)
      .filter(([, r]) => r.secrets.includes('*') || r.secrets.includes(name))
      .map(([c]) => c);
    process.stdout.write(`${name}\t${s.kind}\t${where}\tclient: ${clients.join(',') || '-'}\n`);
  }
  return 0;
}

export function writeClientEnvHint() {
  process.stderr.write('suggerimento: esporta YSECRET_TOKEN nel client agenti\n');
}

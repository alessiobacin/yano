import ssh2 from 'ssh2';
import { YError } from './errors.mjs';

// v13: maiuscole ammesse (i server si chiamano COMMON), resto invariato
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEPLOY_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const APP_DIR_RE = /^\/[^\s]*$/;
// utenti di sistema che non possono essere l'identità degli agenti
const RESERVED_USERS = new Set(['root', 'daemon', 'bin', 'sys', 'nobody', 'docker']);

/** Come l'amministratore ottiene root: password (passata su stdin) o senza password. */
function normalizeSudo(sudo) {
  if (sudo === undefined || sudo === null) return undefined;
  if (typeof sudo !== 'object' || Array.isArray(sudo)) throw new YError('BAD_REQUEST', 'sudo non valido: serve {mode, password?}');
  if (sudo.mode !== 'password' && sudo.mode !== 'nopasswd') throw new YError('BAD_REQUEST', 'sudo.mode deve essere password o nopasswd');
  const out = { mode: sudo.mode };
  if (sudo.mode === 'password') out.password = reqString(sudo.password, 'password sudo');
  return out;
}

/** Identità degli agenti: utente senza password con una chiave custodita dal broker. */
function normalizeDeploy(deploy) {
  const d = deploy ?? {};
  if (typeof d !== 'object' || Array.isArray(d)) throw new YError('BAD_REQUEST', 'deploy non valido');
  const user = d.user === undefined ? 'deploy' : d.user;
  if (typeof user !== 'string' || !DEPLOY_USER_RE.test(user)) throw new YError('BAD_REQUEST', 'deploy.user non valido: usa [a-z_], max 32');
  // deploy non è root: un utente privilegiato non è il profilo che yano prepara
  if (RESERVED_USERS.has(user)) throw new YError('BAD_REQUEST', `deploy.user non può essere ${user}: serve un utente senza privilegi`);
  const appDir = d.appDir === undefined ? '/var/www' : d.appDir;
  if (typeof appDir !== 'string' || !APP_DIR_RE.test(appDir) || appDir.split('/').includes('..')) {
    throw new YError('BAD_REQUEST', 'appDir deve essere un percorso assoluto senza spazi né ..');
  }
  // una radice di sistema come appDir la renderebbe di deploy: serve una directory dedicata
  if (appDir.split('/').filter(Boolean).length < 2) throw new YError('BAD_REQUEST', 'appDir deve stare sotto una directory dedicata (es. /var/www)');
  const docker = d.docker === undefined ? false : d.docker;
  if (typeof docker !== 'boolean') throw new YError('BAD_REQUEST', 'deploy.docker deve essere true o false');
  const privateKey = reqString(d.privateKey, 'chiave privata di deploy');
  if (!parseKeyOk(privateKey)) throw new YError('BAD_REQUEST', 'deploy.privateKey: chiave illeggibile');
  const out = { user, appDir, docker, privateKey, createdBy: 'yano' };
  // la parte pubblica è un dato pubblico, custodito qui per non doverla ricavare (getPublicSSH è inaffidabile)
  if (d.publicKey !== undefined) {
    if (typeof d.publicKey !== 'string' || !/^ssh-(ed25519|rsa|dss) [A-Za-z0-9+/=]+( \S+)?$/.test(d.publicKey)) {
      throw new YError('BAD_REQUEST', 'deploy.publicKey non valida');
    }
    out.publicKey = d.publicKey;
  }
  return out;
}

function parseKeyOk(pem) {
  try {
    // parseKey su spazzatura restituisce un oggetto vuoto: conta solo una chiave con un tipo
    return !!ssh2.utils.parseKey(pem)?.type;
  } catch {
    return false;
  }
}

/** La chiave privata di un segreto ssh si può leggere? (usata anche per la chiave di deploy) */
export const readableKey = parseKeyOk;

/** Origine canonica: schema://host[:porta], senza percorso, query o credenziali. */
export function parseOrigin(value) {
  if (typeof value !== 'string' || !value) throw new YError('BAD_REQUEST', 'origine non valida');
  let u;
  try {
    u = new URL(value);
  } catch {
    throw new YError('BAD_REQUEST', `origine non valida: ${value}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new YError('BAD_REQUEST', 'origine non valida: servono http o https');
  if (u.username || u.password) throw new YError('BAD_REQUEST', 'origine non valida: niente credenziali');
  // origine esatta, mai pattern: il match con l'origine reale è per uguaglianza
  if (u.hostname.includes('*')) throw new YError('BAD_REQUEST', `origine non valida: ${value}`);
  if ((u.pathname !== '' && u.pathname !== '/') || u.search || u.hash) {
    throw new YError('BAD_REQUEST', 'origine non valida: niente percorso, query o frammento');
  }
  return u.origin;
}

export function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function reqString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw new YError('BAD_REQUEST', `campo mancante: ${field}`);
  return value;
}

export function normalizeSecret(name, def = {}) {
  if (!NAME_RE.test(String(name ?? ''))) {
    throw new YError('BAD_REQUEST', 'nome non valido: usa lettere, cifre e . _ -, max 64');
  }
  const kind = def.kind;
  if (kind === 'ssh') {
    const auth = def.auth ?? {};
    const out = {
      kind: 'ssh',
      host: reqString(def.host, 'host'),
      port: def.port === undefined ? 22 : Number(def.port),
      user: reqString(def.user, 'utente'),
      auth: { type: auth.type },
    };
    if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) throw new YError('BAD_REQUEST', 'porta non valida');
    if (auth.type === 'password') {
      out.auth.password = reqString(auth.password, 'password');
    } else if (auth.type === 'key') {
      out.auth.privateKey = reqString(auth.privateKey, 'chiave privata');
      if (auth.passphrase) out.auth.passphrase = String(auth.passphrase);
    } else {
      throw new YError('BAD_REQUEST', 'auth.type deve essere password o key');
    }
    const sudo = normalizeSudo(def.sudo);
    if (sudo) out.sudo = sudo;
    if (def.deploy !== undefined) {
      out.deploy = normalizeDeploy(def.deploy);
      // amministratore e agenti sono due identità diverse: se coincidono, il profilo non ha senso
      if (out.deploy.user === out.user) {
        throw new YError('BAD_REQUEST', 'deploy.user non può coincidere con l amministratore: servono due identità');
      }
    }
    return out;
  }
  if (kind === 'web') {
    const origin = parseOrigin(def.origin);
    const loginUrl = reqString(def.loginUrl, 'loginUrl');
    let lu;
    try {
      lu = new URL(loginUrl);
    } catch {
      throw new YError('BAD_REQUEST', 'loginUrl non valido');
    }
    if (lu.origin !== origin) throw new YError('BAD_REQUEST', 'loginUrl deve stare sulla stessa origine del segreto');
    const fields = def.fields ?? {};
    for (const k of ['user', 'pass', 'submit']) {
      if (typeof fields[k] !== 'string' || !fields[k].trim()) throw new YError('BAD_REQUEST', `selettori mancanti: fields.${k}`);
    }
    return {
      kind: 'web',
      origin,
      loginUrl: lu.toString(),
      fields: { user: fields.user, pass: fields.pass, submit: fields.submit },
      username: reqString(def.username, 'username'),
      password: reqString(def.password, 'password'),
    };
  }
  throw new YError('BAD_REQUEST', 'kind deve essere ssh o web');
}

/** Valori da oscurare nell'output: mai esposti, sempre presenti al redattore. */
export function secretValues(name, s) {
  const out = [];
  if (s.kind === 'ssh') {
    if (s.auth.type === 'password') out.push([name, s.auth.password]);
    if (s.auth.type === 'key') {
      out.push([name, s.auth.privateKey]);
      if (s.auth.passphrase) out.push([name, s.auth.passphrase]);
    }
    if (s.sudo?.password) out.push([name, s.sudo.password]);
    if (s.deploy?.privateKey) out.push([name, s.deploy.privateKey]);
  } else {
    out.push([name, s.password]);
  }
  return out.filter(([, v]) => typeof v === 'string' && v.length > 0);
}

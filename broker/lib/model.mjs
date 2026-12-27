import ssh2 from 'ssh2';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { YError } from './errors.mjs';
import { seedBytes } from './mfa/totp.mjs';
import { assertSafePattern } from './mfa/rules.mjs';
import { tailnetOrigin } from './mfa/tailnet.mjs';

// v13: maiuscole ammesse (i server si chiamano COMMON), resto invariato
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEPLOY_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const APP_DIR_RE = /^\/[^\s]*$/;
const SHARE_RE = /^\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._$/-]+$/;
const MOUNT_RE = /^\/mnt\/[A-Za-z0-9._-]{1,40}$/;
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

/** Disco montato sul server: quale segreto, dove, e se ci vanno i backup. */
function normalizeMount(mount) {
  if (!NAME_RE.test(String(mount?.storage ?? ''))) throw new YError('BAD_REQUEST', 'mount.storage not valid');
  if (!MOUNT_RE.test(String(mount.path ?? ''))) throw new YError('BAD_REQUEST', 'mount path must be /mnt/<name>');
  return { storage: mount.storage, path: mount.path, ...(mount.backup ? { backup: true } : {}) };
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

const HEADER_RE = /^[A-Za-z0-9_-]{1,64}$/; // trattino basso: il contratto usa api_key come esempio
const SCHEME_RE = /^[A-Za-z]*$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,80}$/;
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const PATH_RE = /^\/[A-Za-z0-9._~\-/*]*$/;
const DB_ENGINES = new Set(['postgres', 'mongodb']);
const TOOL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function bool(value, field, def) {
  if (value === undefined) return def;
  if (typeof value !== 'boolean') throw new YError('BAD_REQUEST', `${field} deve essere true o false`);
  return value;
}

function secretText(value, field, max) {
  if (typeof value !== 'string' || !value) throw new YError('BAD_REQUEST', `campo mancante: ${field}`);
  if (Buffer.byteLength(value) > max) throw new YError('BAD_REQUEST', `${field}: massimo ${max} byte`);
  return value;
}

/** MCP remoto ristretto: elenco chiuso di tool, solo tailnet, solo ruoli autorizzati. */
function normalizeMcp(mcp) {
  if (typeof mcp !== 'object' || Array.isArray(mcp) || mcp === null) throw new YError('BAD_REQUEST', 'mcp non valido: serve {tools, …}');
  const raw = mcp.tools;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 64) throw new YError('BAD_REQUEST', 'mcp.tools deve avere tra 1 e 64 nomi');
  // niente wildcard né prefissi: un nome o non c'è
  const tools = [...new Set(raw.map((t) => String(t)))];
  for (const t of tools) if (!TOOL_RE.test(t)) throw new YError('BAD_REQUEST', `tool non valido: ${t}`);
  return { tools, tailnetOnly: bool(mcp.tailnetOnly, 'mcp.tailnetOnly', false), agentOnly: bool(mcp.agentOnly, 'mcp.agentOnly', false) };
}

/** api: origine fissa, autenticazione inserita dal broker, metodi/percorsi/limite dichiarati. */
function normalizeApi(def) {
  const origin = parseOrigin(def.origin);
  const auth = def.auth ?? {};
  const type = auth.type ?? (def.query ? 'query' : 'header');
  if (type !== 'header' && type !== 'query') throw new YError('BAD_REQUEST', 'auth.type deve essere header o query');
  const name = auth.name ?? (type === 'query' ? def.query : def.header) ?? 'Authorization';
  if (typeof name !== 'string' || !HEADER_RE.test(name)) throw new YError('BAD_REQUEST', 'auth.name non valido');
  const outAuth = { type, name };
  if (type === 'header') {
    const scheme = auth.scheme ?? '';
    if (typeof scheme !== 'string' || !SCHEME_RE.test(scheme)) throw new YError('BAD_REQUEST', 'auth.scheme non valido: solo lettere');
    outAuth.scheme = scheme;
  }
  const allowIn = def.allow ?? {};
  const methodsIn = allowIn.methods ?? def.methods ?? ['GET', 'HEAD'];
  if (!Array.isArray(methodsIn) || !methodsIn.length) throw new YError('BAD_REQUEST', 'allow.methods non può essere vuoto');
  const methods = methodsIn.map((m) => String(m).toUpperCase());
  for (const m of methods) if (!METHODS.has(m)) throw new YError('BAD_REQUEST', `metodo non valido: ${m}`);
  const pathsIn = allowIn.paths ?? def.paths ?? ['/*'];
  if (!Array.isArray(pathsIn) || pathsIn.length < 1 || pathsIn.length > 20) throw new YError('BAD_REQUEST', 'allow.paths deve avere 1..20 voci');
  for (const p of pathsIn) {
    if (typeof p !== 'string' || !PATH_RE.test(p) || p.includes('..')) throw new YError('BAD_REQUEST', `percorso non valido: ${p}`);
  }
  const rateIn = def.rate ?? {};
  const max = rateIn.max ?? 60;
  const windowSec = rateIn.windowSec ?? 60;
  if (!Number.isInteger(max) || max < 1 || max > 10000) throw new YError('BAD_REQUEST', 'rate.max deve essere tra 1 e 10000');
  if (!Number.isInteger(windowSec) || windowSec < 1 || windowSec > 86400) throw new YError('BAD_REQUEST', 'rate.windowSec deve essere tra 1 e 86400');
  const out = {
    kind: 'api',
    origin,
    auth: outAuth,
    key: secretText(def.key, 'chiave api', 8192),
    allow: { methods, paths: [...pathsIn] },
    rate: { max, windowSec },
    allowPrivate: bool(def.allowPrivate, 'allowPrivate', false),
  };
  // assenza di mcp = proxy generico di oggi, nessun campo in più
  if (def.mcp !== undefined) out.mcp = normalizeMcp(def.mcp);
  if (out.mcp?.tailnetOnly) {
    if (!out.allowPrivate) throw new YError('BAD_REQUEST', 'mcp.tailnetOnly richiede allowPrivate:true');
    // hostname, MagicDNS, LAN, loopback, IPv4-mapped: nessuno è un indirizzo della tailnet
    if (!tailnetOrigin(origin)) {
      throw new YError('BAD_REQUEST', 'mcp.tailnetOnly: l origine deve essere un IP letterale della tailnet (100.64.0.0/10 o fd7a:115c:a1e0::/48)');
    }
  }
  return out;
}

/** db: il broker si autentica al posto dell'agente; in sola lettura finché l'utente non dice il contrario. */
function normalizeDb(def) {
  if (!DB_ENGINES.has(def.engine)) throw new YError('BAD_REQUEST', 'db.engine deve essere postgres o mongodb');
  const port = def.port === undefined ? (def.engine === 'postgres' ? 5432 : 27017) : Number(def.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new YError('BAD_REQUEST', 'porta non valida');
  return {
    kind: 'db',
    engine: def.engine,
    host: reqString(def.host, 'host'),
    port,
    database: secretText(def.database, 'database', 256),
    user: reqString(def.user, 'utente'),
    password: secretText(def.password, 'password', 8192),
    tls: bool(def.tls, 'tls', true),
    readOnly: bool(def.readOnly, 'readOnly', true),
  };
}

function strings(list, field) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new YError('BAD_REQUEST', `${field} deve essere un elenco`);
  for (const v of list) {
    if (typeof v !== 'string' || /[\r\n]/.test(v)) throw new YError('BAD_REQUEST', `${field}: voce non valida`);
  }
  return [...list];
}

/** generic.use: come il programma dichiarato usa il valore (mai scelto dall'agente). */
function normalizeUse(use) {
  if (use === undefined || use === null) return null;
  if (typeof use !== 'object' || Array.isArray(use)) throw new YError('BAD_REQUEST', 'use non valido');
  if (use.type !== 'program') throw new YError('BAD_REQUEST', 'use.type deve essere program');
  if (use.mode !== 'mcp' && use.mode !== 'exec') throw new YError('BAD_REQUEST', 'use.mode deve essere mcp o exec');
  if (typeof use.command !== 'string' || !isAbsolute(use.command)) throw new YError('BAD_REQUEST', 'use.command deve essere un percorso assoluto');
  let st;
  try {
    st = statSync(use.command);
  } catch {
    throw new YError('BAD_REQUEST', 'use.command non esiste');
  }
  if (!st.isFile()) throw new YError('BAD_REQUEST', 'use.command non è un file');
  // gli agenti non devono poter cambiare il programma che il broker esegue con il segreto
  if ((st.mode & 0o022) !== 0) throw new YError('BAD_REQUEST', 'use.command non deve essere scrivibile da gruppo o altri utenti');
  if (typeof use.env !== 'string' || !ENV_NAME_RE.test(use.env)) throw new YError('BAD_REQUEST', 'use.env non valido');
  const out = { type: 'program', mode: use.mode, command: use.command, args: strings(use.args, 'use.args'), env: use.env, allowArgs: strings(use.allowArgs, 'use.allowArgs') };
  if (use.cwd !== undefined) {
    if (typeof use.cwd !== 'string' || !isAbsolute(use.cwd)) throw new YError('BAD_REQUEST', 'use.cwd deve essere un percorso assoluto');
    out.cwd = use.cwd;
  }
  return out;
}

function normalizeGeneric(def) {
  return { kind: 'generic', value: secretText(def.value, 'valore', 65536), use: normalizeUse(def.use) };
}

const MFA_METHODS = new Set(['totp', 'email', 'sms', 'push']);

function int(value, field, def, min, max) {
  if (value === undefined) return def;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new YError('BAD_REQUEST', `${field} deve essere un intero tra ${min} e ${max}`);
  return n;
}

/** Regola di estrazione del codice: una sola regex con un gruppo catturante. */
function codePattern(value, field) {
  const p = reqString(value, field);
  // la regex gira su testo scritto dall'attaccante: si valida qui (ReDoS), non solo la sintassi
  assertSafePattern(p, field);
  if (new RegExp(p).global) throw new YError('BAD_REQUEST', `${field}: niente flag globale`);
  return p;
}

/**
 * Secondo fattore dichiarato sul servizio: un solo metodo, con i suoi campi.
 * È la sola via con cui il broker risolve il codice al posto dell'agente.
 */
export function normalizeMfa(mfa) {
  if (typeof mfa !== 'object' || Array.isArray(mfa) || mfa === null) throw new YError('BAD_REQUEST', 'mfa non valido: serve {method, …}');
  const method = mfa.method;
  if (!MFA_METHODS.has(method)) throw new YError('BAD_REQUEST', 'mfa.method deve essere totp, email, sms o push');
  const out = { method };
  if (method === 'totp') {
    const t = mfa.totp ?? {};
    out.totp = { secret: reqString(t.secret, 'mfa.totp.secret') };
    return out;
  }
  if (method === 'email') {
    const e = mfa.email ?? {};
    if (e.tls !== undefined && e.tls !== true) throw new YError('BAD_REQUEST', 'mfa.email.tls deve essere true: IMAP in chiaro vietato');
    const user = reqString(e.user, 'mfa.email.user');
    out.email = {
      host: reqString(e.host, 'mfa.email.host'),
      port: int(e.port, 'mfa.email.port', 993, 1, 65535),
      tls: true,
      user,
      password: reqString(e.password, 'mfa.email.password'),
      mailbox: e.mailbox === undefined ? 'INBOX' : reqString(e.mailbox, 'mfa.email.mailbox'),
      from: reqString(e.from, 'mfa.email.from'),
      codePattern: codePattern(e.codePattern, 'mfa.email.codePattern'),
      maxAgeSec: int(e.maxAgeSec, 'mfa.email.maxAgeSec', 300, 10, 86400),
    };
    return out;
  }
  if (method === 'sms') {
    const s = mfa.sms ?? {};
    out.sms = {
      signingKey: secretText(s.signingKey, 'mfa.sms.signingKey', 8192),
      sender: reqString(s.sender, 'mfa.sms.sender'),
      codePattern: codePattern(s.codePattern, 'mfa.sms.codePattern'),
      maxSkewSec: int(s.maxSkewSec, 'mfa.sms.maxSkewSec', 300, 10, 86400),
      codeTtlSec: int(s.codeTtlSec, 'mfa.sms.codeTtlSec', 120, 10, 3600),
    };
    return out;
  }
  const p = mfa.push ?? {};
  out.push = {
    mcp: reqString(p.mcp, 'mfa.push.mcp'),
    app: reqString(p.app, 'mfa.push.app'),
    textPattern: reqString(p.textPattern, 'mfa.push.textPattern'),
    timeoutSec: int(p.timeoutSec, 'mfa.push.timeoutSec', 90, 5, 600),
    clockSkewSec: int(p.clockSkewSec, 'mfa.push.clockSkewSec', 60, 0, 600),
  };
  // titolo del bottone da premere: esatto, mai il primo che capita
  if (p.approveAction !== undefined) out.push.approveAction = secretText(p.approveAction, 'mfa.push.approveAction', 200);
  return out;
}

export function normalizeSecret(name, def = {}) {
  const out = normalizeBase(name, def);
  // il secondo fattore è un campo facoltativo di qualunque tipo di segreto: assente = invariato,
  // null = rimosso (`yano vault mfa <servizio> --clear`)
  if (def.mfa === null) return out;
  if (def.mfa !== undefined) out.mfa = normalizeMfa(def.mfa);
  return out;
}

function normalizeBase(name, def = {}) {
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
    // «full»: l'agente amministra tutto il server (sudo pieno); le operazioni delicate restano all'utente
    if (def.management === 'full') {
      if (!out.deploy) throw new YError('BAD_REQUEST', 'full management needs a deploy profile');
      out.management = 'full';
    }
    if (def.mounts?.length) out.mounts = def.mounts.map(normalizeMount);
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
  // disco di rete (storage box): lo monta `yano server mount`, gli agenti non lo usano mai
  if (kind === 'storage') {
    const share = reqString(def.share, 'share');
    if (!SHARE_RE.test(share)) throw new YError('BAD_REQUEST', 'share must look like //host/folder');
    const user = reqString(def.user, 'utente');
    if (/[\s,=]/.test(user)) throw new YError('BAD_REQUEST', 'storage user: no spaces, commas or =');
    const password = secretText(def.password, 'password', 512);
    if (/[\r\n]/.test(password)) throw new YError('BAD_REQUEST', 'storage password: one line only');
    return { kind: 'storage', share, user, password };
  }
  if (kind === 'api') return normalizeApi(def);
  if (kind === 'db') return normalizeDb(def);
  if (kind === 'generic') return normalizeGeneric(def);
  if (kind === 'totp') {
    // il seed vive solo qui, cifrato: validarlo all'ingresso evita codici sbagliati al login
    const seed = String(secretText(def.seed, 'seed')).trim();
    seedBytes(seed); // base32 e lunghezza minima, prima di salvare
    const algorithm = String(def.algorithm ?? 'SHA1').toUpperCase();
    if (!['SHA1', 'SHA256', 'SHA512'].includes(algorithm)) throw new YError('BAD_REQUEST', 'algorithm deve essere SHA1, SHA256 o SHA512');
    const out = { kind: 'totp', seed, digits: int(def.digits, 'digits', 6, 6, 10), period: int(def.period, 'period', 30, 1, 3600), algorithm };
    if (def.issuer !== undefined) out.issuer = reqString(def.issuer, 'issuer');
    if (def.account !== undefined) out.account = reqString(def.account, 'account');
    return out;
  }
  throw new YError('BAD_REQUEST', 'kind deve essere ssh, web, api, db, storage, generic o totp');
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
  } else if (s.kind === 'web') {
    out.push([name, s.password]);
  } else if (s.kind === 'api') {
    out.push([name, s.key]);
  } else if (s.kind === 'db' || s.kind === 'storage') {
    out.push([name, s.password]);
  } else if (s.kind === 'generic') {
    out.push([name, s.value]);
  } else if (s.kind === 'totp') {
    out.push([name, s.seed]);
  }
  // credenziali del secondo fattore: password IMAP e chiave di firma del gateway SMS
  if (s.mfa?.email?.password) out.push([name, s.mfa.email.password]);
  if (s.mfa?.sms?.signingKey) out.push([name, s.mfa.sms.signingKey]);
  return out.filter(([, v]) => typeof v === 'string' && v.length > 0);
}

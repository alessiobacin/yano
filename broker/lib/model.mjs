import { YError } from './errors.mjs';

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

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
    throw new YError('BAD_REQUEST', 'nome non valido: usa [a-z0-9._-], max 64');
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
  } else {
    out.push([name, s.password]);
  }
  return out.filter(([, v]) => typeof v === 'string' && v.length > 0);
}

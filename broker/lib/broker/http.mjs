// Richiesta HTTP fatta dal broker: l'agente sceglie metodo e percorso relativo, mai l'host,
// mai l'autenticazione. Nessun redirect seguito, risposta redatta e troncata.
import http from 'node:http';
import https from 'node:https';
import { YError } from '../errors.mjs';
import { assertAllowedTarget } from './net.mjs';
import { redactBuffer } from '../redact.mjs';

const MAX_RESPONSE = 1024 * 1024;
const MAX_BODY = 320 * 1024;
const TEXT_TYPE = [/^text\//i, /^application\/(json|xml|x-www-form-urlencoded)/i];
const HEADER_OK = /^(accept|content-type|user-agent|x-request-id|idempotency-key|x-[a-z0-9-]+)$/i;

const MAX_DECODE = 10;

function decodePath(path) {
  // L'URL decodifica prima di normalizzare: si guarda il percorso come lo vedrà l'upstream.
  // Si decodifica fino al punto fisso; oltre il limite si rifiuta (non si sa cosa arriverebbe).
  let s = path;
  for (let i = 0; i <= MAX_DECODE; i++) {
    let next;
    try {
      next = decodeURIComponent(s);
    } catch {
      throw new YError('BAD_REQUEST', 'path non valido: codifica');
    }
    if (next === s) return s;
    s = next;
  }
  throw new YError('PATH_NOT_ALLOWED', 'percorso non valido: codifica annidata');
}

export function validatePath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) throw new YError('BAD_REQUEST', 'path deve iniziare con /');
  if (path.length > 2048) throw new YError('BAD_REQUEST', 'path troppo lungo');
  const decoded = decodePath(path);
  // .. e // (anche percent-encoded) cambierebbero la destinazione rispetto all'elenco ammesso
  if (decoded.includes('..') || decoded.includes('//') || decoded.includes('\\') || decoded.includes('@')) {
    throw new YError('PATH_NOT_ALLOWED', `percorso non valido: ${path}`);
  }
  if (!decoded.startsWith('/') || /^[a-z]+:/i.test(decoded)) throw new YError('BAD_REQUEST', 'path deve essere relativo all origine fissa');
  return decoded;
}

/** Percorsi ammessi: uguaglianza, oppure prefisso se l'ultima voce finisce con `*`. */
export function pathAllowed(allowed, path) {
  const clean = path.split('?')[0];
  return allowed.some((a) => (a.endsWith('*') ? clean.startsWith(a.slice(0, -1)) : clean === a));
}

function validateMethod(value) {
  const method = String(value ?? 'GET').toUpperCase();
  if (!/^[A-Z]+$/.test(method)) throw new YError('BAD_REQUEST', 'metodo non valido');
  return method;
}

function validateQuery(query, secret) {
  if (query === undefined) return {};
  if (!query || typeof query !== 'object' || Array.isArray(query)) throw new YError('BAD_REQUEST', 'query deve essere un oggetto di stringhe');
  const out = {};
  for (const [k, v] of Object.entries(query)) {
    if (typeof v !== 'string') throw new YError('BAD_REQUEST', `query.${k} deve essere una stringa`);
    if (secret.auth.type === 'query' && k === secret.auth.name) throw new YError('BAD_REQUEST', 'query non può contenere il parametro di autenticazione');
    out[k] = v;
  }
  return out;
}

function validateHeaders(headers, secret) {
  if (headers === undefined) return {};
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) throw new YError('BAD_REQUEST', 'headers deve essere un oggetto');
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string' || /[\r\n]/.test(value)) throw new YError('BAD_REQUEST', `header non valido: ${name}`);
    if (!HEADER_OK.test(name)) throw new YError('BAD_REQUEST', `header non permesso: ${name}`);
    if (secret.auth.type === 'header' && name.toLowerCase() === secret.auth.name.toLowerCase()) {
      throw new YError('BAD_REQUEST', `header non permesso: ${name} è l autenticazione del segreto`);
    }
    out[name] = value;
  }
  return out;
}

function requestOnce({ url, method, headers, body, timeoutMs }) {
  const lib = url.startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(url, { method, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      let size = 0;
      let truncated = false;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks), truncated });
      };
      res.on('data', (c) => {
        if (size + c.length > MAX_RESPONSE) {
          chunks.push(c.subarray(0, Math.max(0, MAX_RESPONSE - size)));
          size = MAX_RESPONSE;
          truncated = true;
          res.destroy();
          return;
        }
        chunks.push(c);
        size += c.length;
      });
      res.on('end', done);
      res.on('close', done);
      res.on('error', done);
    });
    req.on('timeout', () => req.destroy(new YError('TIMEOUT', `l upstream non ha risposto entro ${timeoutMs} ms`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function readBody(body) {
  if (body.bodyBase64 !== undefined) {
    if (typeof body.bodyBase64 !== 'string') throw new YError('BAD_REQUEST', 'bodyBase64 deve essere una stringa');
    return Buffer.from(body.bodyBase64, 'base64');
  }
  if (body.body === undefined) return null;
  if (typeof body.body !== 'string') throw new YError('BAD_REQUEST', 'body deve essere una stringa');
  return Buffer.from(body.body, 'utf8');
}

function textual(contentType = '') {
  return TEXT_TYPE.some((re) => re.test(contentType));
}

function cleanHeaders(headers, redact) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const value = Array.isArray(v) ? v.join(', ') : String(v);
    out[k] = redact(value);
  }
  return out;
}

/** Esegue la richiesta. `redact` è il redattore del broker. */
export async function callHttp({ secret, body = {}, redact = (s) => s, values = [], lookup }) {
  if (secret.kind !== 'api') throw new YError('BAD_REQUEST', 'il segreto non è di tipo api');
  if (!secret.origin) throw new YError('USAGE_UNDECLARED', 'il segreto non ha un origine dichiarata');
  const method = validateMethod(body.method);
  if (!secret.allow.methods.includes(method)) throw new YError('METHOD_NOT_ALLOWED', `${method} non è ammesso per questo segreto`);
  const path = validatePath(body.path);
  if (!pathAllowed(secret.allow.paths, path)) throw new YError('PATH_NOT_ALLOWED', `percorso non ammesso: ${path}`);
  const query = validateQuery(body.query, secret);
  const headers = validateHeaders(body.headers, secret);
  const payload = readBody(body);
  if (payload && payload.length > MAX_BODY) throw new YError('BAD_REQUEST', 'body troppo grande');
  const timeoutMs = body.timeoutMs === undefined ? 30000 : Number(body.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) throw new YError('BAD_REQUEST', 'timeoutMs deve essere tra 1000 e 60000');

  await assertAllowedTarget(secret.origin, { allowPrivate: secret.allowPrivate, lookup });

  const url = new URL(secret.origin + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const allHeaders = { ...headers };
  if (secret.auth.type === 'header') {
    allHeaders[secret.auth.name] = secret.auth.scheme ? `${secret.auth.scheme} ${secret.key}` : secret.key;
  } else {
    url.searchParams.set(secret.auth.name, secret.key);
  }
  if (payload && !Object.keys(allHeaders).some((h) => h.toLowerCase() === 'content-length')) {
    allHeaders['content-length'] = String(payload.length);
  }

  const res = await requestOnce({ url: url.toString(), method, headers: allHeaders, body: payload, timeoutMs });
  const outHeaders = cleanHeaders(res.headers, redact);
  const type = String(res.headers['content-type'] ?? '');
  const out = { status: res.status, headers: outHeaders, truncated: res.truncated };
  if (textual(type)) out.body = redact(res.buf.toString('utf8'));
  else {
    const safe = redactBuffer(values, res.buf);
    out.bodyBase64 = safe.toString('base64');
    out.bodyBytes = safe.length;
  }
  return out;
}

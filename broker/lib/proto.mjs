import { YError } from './errors.mjs';

export const MAX_BODY = 64 * 1024;

export function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

export function sendError(res, err) {
  const e = err instanceof YError ? err : new YError('INTERNAL', err?.message || String(err));
  if (res.headersSent) {
    res.end();
    return;
  }
  json(res, e.status, { error: { code: e.code, message: e.message, ...(e.details ?? {}) } });
}

export function bearer(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer (.+)$/.exec(h);
  return m ? m[1].trim() : '';
}

export async function readRaw(req, limit = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new YError('BAD_REQUEST', 'body troppo grande');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req, limit = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new YError('BAD_REQUEST', 'body troppo grande');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('non oggetto');
    return v;
  } catch {
    throw new YError('BAD_REQUEST', 'JSON non valido');
  }
}

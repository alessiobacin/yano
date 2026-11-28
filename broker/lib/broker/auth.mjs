import { createHash, timingSafeEqual } from 'node:crypto';
import { YError } from '../errors.mjs';

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/** Identità del client dal solo token: il body non può dichiararla. */
export function identify(vault, token) {
  if (!token || typeof token !== 'string') return null;
  const got = Buffer.from(hashToken(token));
  for (const [client, rec] of Object.entries(vault.tokens ?? {})) {
    const want = Buffer.from(String(rec.hash ?? ''));
    if (want.length === got.length && timingSafeEqual(want, got)) {
      // allow assente = tutti i segreti; allow: [] = nessuno (un elenco vuoto non deve diventare wildcard)
      return { client, allow: Array.isArray(rec.allow) ? rec.allow : ['*'] };
    }
  }
  return null;
}

export function requireClient(vault, token) {
  const id = identify(vault, token);
  if (!id) throw new YError('UNAUTHORIZED', 'token assente o non valido');
  return id;
}

export function scopedSecret(vault, id, name) {
  if (typeof name !== 'string' || !name) throw new YError('BAD_REQUEST', 'campo mancante: secret');
  if (!id.allow.includes('*') && !id.allow.includes(name)) {
    throw new YError('FORBIDDEN', `segreto non autorizzato per ${id.client}`);
  }
  const secret = vault.secrets?.[name];
  if (!secret) throw new YError('NOT_FOUND', `segreto "${name}" non registrato`);
  return secret;
}

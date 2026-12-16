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

/**
 * Lo stesso controllo per i metadati e per l'uso: un segreto `mcp.agentOnly` si apre solo
 * con l'host o con il grant esplicito di un ruolo (`agentAllow`). Tutto il resto è
 * fail-closed, comprese le identità legacy senza `kind` e i token team con il nome esatto.
 */
export function canUse(id, name, secret) {
  if (secret?.mcp?.agentOnly) {
    if (id.kind === 'host') return true;
    return id.kind === 'agent' && (id.agentAllow ?? []).includes(name);
  }
  return id.allow.includes('*') || id.allow.includes(name);
}

export function scopedSecret(vault, id, name) {
  if (typeof name !== 'string' || !name) throw new YError('BAD_REQUEST', 'campo mancante: secret');
  const secret = vault.secrets?.[name];
  if (!secret) {
    if (!canUse(id, name, null)) throw new YError('FORBIDDEN', `segreto non autorizzato per ${id.client}`);
    throw new YError('NOT_FOUND', `segreto "${name}" non registrato`);
  }
  if (!canUse(id, name, secret)) throw new YError('FORBIDDEN', `segreto non autorizzato per ${id.client}`);
  return secret;
}

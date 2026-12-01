import { createHash } from 'node:crypto';
import { YError } from '../errors.mjs';

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

// L'identità la dà solo `authenticate` (policy, coppia team/agente) in `policy.mjs`: qui si
// controlla che il segreto richiesto sia tra quelli concessi a quell'identità.
export function scopedSecret(vault, id, name) {
  if (typeof name !== 'string' || !name) throw new YError('BAD_REQUEST', 'campo mancante: secret');
  if (!id.allow.includes('*') && !id.allow.includes(name)) {
    throw new YError('FORBIDDEN', `segreto non autorizzato per ${id.client}`);
  }
  const secret = vault.secrets?.[name];
  if (!secret) throw new YError('NOT_FOUND', `segreto "${name}" non registrato`);
  return secret;
}

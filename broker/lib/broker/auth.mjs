import { createHash } from 'node:crypto';
import { YError } from '../errors.mjs';

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Un segreto `mcp.agentOnly` è riservato al singolo agente: lo apre l'host (amministrazione)
 * oppure la coppia team/agente con il grant esplicito del nome. Mai un wildcard dell'orchestratore
 * né un'identità legacy.
 */
export function canUse(id, name, secret) {
  // la chiave di un disco serve solo a yano per montarlo: mai a un agente, nemmeno con "*"
  if (secret?.kind === 'storage') return id.kind === 'host';
  if (secret?.mcp?.agentOnly) {
    if (id.kind === 'host') return true;
    return id.kind === 'agent' && (id.allow ?? []).includes(name);
  }
  return (id.allow ?? []).includes('*') || (id.allow ?? []).includes(name);
}

// L'identità la dà solo `authenticate` (policy, coppia team/agente) in `policy.mjs`: qui si
// controlla che il segreto richiesto sia tra quelli concessi a quell'identità.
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

// Token di un agente per i test del broker: la policy e gli hash stanno nella cartella di controllo,
// come in produzione (`~/.yano/broker`). I token dentro `vault.enc` non autenticano più nessuno.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashToken } from '../../lib/broker/auth.mjs';
import { savePolicy } from '../../lib/broker/policy.mjs';

/**
 * @param home cartella di controllo (quella passata come `controlDir`/`home` al broker)
 * @param agents { 'team/agente': { secrets, web, token } }
 */
export function setupAgents(home, agents) {
  mkdirSync(home, { recursive: true });
  const policy = { agents: {} };
  const tokens = { version: 2, agents: {} };
  for (const [key, { secrets = [], web = false, token }] of Object.entries(agents)) {
    policy.agents[key] = { secrets, web };
    tokens.agents[key] = { hash: hashToken(token), createdAt: new Date().toISOString() };
  }
  savePolicy(home, policy);
  writeFileSync(join(home, 'tokens.json'), JSON.stringify(tokens, null, 2) + '\n', { mode: 0o600 });
}

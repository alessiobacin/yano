// Playbook di sicurezza del broker: quale **agente** (coppia team/agente) può usare quale segreto.
// Solo nomi, mai valori. Applicato dal codice a ogni richiesta: una coppia assente non ha permessi.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { YError } from '../errors.mjs';

const TEAM_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SECRET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/; // v13: maiuscole ammesse
// v27: il permesso è della coppia. La forma senza "/" è l'errore più probabile: messaggio esplicito.
const AGENT_KEY_RE = /^[a-z0-9][a-z0-9-]{0,31}\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const AGENT_KEY_HINT = "il permesso è dell'agente: usa <team>/<agente>";

export const policyFile = (home) => join(home, 'policy.json');
export const tokensFile = (home) => join(home, 'tokens.json');
export const agentTokensFile = (home) => join(home, 'agent-tokens.json');

const empty = () => ({ version: 2, default: 'deny', agents: {}, legacy: {} });

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback; // file rotto: nessun permesso, mai un permesso implicito
  }
}

function writeJson(file, value) {
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  chmodSync(`${file}.tmp`, 0o600);
  renameSync(`${file}.tmp`, file);
}

export const isAgentKey = (key) => AGENT_KEY_RE.test(String(key ?? ''));

function agentKeyName(key) {
  if (!isAgentKey(key)) throw new YError('BAD_REQUEST', AGENT_KEY_HINT);
  return String(key);
}

export const agentOfTeam = (key) => String(key).split('/')[0];

function teamName(team) {
  if (!TEAM_RE.test(String(team ?? ''))) throw new YError('BAD_REQUEST', `nome del team non valido: ${team}`);
  return team;
}

function secretNames(list) {
  if (!Array.isArray(list)) throw new YError('BAD_REQUEST', 'secrets deve essere un elenco di nomi');
  if (list.includes('*')) return ['*']; // "*" da solo: gli altri nomi sarebbero superflui
  const names = [...new Set(list.map((n) => String(n)))];
  for (const name of names) {
    if (!SECRET_RE.test(name)) throw new YError('BAD_REQUEST', `nome del segreto non valido: ${name}`);
  }
  return names;
}

/**
 * Normalizza e controlla una policy. `default` è sempre deny: non esiste "tutti possono".
 * I `teams` v1 finiscono in `legacy`: restano nel file, non producono permessi.
 */
export function validatePolicy(input = {}) {
  if (input.default !== undefined && input.default !== 'deny') {
    throw new YError('BAD_REQUEST', 'default deve essere "deny": i permessi si concedono per agente');
  }
  const agents = {};
  for (const [key, rules] of Object.entries(input.agents ?? {})) {
    agentKeyName(key);
    const web = rules?.web ?? false;
    if (typeof web !== 'boolean') throw new YError('BAD_REQUEST', `web di ${key} deve essere true o false`);
    agents[key] = { secrets: secretNames(rules?.secrets ?? []), web };
  }
  const legacy = {};
  for (const [team, rules] of Object.entries(input.legacy ?? input.teams ?? {})) {
    teamName(team);
    legacy[team] = { secrets: secretNames(rules?.secrets ?? []), web: rules?.web === true };
  }
  return { version: 2, default: 'deny', agents, legacy };
}

export function loadPolicy(home) {
  return validatePolicy(readJson(policyFile(home), empty()));
}

export function savePolicy(home, policy) {
  const { version, agents, legacy } = validatePolicy(policy);
  // il legacy si conserva tal quale: nessun dato dell'utente viene distrutto
  writeJson(policyFile(home), { version, default: 'deny', agents, ...(Object.keys(legacy).length ? { teams: legacy } : {}) });
  return { version, default: 'deny', agents, legacy };
}

/** Le righe da mostrare all'utente: un permesso per team non è più applicato. */
export const legacyWarnings = (policy) =>
  Object.keys(policy?.legacy ?? {}).map((team) => `permesso per team ${team} non applicato: rifallo su ${team}/<agente>`);

export function grant(home, key, secrets) {
  const policy = loadPolicy(home);
  const agent = agentKeyName(key);
  const rules = (policy.agents[agent] ??= { secrets: [], web: false });
  rules.secrets = secretNames([...rules.secrets, ...secrets]);
  return savePolicy(home, policy);
}

export function revoke(home, key, secrets) {
  const policy = loadPolicy(home);
  const rules = policy.agents[agentKeyName(key)];
  if (!rules) return policy;
  rules.secrets = secrets.includes('*') ? [] : rules.secrets.filter((s) => s !== '*' && !secrets.includes(s));
  return savePolicy(home, policy);
}

export function setWeb(home, key, allowed) {
  const policy = loadPolicy(home);
  const rules = (policy.agents[agentKeyName(key)] ??= { secrets: [], web: false });
  rules.web = !!allowed;
  return savePolicy(home, policy);
}

// --- Token: il broker vede solo gli hash, yano tiene il valore per l'agente ---

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

function readTokens(home) {
  const data = readJson(tokensFile(home), {});
  // I token v1 per team (`teams`) non autenticano più: nessuna identità team:<nome>.
  return { version: 2, agents: data.agents ?? {}, host: data.host ?? null };
}

/** Nuovo token per l'agente (sostituisce il precedente): mostrato una volta, hash nel broker. */
export function addAgentToken(home, key) {
  const agent = agentKeyName(key);
  const tokens = readTokens(home);
  const token = randomBytes(24).toString('base64url');
  tokens.agents[agent] = { hash: hashToken(token), createdAt: new Date().toISOString() };
  writeJson(tokensFile(home), tokens);
  const plain = readJson(agentTokensFile(home), {});
  plain[agent] = token;
  writeJson(agentTokensFile(home), plain);
  return { token };
}

export function removeAgentToken(home, key) {
  const tokens = readTokens(home);
  delete tokens.agents[key];
  writeJson(tokensFile(home), tokens);
  const plain = readJson(agentTokensFile(home), {});
  delete plain[key];
  writeJson(agentTokensFile(home), plain);
}

/** Token dei processi yano sul Mac: serve a health e alle diagnosi, non entra nei container. */
export function addHostToken(home, { rotate = false } = {}) {
  const tokens = readTokens(home);
  if (tokens.host?.hash && !rotate) {
    const plain = readJson(agentTokensFile(home), {});
    if (plain.__host) return { token: plain.__host };
    // hash senza valore leggibile: si può solo rifare il token
  }
  const token = randomBytes(24).toString('base64url');
  tokens.host = { hash: hashToken(token), createdAt: new Date().toISOString() };
  writeJson(tokensFile(home), tokens);
  const plain = readJson(agentTokensFile(home), {});
  plain.__host = token;
  writeJson(agentTokensFile(home), plain);
  return { token };
}

export function agentToken(home, key) {
  return readJson(agentTokensFile(home), {})[key] ?? null;
}

function matches(hash, token) {
  const got = Buffer.from(hashToken(token));
  const want = Buffer.from(String(hash ?? ''));
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * Identità dal solo token: `host` oppure `agent:<team>/<agente>` con i permessi della policy.
 * Token ignoto o coppia non (più) nella policy: null, cioè niente.
 */
export function authenticate({ home, token }) {
  if (!token || typeof token !== 'string') return null;
  const tokens = readTokens(home);
  if (tokens.host && matches(tokens.host.hash, token)) {
    return { client: 'host', kind: 'host', team: null, agent: null, allow: ['*'], web: true };
  }
  for (const [key, rec] of Object.entries(tokens.agents)) {
    if (!matches(rec.hash, token)) continue;
    const rules = loadPolicy(home).agents[key];
    if (!rules) return null; // coppia senza regole: negato tutto
    return { client: `agent:${key}`, kind: 'agent', team: agentOfTeam(key), agent: key, allow: rules.secrets, web: rules.web === true };
  }
  return null;
}

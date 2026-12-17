// Playbook di sicurezza del broker: quale team può usare quale segreto. Solo nomi, mai valori.
// Applicato dal codice a ogni richiesta: un team assente è un team senza permessi.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { YError } from '../errors.mjs';

const TEAM_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const AGENT_RE = /^[a-z0-9][a-z0-9-]{0,31}\/[a-z0-9][a-z0-9-]{0,31}$/;
const SECRET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/; // v13: maiuscole ammesse

export const policyFile = (home) => join(home, 'policy.json');
export const tokensFile = (home) => join(home, 'tokens.json');
export const agentTokensFile = (home) => join(home, 'agent-tokens.json');

const empty = () => ({ version: 1, default: 'deny', teams: {} });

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

function agentName(agent) {
  if (!AGENT_RE.test(String(agent ?? ''))) throw new YError('BAD_REQUEST', `nome dell agente non valido: ${agent} (serve team/ruolo)`);
  return agent;
}

/** Ruoli autorizzati (`team/ruolo`): stessi nomi di segreto dei team, nessun web. */
function agentRules(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new YError('BAD_REQUEST', 'agents deve essere un oggetto');
  const out = {};
  for (const [agent, rules] of Object.entries(input)) {
    agentName(agent);
    out[agent] = { secrets: secretNames(rules?.secrets ?? []) };
  }
  return out;
}

/** Normalizza l'identità `orchestrator`: permessi propri, `web` sempre false. */
function orchestratorRules(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new YError('BAD_REQUEST', 'orchestrator deve essere un oggetto');
  return { secrets: secretNames(input.secrets ?? []), web: false };
}

/** Normalizza e controlla una policy. `default` è sempre deny: non esiste "tutti possono". */
export function validatePolicy(input = {}) {
  if (input.default !== undefined && input.default !== 'deny') {
    throw new YError('BAD_REQUEST', 'default deve essere "deny": i permessi si concedono per team');
  }
  const teams = {};
  for (const [team, rules] of Object.entries(input.teams ?? {})) {
    teamName(team);
    const web = rules?.web ?? false;
    if (typeof web !== 'boolean') throw new YError('BAD_REQUEST', `web del team ${team} deve essere true o false`);
    teams[team] = { secrets: secretNames(rules?.secrets ?? []), web };
  }
  const out = { version: 1, default: 'deny', teams };
  // assente = com'era: nessuna chiave in più nel file
  if (input.orchestrator !== undefined) out.orchestrator = orchestratorRules(input.orchestrator);
  if (input.agents !== undefined) out.agents = agentRules(input.agents);
  return out;
}

export function loadPolicy(home) {
  return validatePolicy(readJson(policyFile(home), empty()));
}

export function savePolicy(home, policy) {
  const normalized = validatePolicy(policy);
  writeJson(policyFile(home), normalized);
  return normalized;
}

/** `reserved` sono i nomi `mcp.agentOnly`: non vanno mai ai team, nemmeno se già presenti. */
export function grant(home, team, secrets, reserved = []) {
  const policy = loadPolicy(home);
  const rules = (policy.teams[team] ??= { secrets: [], web: false });
  rules.secrets = secretNames([...rules.secrets.filter((s) => !reserved.includes(s)), ...secrets.filter((s) => !reserved.includes(s))]);
  return savePolicy(home, policy);
}

export function revoke(home, team, secrets) {
  const policy = loadPolicy(home);
  const rules = policy.teams[team];
  if (!rules) return policy;
  rules.secrets = secrets.includes('*') ? [] : rules.secrets.filter((s) => s !== '*' && !secrets.includes(s));
  return savePolicy(home, policy);
}

export function grantOrchestrator(home, secrets) {
  const policy = loadPolicy(home);
  const rules = policy.orchestrator ?? { secrets: [], web: false };
  policy.orchestrator = { ...rules, secrets: secretNames([...rules.secrets, ...secrets]) };
  return savePolicy(home, policy);
}

export function revokeOrchestrator(home, secrets) {
  const policy = loadPolicy(home);
  if (!policy.orchestrator) return policy;
  const left = secrets.includes('*') ? [] : policy.orchestrator.secrets.filter((s) => s !== '*' && !secrets.includes(s));
  policy.orchestrator = { ...policy.orchestrator, secrets: left };
  return savePolicy(home, policy);
}

export function setWeb(home, team, allowed) {
  const policy = loadPolicy(home);
  const rules = (policy.teams[team] ??= { secrets: [], web: false });
  rules.web = !!allowed;
  return savePolicy(home, policy);
}

// --- Permessi per singolo ruolo: il team da solo non apre un segreto agentOnly ---

export function grantAgent(home, agent, secrets) {
  const policy = loadPolicy(home);
  const rules = policy.agents ?? (policy.agents = {});
  const rec = (rules[agent] ??= { secrets: [] });
  rec.secrets = secretNames([...rec.secrets, ...secrets]);
  return savePolicy(home, policy);
}

export function revokeAgent(home, agent, secrets) {
  const policy = loadPolicy(home);
  const rules = policy.agents?.[agent];
  if (!rules) return policy;
  rules.secrets = secrets.includes('*') ? [] : rules.secrets.filter((s) => s !== '*' && !secrets.includes(s));
  return savePolicy(home, policy);
}

// --- Token: il broker vede solo gli hash, yano tiene il valore per il container ---

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

function readTokens(home) {
  const data = readJson(tokensFile(home), {});
  return { version: 1, teams: data.teams ?? {}, host: data.host ?? null, orchestrator: data.orchestrator ?? null, agents: data.agents ?? {} };
}

/** Token del ruolo (es. `dev/backend`): hash nel broker, valore in chiaro accanto come per i team. */
export function addAgentToken(home, agent) {
  agentName(agent);
  const tokens = readTokens(home);
  const token = randomBytes(24).toString('base64url');
  tokens.agents[agent] = { hash: hashToken(token), createdAt: new Date().toISOString() };
  writeJson(tokensFile(home), tokens);
  const plain = readJson(agentTokensFile(home), {});
  plain[agent] = token;
  writeJson(agentTokensFile(home), plain);
  return { token };
}

/** Nuovo token per il team (sostituisce il precedente): mostrato una volta, hash nel broker. */
export function addTeamToken(home, team) {
  teamName(team);
  const tokens = readTokens(home);
  const token = randomBytes(24).toString('base64url');
  tokens.teams[team] = { hash: hashToken(token), createdAt: new Date().toISOString() };
  writeJson(tokensFile(home), tokens);
  const plain = readJson(agentTokensFile(home), {});
  plain[team] = token;
  writeJson(agentTokensFile(home), plain);
  return { token };
}

export function removeTeamToken(home, team) {
  const tokens = readTokens(home);
  delete tokens.teams[team];
  writeJson(tokensFile(home), tokens);
  const plain = readJson(agentTokensFile(home), {});
  delete plain[team];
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

export function agentToken(home, team) {
  return readJson(agentTokensFile(home), {})[team] ?? null;
}

/** Token dell'identità `orchestrator`: hash nel broker, valore in chiaro in agent-tokens (`__orchestrator`). */
export function addOrchestratorToken(home) {
  const tokens = readTokens(home);
  const token = randomBytes(24).toString('base64url');
  tokens.orchestrator = { hash: hashToken(token), createdAt: new Date().toISOString() };
  writeJson(tokensFile(home), tokens);
  const plain = readJson(agentTokensFile(home), {});
  plain.__orchestrator = token;
  writeJson(agentTokensFile(home), plain);
  return { token };
}

export function orchestratorToken(home) {
  return readJson(agentTokensFile(home), {}).__orchestrator ?? null;
}

function matches(hash, token) {
  const got = Buffer.from(hashToken(token));
  const want = Buffer.from(String(hash ?? ''));
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * Identità dal solo token: `host` oppure `team:<nome>` con i permessi della policy.
 * Token ignoto o team non (più) nella policy: null, cioè niente.
 */
export function authenticate({ home, token }) {
  if (!token || typeof token !== 'string') return null;
  const tokens = readTokens(home);
  const policy = loadPolicy(home);
  if (tokens.host && matches(tokens.host.hash, token)) return { client: 'host', kind: 'host', team: null, allow: ['*'], web: true };
  // L'orchestratore ha permessi propri: senza voce nella policy vale niente, e il web è sempre negato.
  if (tokens.orchestrator && matches(tokens.orchestrator.hash, token)) {
    const rules = policy.orchestrator;
    return { client: 'orchestrator', kind: 'orchestrator', team: null, allow: rules?.secrets ?? [], web: false };
  }
  // Ruolo di un team: i permessi ordinari del team più i grant espliciti del ruolo.
  for (const [agent, rec] of Object.entries(tokens.agents)) {
    if (!matches(rec.hash, token)) continue;
    // i permessi ordinari del team si uniscono, ma per `agentOnly` conta solo `agentAllow`
    const rules = policy.agents?.[agent] ?? { secrets: [] };
    const team = agent.split('/')[0];
    const teamRules = policy.teams[team];
    const union = teamRules?.secrets.includes('*') ? ['*'] : [...new Set([...(teamRules?.secrets ?? []), ...rules.secrets])];
    return { kind: 'agent', client: `agent:${agent}`, team, agent, allow: union, agentAllow: rules.secrets, web: teamRules?.web === true };
  }
  for (const [team, rec] of Object.entries(tokens.teams)) {
    if (!matches(rec.hash, token)) continue;
    const rules = policy.teams[team];
    if (!rules) return null; // team senza regole: negato tutto
    return { client: `team:${team}`, kind: 'team', team, allow: rules.secrets, web: rules.web === true };
  }
  return null;
}

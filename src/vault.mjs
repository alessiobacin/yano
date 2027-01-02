// Glue fra yano e il broker dei segreti: file di controllo, token dei container, avvio e stop.
// I valori dei segreti non passano mai da qui: li legge solo il broker, sul Mac.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HOME, ROOT, listTeams, readJson, writeJson } from "./config.mjs";
import { REV, sameRev, shortRev } from "./rev.mjs";
import * as envFile from "./env.mjs";
import { get as envGet } from "./env.mjs";
import { emptyVault, loadVault, vaultFile, writeVault } from "../broker/lib/vault.mjs";
import { normalizeSecret } from "../broker/lib/model.mjs";
import { assertAllowedTarget } from "../broker/lib/broker/net.mjs";
import { readAudit } from "../broker/lib/audit.mjs";
import {
  addAgentToken, addHostToken, addOrchestratorToken, agentOfTeam, agentToken, authenticate, grant as policyGrant, grantOrchestrator, legacyWarnings,
  loadPolicy, orchestratorToken, removeAgentToken, revoke, revokeOrchestrator, savePolicy, setWeb,
} from "../broker/lib/broker/policy.mjs";
import { recordApproval as record } from "../broker/lib/broker/approvals.mjs";

export const dir = path.join(HOME, "broker"); // policy, token, approvazioni: solo il Mac
export const home = path.join(HOME, "secrets"); // cassaforte e registro del broker
export const keyFile = path.join(dir, "vault.key");
export const pidFile = path.join(HOME, "run", "vault.json");
export const logFile = path.join(HOME, "vault.log");
export const PORT = Number(process.env.YANO_VAULT_PORT || 3200);
export const url = () => `http://127.0.0.1:${PORT}`;
export const urlForContainer = () => `http://host.docker.internal:${PORT}`;

export { loadPolicy, savePolicy, revoke, setWeb, addAgentToken, removeAgentToken, addHostToken, agentToken, authenticate, legacyWarnings, addOrchestratorToken, orchestratorToken, grantOrchestrator, revokeOrchestrator };

// `*` non comprende i segreti `mcp.agentOnly`: si concedono solo per nome, a una coppia.
export function grant(home, key, secrets) {
  const reserved = list().filter((s) => s.agentOnly).map((s) => s.name);
  if (secrets.includes("*") && reserved.length) {
    throw new Error(`secrets reserved to a single role (${reserved.join(", ")}) are not part of "*": grant them by name`);
  }
  return policyGrant(home, key, secrets);
}

export const initialized = () => fs.existsSync(vaultFile(home)) && fs.existsSync(keyFile);

/** Passphrase del servizio: dal file 0600, oppure dall'ambiente per prove e automazione. */
export function passphrase() {
  if (process.env.YANO_VAULT_PASSPHRASE) return process.env.YANO_VAULT_PASSPHRASE;
  if (!fs.existsSync(keyFile)) throw new Error("vault not initialized: yano vault init");
  return fs.readFileSync(keyFile, "utf8").trim();
}

// --- Cassaforte e segreti (solo amministrazione locale) ---

const load = (pass) => structuredClone(loadVault(home, pass));

export function init({ secret } = {}) {
  if (fs.existsSync(vaultFile(home))) throw new Error(`vault already exists: ${vaultFile(home)}`);
  const pass = secret ?? randomBytes(32).toString("base64");
  if (pass.length < 8) throw new Error("passphrase troppo corta (minimo 8 caratteri)");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeVault(home, pass, emptyVault());
  fs.writeFileSync(keyFile, `${pass}\n`, { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  if (!fs.existsSync(path.join(dir, "policy.json"))) savePolicy(dir, {});
  addHostToken(dir);
  return { vault: vaultFile(home), key: keyFile };
}


// Una variabile di .env può rimandare a un segreto (`vault:<nome>`): qui si legge, in memoria finché il file
// della cassaforte non cambia (aprirla costa). Solo i tipi con un valore unico.
let opened = { at: -1, secrets: {} };
envFile.readVaultWith((name) => {
  try {
    const at = fs.statSync(vaultFile(home)).mtimeMs;
    if (opened.at !== at) opened = { at, secrets: load(passphrase()).secrets };
    const s = opened.secrets[name];
    // Alcuni sono custoditi come intestazione intera ("Bearer …"): la parola la rimette chi la usa.
    return String((s?.kind === "generic" ? s.value : s?.kind === "api" ? s.key : "") ?? "").replace(/^Bearer\s+/i, "");
  } catch {
    return "";
  }
});
/** Collega una variabile a un segreto già custodito, senza copiarne il valore. */
export function linkEnv(name, secretName) {
  const s = secret(secretName);
  if (!s) throw new Error(`secret "${secretName}" not registered`);
  if (!["generic", "api"].includes(s.kind)) throw new Error(`${secretName} is ${s.kind}: only a generic or api secret has a single value`);
  envFile.set(name, `vault:${secretName}`);
}

/** Nomi, destinazioni, modo d'uso e agenti autorizzati: mai i valori. */
export function list() {
  const data = load(passphrase());
  const policy = loadPolicy(dir);
  return Object.entries(data.secrets).map(([name, s]) => ({
    name,
    kind: s.kind,
    target: targetOf(s),
    // un generic custodito senza modo d'uso non è usabile dagli agenti
    agents: s.kind !== 'storage' && (s.kind !== 'generic' || !!s.use),
    use: s.use ? { mode: s.use.mode, env: s.use.env, command: s.use.command } : null,
    agentOnly: !!s.mcp?.agentOnly,
    ...(s.management ? { management: s.management } : {}),
    // chi lo usa davvero: coppie <team>/<agente>, mai il team intero
    usedBy: Object.entries(policy.agents).filter(([, r]) => (r.secrets.includes('*') && !s.mcp?.agentOnly) || r.secrets.includes(name)).map(([key]) => key),
  }));
}

export function targetOf(s) {
  if (s.kind === 'ssh') return `${s.user}@${s.host}:${s.port}`;
  if (s.kind === 'web' || s.kind === 'api') return s.origin;
  if (s.kind === 'db') return `${s.engine}://${s.host}:${s.port}/${s.database}`;
  if (s.kind === 'storage') return s.share;
  return '(stored)';
}

// Fonde il patch con il segreto custodito (anche i campi annidati): è l'unico merge, usato sia
// per la validazione del candidato sia per il salvataggio.
function mergeSecret(old, patch) {
  if (old.kind === 'ssh') return { ...old, ...patch, auth: { ...old.auth, ...(patch.auth ?? {}) } };
  if (old.kind === 'web') return { ...old, ...patch, fields: { ...old.fields, ...(patch.fields ?? {}) } };
  if (old.kind === 'api') {
    // il patch parziale dell'MCP conserva i flag già dichiarati, come per auth e allow
    return { ...old, ...patch, auth: { ...old.auth, ...(patch.auth ?? {}) }, allow: { ...old.allow, ...(patch.allow ?? {}) }, rate: { ...old.rate, ...(patch.rate ?? {}) }, ...(patch.mcp !== undefined ? { mcp: { ...(old.mcp ?? {}), ...patch.mcp } } : {}) };
  }
  return { ...old, ...patch };
}

/**
 * L'origine di un segreto api deve essere contattabile: si controlla prima di salvarlo.
 * In modifica si valida il candidato completo, mai il solo patch.
 */
export async function checkApiTarget(name, def, existing) {
  const merged = existing ? mergeSecret(existing, def) : def;
  if (merged.kind !== 'api' || !merged.origin) return;
  const s = normalizeSecret(name, merged);
  await assertAllowedTarget(s.origin, { allowPrivate: s.allowPrivate });
}

/** Solo per i generic: dichiara come il programma usa il valore (resta dov'è). */
export function useSecret(name, use) {
  const s = secret(name);
  if (!s) throw new Error(`secret "${name}" not registered`);
  if (s.kind !== 'generic') throw new Error(`only a generic secret has a way of use: ${name} is ${s.kind}`);
  return editSecret(name, { use });
}

const sameSecret = (name, data) => {
  if (data.secrets[name]) throw new Error(`secret "${name}" already exists: change it with yano vault edit ${name}`);
};

/** Il segreto come è custodito: solo la CLI locale lo legge, il broker è l'unico altro a poterlo fare. */
export function secret(name) {
  return load(passphrase()).secrets[name];
}

/** Capacità di un server: chiede al broker, che è l'unico a poter usare le credenziali. */
export async function checkServer(name) {
  const tokens = fs.existsSync(path.join(dir, "agent-tokens.json")) ? readJson(path.join(dir, "agent-tokens.json")) : {};
  if (!tokens.__host) throw new Error("vault not initialized: yano vault init");
  let res;
  try {
    res = await fetch(`${url()}/v1/check`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.__host}`, "content-type": "application/json" },
      body: JSON.stringify({ secret: name }),
      signal: AbortSignal.timeout(130000),
    });
  } catch (e) {
    return { ok: false, code: "BROKER_DOWN", reason: "secrets broker not running — yano up", detail: e.message };
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) return { ok: false, code: body?.error?.code ?? `HTTP ${res.status}`, reason: body?.error?.message ?? `HTTP ${res.status}` };
  // ciò che serve al motore: pronto o no, con il motivo e lo stato di deploy
  return { ok: body.ok === true, code: body.ok ? "OK" : "NOT_READY", kind: body.kind, state: body.deploy?.state, reason: body.reason, body };
}

// Richieste del motore al broker, con l'identità dell'host.
async function asHost(route, body, timeoutMs) {
  const tokens = fs.existsSync(path.join(dir, "agent-tokens.json")) ? readJson(path.join(dir, "agent-tokens.json")) : {};
  if (!tokens.__host) return { ok: false, reason: "vault not initialized" };
  try {
    const res = await fetch(`${url()}${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.__host}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => null);
    return res.ok ? { ok: true, data } : { ok: false, reason: data?.error?.message ?? `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, reason: `secrets broker not running (${e.message})` };
  }
}

/** Dischi, unità fallite e container di un server in gestione completa. */
export async function serverFacts(name) {
  const r = await asHost("/v1/health", { secret: name }, 90000);
  return r.ok ? { ok: true, facts: r.data.facts } : r;
}

/** Applicazioni, servizi e database di Coolify con il loro stato. Solo lettura. */
export async function coolifyResources(secretName) {
  const r = await asHost("/v1/http", { secret: secretName, method: "GET", path: "/api/v1/resources" }, 60000);
  if (!r.ok) return r;
  if (r.data.status !== 200) return { ok: false, reason: `Coolify answered ${r.data.status}` };
  try {
    const resources = JSON.parse(r.data.body);
    return Array.isArray(resources) ? { ok: true, resources } : { ok: false, reason: "Coolify did not return a list" };
  } catch {
    return { ok: false, reason: r.data.truncated ? "the Coolify answer is too big" : "Coolify did not return JSON" };
  }
}

/** Il team di riparazione deve poter usare il server: permesso ai suoi ruoli, e un token se manca. */
export function grantTeam(team, roles, name) {
  const added = [];
  for (const role of roles) {
    const agent = `${team}/${role}`;
    if (loadPolicy(dir).agents?.[agent]?.secrets.includes(name)) continue;
    grant(dir, agent, [name]);
    if (!agentToken(dir, agent)) addAgentToken(dir, agent);
    added.push(agent);
  }
  return added;
}

/** L'agente (`team/ruolo`) può già usare questo segreto? */
export function granted(agent, name) {
  const secrets = loadPolicy(dir).agents?.[agent]?.secrets ?? [];
  return secrets.includes(name) || secrets.includes("*");
}

const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Cosa manca davvero, per ogni nome dichiarato dal task: segreti del broker (che li controlla),
 * variabili d'ambiente. Restituisce le righe da mostrare, con il comando esatto. Mai valori.
 */
export async function missingCredentials(names) {
  const out = [];
  let registered = new Map();
  try {
    registered = new Map(list().map((s) => [s.name, s.kind]));
  } catch {
    registered = new Map(); // cassaforte non inizializzata: nessun segreto registrato
  }
  for (const name of names) {
    if (registered.has(name)) {
      const r = await checkServer(name);
      if (r.ok) continue;
      if (registered.get(name) === "web") out.push(`${name}: credential not ready — yano vault edit ${name}`);
      else if (r.code === "BROKER_DOWN") out.push(`${name}: ${r.reason}`);
      else out.push(`${name}: controllo fallito (deploy ${r.state ?? r.code}) — yano server check ${name}`);
      continue;
    }
    if (envGet(name)) continue;
    out.push(ENV_NAME.test(name)
      ? `${name}: variabile assente — yano env set ${name}`
      : `${name}: server not registered — yano server add ${name} (or yano vault add ${name} …)`);
  }
  return out;
}

export function addSecret(name, def) {
  const pass = passphrase();
  const data = load(pass);
  sameSecret(name, data);
  data.secrets[name] = normalizeSecret(name, def);
  writeVault(home, pass, data);
  return name;
}

/** Nomi e valori di tutti i segreti: serve all'importatore, che confronta in memoria. Un solo scrypt. */
export function snapshot() {
  return load(passphrase()).secrets;
}

/** Un lotto di segreti nuovi in una sola scrittura di vault.enc (l'importatore li decide tutti prima). */
export function addSecrets(entries = []) {
  const pass = passphrase();
  const data = load(pass);
  for (const { name, def } of entries) {
    sameSecret(name, data);
    data.secrets[name] = normalizeSecret(name, def);
  }
  writeVault(home, pass, data);
  return entries.map((e) => e.name);
}

export function editSecret(name, patch) {
  const pass = passphrase();
  const data = load(pass);
  const old = data.secrets[name];
  if (!old) throw new Error(`secret "${name}" not registered`);
  data.secrets[name] = normalizeSecret(name, mergeSecret(old, patch));
  writeVault(home, pass, data);
  return name;
}

export function removeSecret(name) {
  const pass = passphrase();
  const data = load(pass);
  if (!data.secrets[name]) throw new Error(`secret "${name}" not registered`);
  delete data.secrets[name];
  writeVault(home, pass, data);
  // un permesso su un segreto che non esiste più è rumore: si toglie a ogni agente che lo aveva
  // si toglie solo il nome: chi aveva "*" continua ad averlo
  const policy = loadPolicy(dir);
  for (const rules of [...Object.values(policy.agents), policy.orchestrator]) {
    if (rules?.secrets) rules.secrets = rules.secrets.filter((s) => s !== name);
  }
  savePolicy(dir, policy);
  return name;
}

export function addHostKey(target, lines) {
  const parsed = lines.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!parsed.length) throw new Error('no known_hosts line: paste the one from ssh-keyscan');
  for (const line of parsed) if (line.split(/\s+/).length < 3) throw new Error(`invalid known_hosts line: ${line.slice(0, 40)}`);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, 'known_hosts');
  fs.appendFileSync(file, parsed.map((l) => [...l.split(/\s+/).slice(0, 3), target].join(' ')).join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

export const readLog = (limit = 50) => readAudit(home, Number(limit) || 50);

/** Decisione dell'utente su un comando fermato: la legge (e la consuma) il broker. */
export const recordApproval = ({ secret, command, ok, by, taskId, agent }) => record({ home: dir, secret, command, ok, by, taskId, agent });

// --- Container ---

/** Chiamata del Mac al broker: identità `host`, l'unica che il rilascio accetta (contratto t67, D). */
export async function call(pathname, body = {}, { timeoutMs = 600000 } = {}) {
  const token = agentToken(dir, "__host");
  if (!token) throw new Error("Mac token missing: yano vault init");
  const res = await fetch(`${url()}${pathname}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data?.error?.message ?? `broker: HTTP ${res.status}`);
    e.code = data?.error?.code;
    throw e;
  }
  return data;
}

/**
 * Collegamento al broker per una coppia <team>/<agente>: solo se la policy le concede qualcosa.
 * `orchestrator` resta l'identità speciale: sta sul Mac, quindi loopback invece del socket.
 */
export function vaultEnv(key, base = urlForContainer()) {
  if (key === "orchestrator") {
    const token = orchestratorToken(dir);
    return token ? { YANO_VAULT_URL: url(), YANO_VAULT_TOKEN: token } : {};
  }
  const token = agentToken(dir, key);
  if (!loadPolicy(dir).agents[key] || !token) return {};
  return { YANO_VAULT_URL: base, YANO_VAULT_TOKEN: token };
}

/** L'indirizzo del broker per un team, solo se almeno un suo agente ha un permesso (nessun token). */
export function vaultUrl(team, base = urlForContainer()) {
  return Object.keys(loadPolicy(dir).agents).some((key) => agentOfTeam(key) === team) ? base : null;
}

// --- Processo del broker ---

export function pid() {
  if (!fs.existsSync(pidFile)) return null;
  try {
    const { pid: value } = readJson(pidFile);
    process.kill(value, 0); // vivo o no: nessun bisogno di ps
    return value;
  } catch {
    return null;
  }
}

const hostToken = () => (fs.existsSync(path.join(dir, "agent-tokens.json")) ? readJson(path.join(dir, "agent-tokens.json")).__host : null);

export async function check({ rev } = {}) {
  const token = hostToken();
  if (!token) return { ok: false, detail: "vault not initialized (yano vault init)" };
  try {
    const res = await fetch(`${url()}/v1/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
    const body = await res.json();
    const served = body.rev ?? null;
    // Un processo vecchio risponde bene ma esegue il codice di prima: è un guasto per l'aggiornamento.
    if (!sameRev(served, rev ?? REV)) {
      return { ok: false, stale: true, rev: served, detail: `running ${shortRev(served)}, expected ${shortRev(rev ?? REV)} (yano up)` };
    }
    return { ok: body.ok === true, rev: served, detail: `${url()} · ${shortRev(served)} · ${(await list()).length} secrets` };
  } catch (e) {
    return { ok: false, detail: pid() ? e.message : "not running (yano up)" };
  }
}

// Subito dopo il riavvio conta solo che il processo risponda: chi chiama può essere ancora sul codice
// vecchio (nell'aggiornamento il gestore nuovo parte prima del motore), quindi confrontare i commit
// qui farebbe sembrare guasto ogni gestore appena lanciato.
export const alive = (body) => body?.ok === true;

async function healthBody() {
  const token = hostToken();
  if (!token) return null;
  try {
    const res = await fetch(`${url()}/v1/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

export async function start() {
  if (!initialized()) return { started: false, reason: "vault not initialized: yano vault init" };
  if (pid()) {
    // `check()` è rosso anche quando il processo è vivo ma esegue un altro commit: così
    // `yano up` dopo un `git pull` manuale porta su il gestore nuovo.
    if ((await check()).ok) return { started: false, reason: "already running" };
    await stop();
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  const out = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, [path.join(ROOT, "broker", "bin", "ysecret.mjs"), "broker", "--port", String(PORT)], {
    cwd: ROOT,
    env: { ...process.env, YSECRET_HOME: home, YSECRET_CONTROL: dir, YSECRET_PORT: String(PORT), YSECRET_PASSPHRASE: passphrase() },
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  writeJson(pidFile, { pid: child.pid, port: PORT, at: new Date().toISOString() });
  for (let i = 0; i < 40; i++) {
    if (alive(await healthBody())) return { started: true, pid: child.pid };
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`the secrets broker did not answer on ${url()} (see ${logFile})`);
}

export async function stop() {
  const value = pid();
  if (!value) {
    fs.rmSync(pidFile, { force: true });
    return { stopped: false };
  }
  process.kill(value, "SIGTERM");
  for (let i = 0; i < 20 && pid(); i++) await new Promise((r) => setTimeout(r, 100));
  fs.rmSync(pidFile, { force: true });
  return { stopped: true };
}

// Usato dall'aggiornamento: il gestore segreti è un processo staccato, non rinasce col motore.
export async function restart() {
  await stop();
  return start();
}

// --- Import da .env: il valore passa in cassaforte e solo dopo .env lo perde ---

const sameValue = (a, b) => {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
};

// "npx" nei team.json non è un percorso assoluto: lo si cerca nel PATH, così l'MCP resta quello.
export function resolveCommand(command) {
  if (path.isAbsolute(command) || command.includes('/')) return command;
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, command);
    if (fs.existsSync(full)) return full;
  }
  return command;
}

/** L'MCP che cita ${NOME} in una sola forma diventa il modo d'uso del segreto. */
function inferUse(name, teams) {
  const forms = new Map();
  for (const team of teams) {
    // MCP accesi dagli agenti e MCP solo disponibili (mcpAvailable): entrambi citano la variabile
    const mcps = [];
    for (const agent of Object.values(team.agents ?? {})) mcps.push(...Object.values(agent?.mcp ?? {}));
    for (const entry of Object.values(team.mcpAvailable ?? {})) {
      if (entry?.config) mcps.push({ ...entry.config, requires: [...(entry.config.requires ?? []), ...(entry.needs ?? [])] });
    }
    for (const mcp of mcps) {
      const mentions = (mcp?.requires ?? []).includes(name) || JSON.stringify(mcp ?? {}).includes(`\${${name}}`);
      if (!mentions || !mcp?.command) continue;
      const args = Array.isArray(mcp.args) ? mcp.args : [];
      const command = resolveCommand(String(mcp.command));
      forms.set(JSON.stringify([command, args]), { command, args });
    }
  }
  if (forms.size > 1) throw new Error(`several MCPs use ${name}: say which program with --use-program/--use-env`);
  const only = [...forms.values()][0];
  return only ? { type: 'program', mode: 'mcp', command: only.command, args: only.args, env: name } : null;
}

/**
 * Sposta una variabile da .env alla cassaforte senza mostrarla.
 * Su qualunque errore .env resta intatto; la rimozione avviene solo dopo la verifica.
 */
export function importEnv(name, { use, teams = listTeams() } = {}) {
  envFile.checkName(name);
  const value = envFile.read()[name];
  if (!value) throw new Error(`${name} is not set in ${envFile.file}`);
  if (envFile.refOf(value)) throw new Error(`${name} already points to the vault (${envFile.refOf(value)})`);
  const pass = passphrase();
  const before = load(pass);
  if (before.secrets[name]) throw new Error(`secret "${name}" already in the vault: use yano vault edit ${name}`);

  // il modo d'uso si deduce prima di scrivere: se è ambiguo, .env resta intatto
  const mode = use ?? inferUse(name, teams);
  const data = load(pass);
  data.secrets[name] = normalizeSecret(name, { kind: 'generic', value, use: mode ?? null });
  writeVault(home, pass, data);

  const back = load(pass).secrets[name]?.value;
  if (back === undefined || !sameValue(back, value)) {
    // la cassaforte non ha ciò che serve: si toglie il segreto e .env resta com'era
    const undo = load(pass);
    delete undo.secrets[name];
    writeVault(home, pass, undo);
    throw new Error(`verification failed: ${name} was not moved (.env untouched)`);
  }

  envFile.remove(name);
  return { name, mode: mode?.mode ?? null };
}

/** Ciò che serve a usableMcp per instradare gli MCP: url, token e soli segreti di quell'agente. */
export function agentVault(team, base = urlForContainer(), agent) {
  try {
    if (!initialized()) return null;
    if (team === "orchestrator") return orchestratorVault();
    const key = `${team}/${agent}`;
    const e = vaultEnv(key, base);
    if (!e.YANO_VAULT_TOKEN) return null;
    // un segreto riservato si concede solo per nome: il wildcard non basta
    return { url: e.YANO_VAULT_URL, token: e.YANO_VAULT_TOKEN, secrets: list().filter((s) => s.usedBy.includes(key) && (!s.agentOnly || (loadPolicy(dir).agents?.[key]?.secrets ?? []).includes(s.name))) };
  } catch {
    return null;
  }
}

/** Lo stesso per l'orchestratore (identità propria, permessi propri). */
export function orchestratorVault() {
  try {
    if (!initialized()) return null;
    const e = vaultEnv("orchestrator");
    if (!e.YANO_VAULT_TOKEN) return null;
    const allowed = new Set(loadPolicy(dir).orchestrator?.secrets ?? []);
    // i segreti riservati ai ruoli non sono mai dell'orchestratore, nemmeno col nome esatto
    const visible = (s) => !s.agentOnly && (allowed.has("*") || allowed.has(s.name));
    return { url: e.YANO_VAULT_URL, token: e.YANO_VAULT_TOKEN, secrets: list().filter(visible) };
  } catch {
    return null;
  }
}

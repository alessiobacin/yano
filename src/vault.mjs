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
  addAgentToken, addHostToken, addOrchestratorToken, addTeamToken, agentToken, authenticate, grant as grantTeamPolicy, grantAgent, grantOrchestrator, loadPolicy,
  orchestratorToken, removeTeamToken, revoke, revokeAgent, revokeOrchestrator, savePolicy, setWeb,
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

export { loadPolicy, savePolicy, revoke, setWeb, addTeamToken, removeTeamToken, addHostToken, agentToken, authenticate, addOrchestratorToken, orchestratorToken, grantOrchestrator, revokeOrchestrator, grantAgent, revokeAgent, addAgentToken };

/** Grant ai team: i segreti riservati ai ruoli non finiscono nella policy del team. */
export function grant(home, team, secrets) {
  const reserved = list().filter((s) => s.agentOnly).map((s) => s.name);
  return grantTeamPolicy(home, team, secrets, reserved);
}

export const initialized = () => fs.existsSync(vaultFile(home)) && fs.existsSync(keyFile);

/** Passphrase del servizio: dal file 0600, oppure dall'ambiente per prove e automazione. */
export function passphrase() {
  if (process.env.YANO_VAULT_PASSPHRASE) return process.env.YANO_VAULT_PASSPHRASE;
  if (!fs.existsSync(keyFile)) throw new Error("cassaforte non inizializzata: yano vault init");
  return fs.readFileSync(keyFile, "utf8").trim();
}

// --- Cassaforte e segreti (solo amministrazione locale) ---

const load = (pass) => structuredClone(loadVault(home, pass));

export function init({ secret } = {}) {
  if (fs.existsSync(vaultFile(home))) throw new Error(`cassaforte già esistente: ${vaultFile(home)}`);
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


/** Nomi, destinazioni, modo d'uso e team autorizzati: mai i valori. */
export function list() {
  const data = load(passphrase());
  const policy = loadPolicy(dir);
  return Object.entries(data.secrets).map(([name, s]) => ({
    name,
    kind: s.kind,
    target: targetOf(s),
    // un generic custodito senza modo d'uso non è usabile dagli agenti
    agents: s.kind !== 'generic' || !!s.use,
    use: s.use ? { mode: s.use.mode, env: s.use.env, command: s.use.command } : null,
    teams: Object.entries(policy.teams).filter(([, r]) => (r.secrets.includes('*') && !s.mcp?.agentOnly) || r.secrets.includes(name)).map(([t]) => t),
    // segreto con MCP ristretto: serve il grant del ruolo, non basta il team
    agentOnly: !!s.mcp?.agentOnly,
    roles: Object.entries(policy.agents ?? {}).filter(([, r]) => (r.secrets.includes('*') && !s.mcp?.agentOnly) || r.secrets.includes(name)).map(([a]) => a),
  }));
}

export function targetOf(s) {
  if (s.kind === 'ssh') return `${s.user}@${s.host}:${s.port}`;
  if (s.kind === 'web' || s.kind === 'api') return s.origin;
  if (s.kind === 'db') return `${s.engine}://${s.host}:${s.port}/${s.database}`;
  // di un seed TOTP si mostrano solo i metadati: il seed non esce mai
  if (s.kind === 'totp') return [s.issuer, s.account].filter(Boolean).join(' · ') || '(seed TOTP)';
  return '(custodito)';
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
  if (!s) throw new Error(`segreto "${name}" non registrato`);
  if (s.kind !== 'generic') throw new Error(`solo un segreto generic ha un modo d'uso: ${name} è ${s.kind}`);
  return editSecret(name, { use });
}

const sameSecret = (name, data) => {
  if (data.secrets[name]) throw new Error(`segreto "${name}" già esistente: modificalo con yano vault edit ${name}`);
};

/** Il segreto come è custodito: solo la CLI locale lo legge, il broker è l'unico altro a poterlo fare. */
export function secret(name) {
  return load(passphrase()).secrets[name];
}

/** Capacità di un server: chiede al broker, che è l'unico a poter usare le credenziali. */
export async function checkServer(name) {
  const tokens = fs.existsSync(path.join(dir, "agent-tokens.json")) ? readJson(path.join(dir, "agent-tokens.json")) : {};
  if (!tokens.__host) throw new Error("cassaforte non inizializzata: yano vault init");
  let res;
  try {
    res = await fetch(`${url()}/v1/check`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.__host}`, "content-type": "application/json" },
      body: JSON.stringify({ secret: name }),
      signal: AbortSignal.timeout(130000),
    });
  } catch (e) {
    return { ok: false, code: "BROKER_DOWN", reason: "gestore segreti non attivo — yano up", detail: e.message };
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) return { ok: false, code: body?.error?.code ?? `HTTP ${res.status}`, reason: body?.error?.message ?? `HTTP ${res.status}` };
  // ciò che serve al motore: pronto o no, con il motivo e lo stato di deploy
  return { ok: body.ok === true, code: body.ok ? "OK" : "NOT_READY", kind: body.kind, state: body.deploy?.state, reason: body.reason, body };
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
      if (registered.get(name) === "web") out.push(`${name}: credenziale non pronta — yano vault edit ${name}`);
      else if (r.code === "BROKER_DOWN") out.push(`${name}: ${r.reason}`);
      else out.push(`${name}: controllo fallito (deploy ${r.state ?? r.code}) — yano server check ${name}`);
      continue;
    }
    if (envGet(name)) continue;
    out.push(ENV_NAME.test(name)
      ? `${name}: variabile assente — yano env set ${name}`
      : `${name}: server non registrato — yano server add ${name} (oppure yano vault add ${name} …)`);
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
  if (!old) throw new Error(`segreto "${name}" non registrato`);
  data.secrets[name] = normalizeSecret(name, mergeSecret(old, patch));
  writeVault(home, pass, data);
  return name;
}

export function removeSecret(name) {
  const pass = passphrase();
  const data = load(pass);
  if (!data.secrets[name]) throw new Error(`segreto "${name}" non registrato`);
  delete data.secrets[name];
  writeVault(home, pass, data);
  // un permesso su un segreto che non esiste più è rumore: si toglie, anche ai ruoli
  const policy = loadPolicy(dir);
  for (const [team, rules] of Object.entries(policy.teams)) revoke(dir, team, [name]);
  for (const agent of Object.keys(policy.agents ?? {})) revokeAgent(dir, agent, [name]);
  return name;
}

export function addHostKey(target, lines) {
  const parsed = lines.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!parsed.length) throw new Error('nessuna riga known_hosts: incolla quella di ssh-keyscan');
  for (const line of parsed) if (line.split(/\s+/).length < 3) throw new Error(`riga known_hosts non valida: ${line.slice(0, 40)}`);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, 'known_hosts');
  fs.appendFileSync(file, parsed.map((l) => [...l.split(/\s+/).slice(0, 3), target].join(' ')).join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

export const readLog = (limit = 50) => readAudit(home, Number(limit) || 50);

/** Decisione dell'utente su un comando fermato: la legge (e la consuma) il broker. */
export const recordApproval = ({ secret, command, ok, by, taskId }) => record({ home: dir, secret, command, ok, by, taskId });

// --- Container ---

/** Collegamento al broker per un team: solo se il playbook di sicurezza glielo concede. */
/** Chiamata del Mac al broker: identità `host`, l'unica che il rilascio accetta (contratto t67, D). */
export async function call(pathname, body = {}, { timeoutMs = 600000 } = {}) {
  const token = agentToken(dir, "__host");
  if (!token) throw new Error("token del Mac assente: yano vault init");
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

export function vaultEnv(team, base = urlForContainer(), role) {
  // L'orchestratore sta sul Mac: usa il loopback, il socket unix del broker è di chi lo avvia.
  if (team === "orchestrator") {
    const token = orchestratorToken(dir);
    return token ? { YANO_VAULT_URL: url(), YANO_VAULT_TOKEN: token } : {};
  }
  // Il team deve essere nel playbook, oppure basta il grant esplicito del ruolo
  // (`yano vault allow team/ruolo <segreto>` scrive `agents`, non `teams`): senza, la CLI
  // stampa un token che non apre niente.
  const policy = loadPolicy(dir);
  const roleToken = role ? agentToken(dir, `${team}/${role}`) : null;
  if (!policy.teams[team] && !(roleToken && policy.agents?.[`${team}/${role}`])) return {};
  // Il ruolo ha un token suo ed è l'unico che apre un segreto `mcp.agentOnly`: si preferisce sempre.
  const token = roleToken || agentToken(dir, team);
  if (!token) return {};
  return { YANO_VAULT_URL: base, YANO_VAULT_TOKEN: token };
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
  if (!token) return { ok: false, detail: "cassaforte non inizializzata (yano vault init)" };
  try {
    const res = await fetch(`${url()}/v1/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
    const body = await res.json();
    const served = body.rev ?? null;
    // Un processo vecchio risponde bene ma esegue il codice di prima: è un guasto per l'aggiornamento.
    if (!sameRev(served, rev ?? REV)) {
      return { ok: false, stale: true, rev: served, detail: `gira ${shortRev(served)}, atteso ${shortRev(rev ?? REV)} (yano up)` };
    }
    return { ok: body.ok === true, rev: served, detail: `${url()} · ${shortRev(served)} · ${(await list()).length} segreti` };
  } catch (e) {
    return { ok: false, detail: pid() ? e.message : "non è in esecuzione (yano up)" };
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
  if (!initialized()) return { started: false, reason: "cassaforte non inizializzata: yano vault init" };
  if (pid()) {
    // `check()` è rosso anche quando il processo è vivo ma esegue un altro commit: così
    // `yano up` dopo un `git pull` manuale porta su il gestore nuovo.
    if ((await check()).ok) return { started: false, reason: "già attivo" };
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
  throw new Error(`il gestore segreti non ha risposto su ${url()} (vedi ${logFile})`);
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
  if (forms.size > 1) throw new Error(`più MCP usano ${name}: indica il programma con --use-program/--use-env`);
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
  if (!value) throw new Error(`${name} non è impostata in ${envFile.file}`);
  const pass = passphrase();
  const before = load(pass);
  if (before.secrets[name]) throw new Error(`segreto "${name}" già in cassaforte: usa yano vault edit ${name}`);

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
    throw new Error(`verifica fallita: ${name} non è stata spostata (.env intatto)`);
  }

  envFile.remove(name);
  return { name, mode: mode?.mode ?? null };
}

/** Ciò che serve a usableMcp per instradare gli MCP al broker: url, token e segreti del team o del ruolo. */
export function agentVault(team, base = urlForContainer(), role) {
  try {
    if (!initialized()) return null;
    const e = vaultEnv(team, base, role);
    if (!e.YANO_VAULT_TOKEN) return null;
    if (team === "orchestrator") {
      const allowed = new Set(loadPolicy(dir).orchestrator?.secrets ?? []);
      // i segreti riservati ai ruoli non sono mai dell'orchestratore, nemmeno col nome esatto
      const visibile = (s) => !s.agentOnly && (allowed.has("*") || allowed.has(s.name));
      return { url: e.YANO_VAULT_URL, token: e.YANO_VAULT_TOKEN, secrets: list().filter(visibile) };
    }
    const agentName = role ? `${team}/${role}` : null;
    // solo il token del ruolo apre un segreto riservato: quello del team no, nemmeno con "*"
    const granted = agentName && agentToken(dir, agentName) === e.YANO_VAULT_TOKEN ? (loadPolicy(dir).agents?.[agentName]?.secrets ?? []) : [];
    const visible = (s) => granted.includes(s.name) || (!s.agentOnly && s.teams.includes(team));
    return { url: e.YANO_VAULT_URL, token: e.YANO_VAULT_TOKEN, secrets: list().filter(visible) };
  } catch {
    return null;
  }
}

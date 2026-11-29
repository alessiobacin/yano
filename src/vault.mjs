// Glue fra yano e il broker dei segreti: file di controllo, token dei container, avvio e stop.
// I valori dei segreti non passano mai da qui: li legge solo il broker, sul Mac.
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HOME, ROOT, readJson, writeJson } from "./config.mjs";
import { get as envGet } from "./env.mjs";
import { emptyVault, loadVault, vaultFile, writeVault } from "../broker/lib/vault.mjs";
import { normalizeSecret } from "../broker/lib/model.mjs";
import { readAudit } from "../broker/lib/audit.mjs";
import {
  addHostToken, addTeamToken, agentToken, authenticate, grant, loadPolicy, removeTeamToken, revoke, savePolicy, setWeb,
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

export { loadPolicy, savePolicy, grant, revoke, setWeb, addTeamToken, removeTeamToken, addHostToken, agentToken, authenticate };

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


/** Nomi, destinazioni e team autorizzati: mai i valori. */
export function list() {
  const data = load(passphrase());
  const policy = loadPolicy(dir);
  return Object.entries(data.secrets).map(([name, s]) => ({
    name,
    kind: s.kind,
    target: s.kind === 'ssh' ? `${s.user}@${s.host}:${s.port}` : s.origin,
    teams: Object.entries(policy.teams).filter(([, r]) => r.secrets.includes('*') || r.secrets.includes(name)).map(([t]) => t),
  }));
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

export function editSecret(name, patch) {
  const pass = passphrase();
  const data = load(pass);
  const old = data.secrets[name];
  if (!old) throw new Error(`segreto "${name}" non registrato`);
  const merged = old.kind === 'ssh'
    ? { ...old, ...patch, auth: { ...old.auth, ...(patch.auth ?? {}) } }
    : { ...old, ...patch, fields: { ...old.fields, ...(patch.fields ?? {}) } };
  data.secrets[name] = normalizeSecret(name, merged);
  writeVault(home, pass, data);
  return name;
}

export function removeSecret(name) {
  const pass = passphrase();
  const data = load(pass);
  if (!data.secrets[name]) throw new Error(`segreto "${name}" non registrato`);
  delete data.secrets[name];
  writeVault(home, pass, data);
  // un permesso su un segreto che non esiste più è rumore: si toglie
  for (const [team, rules] of Object.entries(loadPolicy(dir).teams)) revoke(dir, team, [name]);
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
export function vaultEnv(team, base = urlForContainer()) {
  const rules = loadPolicy(dir).teams[team];
  const token = agentToken(dir, team);
  if (!rules || !token) return {};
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

export async function check() {
  const token = fs.existsSync(path.join(dir, "agent-tokens.json")) ? readJson(path.join(dir, "agent-tokens.json")).__host : null;
  if (!token) return { ok: false, detail: "cassaforte non inizializzata (yano vault init)" };
  try {
    const res = await fetch(`${url()}/v1/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
    const body = await res.json();
    return { ok: body.ok === true, detail: `${url()} · ${(await list()).length} segreti` };
  } catch (e) {
    return { ok: false, detail: pid() ? e.message : "non è in esecuzione (yano up)" };
  }
}

export async function start() {
  if (!initialized()) return { started: false, reason: "cassaforte non inizializzata: yano vault init" };
  if (pid()) {
    if ((await check()).ok) return { started: false, reason: "già attivo" };
    await stop(); // processo vivo ma muto (o di un'altra versione): si riparte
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
    if ((await check()).ok) return { started: true, pid: child.pid };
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

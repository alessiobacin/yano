// Soglie configurabili: schema e valori vivono solo in config/limits.json (template) e ~/.yano/limits.json (copia attiva).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const FIELD_NAMES = ["contextTokens", "compactions", "stepInferences", "stepTokens", "taskTokens", "planInferences"];
const FIELD_KEYS = ["description", "unit", "effect", "env", "default", "levels", "roles", "rounds", "teams"];
const LEVELS = ["L0", "L1", "L2", "L3"];
const ROUND_KEYS = ["0", "1", "2", "3"];
const DANGEROUS = new Set(["__proto__", "prototype", "constructor"]);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const LIMITS_KEYS = ["version", "fields"];
const SET_KEYS = ["level", "round", "role", "team"];
const READ_KEYS = ["level", "round", "role", "team", "env", "config"];
const ENV_KEYS = ["env", "config"];

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const templateFile = path.resolve(MODULE_DIR, "..", "config", "limits.json");

const fail = (msg) => {
  throw new Error(msg);
};
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isPlain = (v) => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

function checkId(value, what) {
  if (typeof value !== "string" || DANGEROUS.has(value) || !SAFE_ID.test(value)) {
    fail(`${what} non valido: identificatore rifiutato (${typeof value === "string" ? value : typeof value})`);
  }
  return value;
}

function positiveInt(value, where) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    fail(`${where}: intero positivo richiesto`);
  }
  return value;
}

function exactKeys(obj, allowed, where) {
  if (!isPlain(obj)) fail(`${where}: oggetto atteso`);
  for (const key of Object.keys(obj)) {
    if (DANGEROUS.has(key)) fail(`${where}: chiave pericolosa ${key}`);
    if (!allowed.includes(key)) fail(`${where}: chiave sconosciuta ${key}`);
  }
  for (const key of allowed) {
    if (!own(obj, key)) fail(`${where}: manca ${key}`);
  }
}

function text(value, where) {
  if (typeof value !== "string" || value.trim() === "") fail(`${where}: stringa non vuota richiesta`);
  return value;
}

function validateLevelMap(map, where) {
  exactKeys(map, LEVELS, where);
  for (const lvl of LEVELS) positiveInt(map[lvl], `${where}.${lvl}`);
}

function validateOverrides(map, where) {
  if (!isPlain(map)) fail(`${where}: oggetto atteso`);
  for (const key of Object.keys(map)) {
    if (DANGEROUS.has(key)) fail(`${where}: chiave pericolosa ${key}`);
    checkId(key, where);
    validateLevelMap(map[key], `${where}.${key}`);
  }
}

function validateField(name, field) {
  const where = `limits.json: campo ${name}`;
  exactKeys(field, FIELD_KEYS, where);
  text(field.description, `${where}.description`);
  text(field.unit, `${where}.unit`);
  text(field.effect, `${where}.effect`);
  if (typeof field.env !== "string" || !ENV_NAME.test(field.env)) fail(`${where}.env: nome variabile non valido`);
  validateLevelMap(field.levels, `${where}.levels`);
  positiveInt(field.default, `${where}.default`);
  if (!LEVELS.some((lvl) => field.levels[lvl] === field.default)) {
    fail(`${where}.default: deve corrispondere a un livello`);
  }
  validateOverrides(field.roles, `${where}.roles`);
  validateOverrides(field.teams, `${where}.teams`);
  exactKeys(field.rounds, ROUND_KEYS, `${where}.rounds`);
  for (const round of ROUND_KEYS) {
    const lvl = field.rounds[round];
    if (typeof lvl !== "string" || !LEVELS.includes(lvl)) fail(`${where}.rounds.${round}: round non valido (${String(lvl)})`);
  }
}

function validateConfig(config) {
  if (!isPlain(config)) fail("limits.json: oggetto atteso");
  exactKeys(config, LIMITS_KEYS, "limits.json");
  if (config.version !== 1) fail(`limits.json: version non supportata (${String(config.version)})`);
  exactKeys(config.fields, FIELD_NAMES, "limits.json: fields");
  for (const name of FIELD_NAMES) validateField(name, config.fields[name]);
  return config;
}

function homeDir() {
  return process.env.YANO_HOME || path.join(os.homedir(), ".yano");
}

function activeFile() {
  return path.join(homeDir(), "limits.json");
}

function readRegular(file, { label, enforceMode = false, missingOk = false }) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if (err.code === "ENOENT" && missingOk) return null;
    fail(`${label}: lettura impossibile (${err.code || err.message})`);
  }
  if (st.isSymbolicLink()) fail(`${label}: symlink rifiutato, serve un file regolare`);
  if (!st.isFile()) fail(`${label}: file regolare richiesto`);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(file, flags);
  } catch (err) {
    if (err.code === "ENOENT" && missingOk) return null;
    if (err.code === "ELOOP") fail(`${label}: symlink rifiutato, serve un file regolare`);
    fail(`${label}: lettura impossibile (${err.code || err.message})`);
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) fail(`${label}: file regolare richiesto`);
    if (enforceMode && (fst.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function readTemplate() {
  const body = readRegular(templateFile, { label: "template limits.json" });
  let raw;
  try {
    raw = JSON.parse(body);
  } catch (err) {
    fail(`template limits.json non valido: ${err.message}`);
  }
  return validateConfig(raw);
}

function ensureDir(dir) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if (err.code !== "ENOENT") fail(`limits.json: cartella attiva non accessibile (${err.code || err.message})`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) fail(`percorso attivo non è una directory: ${dir}`);
  fs.chmodSync(dir, 0o700);
}

const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30000;

function withLock(dir, fn) {
  ensureDir(dir);
  const lock = path.join(dir, ".limits.json.lock");
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd = null;
  let delay = 5;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, "wx", 0o600);
    } catch (err) {
      if (err.code !== "EEXIST") fail(`lock limits.json: ${err.message}`);
      try {
        const st = fs.lstatSync(lock);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lock);
      } catch {}
      if (Date.now() >= deadline) fail("limits.json occupato: lock non acquisito, riprova");
      Atomics.wait(LOCK_WAIT, 0, 0, delay);
      delay = Math.min(delay * 2, 50);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(lock);
    } catch {}
  }
}

function readActiveUnlocked(file) {
  const body = readRegular(file, { label: "limits.json", enforceMode: true, missingOk: true });
  if (body === null) {
    const seed = readTemplate();
    writeAtomic(file, JSON.stringify(seed, null, 2) + "\n");
    return seed;
  }
  let raw;
  try {
    raw = JSON.parse(body);
  } catch (err) {
    fail(`limits.json non valido (JSON): ${err.message}`);
  }
  return validateConfig(raw);
}

function writeAtomic(target, textBody) {
  const dir = path.dirname(target);
  ensureDir(dir);
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  let fd = null;
  let renamed = false;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    const buf = Buffer.from(textBody, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (!(written > 0)) fail("scrittura incompleta");
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, 0o600);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
    renamed = true;
    const dfd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    if (!renamed) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }
}

function optsObject(opts, allowed, where) {
  if (!isPlain(opts)) fail(`${where}: opzioni non valide, oggetto atteso`);
  for (const key of Object.keys(opts)) {
    if (DANGEROUS.has(key) || !allowed.includes(key)) fail(`${where}: opzione sconosciuta ${key}`);
  }
  return opts;
}

function defaultLevelName(field) {
  // Con livelli duplicati il default vive sul primo livello corrispondente (nel template sempre L0).
  return LEVELS.find((lvl) => field.levels[lvl] === field.default) ?? fail("default non corrisponde a un livello");
}

function levelFor(field, opts) {
  if (opts.level !== undefined && opts.round !== undefined) fail("opzioni incompatibili: livello e round insieme");
  if (opts.level !== undefined) {
    if (typeof opts.level !== "string" || !LEVELS.includes(opts.level)) fail(`livello non valido: ${String(opts.level)}`);
    return opts.level;
  }
  if (opts.round !== undefined) {
    const key = typeof opts.round === "number" && Number.isInteger(opts.round) ? String(opts.round) : opts.round;
    if (typeof key !== "string" || !ROUND_KEYS.includes(key)) fail(`round non valido: ${String(opts.round)}`);
    const lvl = field.rounds[key];
    if (typeof lvl !== "string" || !LEVELS.includes(lvl)) fail(`round non valido: ${String(opts.round)}`);
    return lvl;
  }
  return null;
}

export function parseEnvNumber(raw) {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function envValue(field, env) {
  if (!env || typeof env !== "object") fail("env non valido: oggetto atteso");
  if (!own(env, field.env)) return null;
  return parseEnvNumber(env[field.env]);
}

export function limitsConfig(opts) {
  if (opts !== undefined) fail("limitsConfig: nessuna opzione ammessa");
  const file = activeFile();
  return withLock(path.dirname(file), () => readActiveUnlocked(file));
}

export function fieldSchema(config) {
  const cfg = config === undefined ? limitsConfig() : validateConfig(config);
  return structuredClone(cfg.fields);
}

export function effectiveLimits(opts = {}) {
  optsObject(opts, READ_KEYS, "effectiveLimits");
  const cfg = opts.config === undefined ? limitsConfig() : validateConfig(opts.config);
  const env = opts.env === undefined ? process.env : opts.env;
  if (opts.role !== undefined) checkId(opts.role, "ruolo");
  if (opts.team !== undefined) checkId(opts.team, "team");
  if (opts.level !== undefined && opts.round !== undefined) fail("opzioni incompatibili: livello e round insieme");
  const result = {};
  for (const name of FIELD_NAMES) {
    const field = cfg.fields[name];
    const selected = levelFor(field, opts);
    const fromEnv = envValue(field, env);
    if (fromEnv !== null) {
      result[name] = fromEnv;
      continue;
    }
    const lvl = selected ?? defaultLevelName(field);
    const teamMap = opts.team !== undefined && own(field.teams, opts.team) ? field.teams[opts.team] : null;
    const roleMap = opts.role !== undefined && own(field.roles, opts.role) ? field.roles[opts.role] : null;
    if (teamMap && own(teamMap, lvl)) result[name] = teamMap[lvl];
    else if (roleMap && own(roleMap, lvl)) result[name] = roleMap[lvl];
    else result[name] = field.levels[lvl];
  }
  return result;
}

export function envOverride(fieldName, opts = {}) {
  optsObject(opts, ENV_KEYS, "envOverride");
  if (typeof fieldName !== "string" || !FIELD_NAMES.includes(fieldName)) fail(`soglia sconosciuta: ${String(fieldName)}`);
  const cfg = opts.config === undefined ? limitsConfig() : validateConfig(opts.config);
  const env = opts.env === undefined ? process.env : opts.env;
  return envValue(cfg.fields[fieldName], env);
}

export function setLimit(fieldName, value, opts = {}) {
  if (typeof fieldName !== "string" || !FIELD_NAMES.includes(fieldName)) fail(`soglia sconosciuta: ${String(fieldName)}`);
  positiveInt(value, "valore");
  optsObject(opts, SET_KEYS, "setLimit");
  if (opts.role !== undefined && opts.team !== undefined) fail("opzioni incompatibili: ruolo e team insieme");
  if (opts.role !== undefined) checkId(opts.role, "ruolo");
  if (opts.team !== undefined) checkId(opts.team, "team");
  if (opts.level !== undefined && opts.round !== undefined) fail("opzioni incompatibili: livello e round insieme");
  if (opts.level === undefined && opts.round === undefined) fail("serve livello o round");
  if (opts.level !== undefined && (typeof opts.level !== "string" || !LEVELS.includes(opts.level))) {
    fail(`livello non valido: ${String(opts.level)}`);
  }
  if (opts.round !== undefined) {
    const key = typeof opts.round === "number" && Number.isInteger(opts.round) ? String(opts.round) : opts.round;
    if (typeof key !== "string" || !ROUND_KEYS.includes(key)) fail(`round non valido: ${String(opts.round)}`);
  }
  // Tutto l'input è validato prima dell'I/O: nessun file creato per richieste rifiutate.
  const file = activeFile();
  return withLock(path.dirname(file), () => {
    const cfg = readActiveUnlocked(file);
    const field = cfg.fields[fieldName];
    const lvl = levelFor(field, opts);
    if (opts.role !== undefined) {
      if (!own(field.roles, opts.role)) field.roles[opts.role] = { ...field.levels };
      field.roles[opts.role][lvl] = value;
    } else if (opts.team !== undefined) {
      if (!own(field.teams, opts.team)) field.teams[opts.team] = { ...field.levels };
      field.teams[opts.team][lvl] = value;
    } else {
      if (lvl === defaultLevelName(field)) field.default = value;
      field.levels[lvl] = value;
    }
    validateConfig(cfg);
    writeAtomic(file, JSON.stringify(cfg, null, 2) + "\n");
    return cfg;
  });
}

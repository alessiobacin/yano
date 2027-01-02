// Soglie configurabili: schema e valori vivono solo in config/limits.json (template) e ~/.yano/limits.json (copia attiva).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const FIELD_NAMES = ["contextTokens", "compactions", "stepInferences", "stepTokens", "taskTokens", "planInferences", "maxParallelGlobal", "maxParallelSameProject", "maxParallelOverlapping"];
export const PARALLEL_FIELDS = ["maxParallelGlobal", "maxParallelSameProject", "maxParallelOverlapping"];
export const OVERLAP_POLICIES = ["wait", "start-and-review", "ask"];
export const PARALLEL_RANGES = { maxParallelGlobal: [1, 32], maxParallelSameProject: [1, 32], maxParallelOverlapping: [1, 8] };
export const DEFAULT_PARALLEL = { maxParallelGlobal: 8, maxParallelSameProject: 4, maxParallelOverlapping: 1, overlapPolicy: "wait" };
const PARALLEL_POLICY_DESCRIPTIONS = {
  wait: "the second task touching the same files holds until the earlier ones finish",
  "start-and-review": "tasks touching the same files start together; at merge the second rebases on the first and the reviewer sees the conflict",
  ask: "the second task stops and asks for your ok (yano approve <task>) before starting",
};
const FIELD_KEYS = ["description", "unit", "effect", "env", "default", "levels", "roles", "rounds", "teams"];
const LEVELS = ["L0", "L1", "L2", "L3"];
const ROUND_KEYS = ["0", "1", "2", "3"];
const DANGEROUS = new Set(["__proto__", "prototype", "constructor"]);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const LIMITS_KEYS = ["version", "fields", "parallel"];
const PARALLEL_KEYS = ["maxParallelGlobal", "maxParallelSameProject", "maxParallelOverlapping", "overlapPolicy"];
const PARALLEL_NUMERIC_KEYS = ["description"];
const PARALLEL_POLICY_KEYS = ["description", "default", "values"];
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
    fail(`invalid ${what}: identifier rejected (${typeof value === "string" ? value : typeof value})`);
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
    if (DANGEROUS.has(key)) fail(`${where}: dangerous key ${key}`);
    if (!allowed.includes(key)) fail(`${where}: unknown key ${key}`);
  }
  for (const key of allowed) {
    if (!own(obj, key)) fail(`${where}: missing ${key}`);
  }
}

function text(value, where) {
  if (typeof value !== "string" || value.trim() === "") fail(`${where}: a non-empty string is required`);
  return value;
}

function validateLevelMap(map, where) {
  exactKeys(map, LEVELS, where);
  for (const lvl of LEVELS) positiveInt(map[lvl], `${where}.${lvl}`);
}

function validateOverrides(map, where) {
  if (!isPlain(map)) fail(`${where}: oggetto atteso`);
  for (const key of Object.keys(map)) {
    if (DANGEROUS.has(key)) fail(`${where}: dangerous key ${key}`);
    checkId(key, where);
    validateLevelMap(map[key], `${where}.${key}`);
  }
}

function validateField(name, field) {
  const where = `limits.json: field ${name}`;
  exactKeys(field, FIELD_KEYS, where);
  text(field.description, `${where}.description`);
  text(field.unit, `${where}.unit`);
  text(field.effect, `${where}.effect`);
  if (typeof field.env !== "string" || !ENV_NAME.test(field.env)) fail(`${where}.env: invalid variable name`);
  validateLevelMap(field.levels, `${where}.levels`);
  if (PARALLEL_FIELDS.includes(name)) {
    const [lo, hi] = PARALLEL_RANGES[name];
    const inRange = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= lo && value <= hi;
    for (const value of [field.default, ...Object.values(field.levels)]) {
      if (!inRange(value)) fail(`${where}: integer between ${lo} and ${hi} required for the parallelism limits`);
    }
    for (const map of [field.roles, field.teams]) {
      for (const entry of Object.values(map)) for (const value of Object.values(entry)) {
        if (!inRange(value)) fail(`${where}: integer between ${lo} and ${hi} required for the parallelism limits`);
      }
    }
  }
  positiveInt(field.default, `${where}.default`);
  if (!LEVELS.some((lvl) => field.levels[lvl] === field.default)) {
    fail(`${where}.default: must match a level`);
  }
  validateOverrides(field.roles, `${where}.roles`);
  validateOverrides(field.teams, `${where}.teams`);
  exactKeys(field.rounds, ROUND_KEYS, `${where}.rounds`);
  for (const round of ROUND_KEYS) {
    const lvl = field.rounds[round];
    if (typeof lvl !== "string" || !LEVELS.includes(lvl)) fail(`${where}.rounds.${round}: invalid round (${String(lvl)})`);
  }
}

function validateParallel(config) {
  const where = "limits.json: parallel";
  exactKeys(config.parallel ?? {}, PARALLEL_KEYS, where);
  for (const name of PARALLEL_FIELDS) {
    // `chosen`: il valore l'ha scelto l'utente, anche se coincide col predefinito (altrimenti «4» non avrebbe effetto).
    const { chosen, ...known } = config.parallel[name] ?? {};
    if (chosen !== undefined && chosen !== true) fail(`${where}.${name}.chosen: only true is allowed`);
    exactKeys(known, PARALLEL_NUMERIC_KEYS, `${where}.${name}`);
    text(config.parallel[name].description, `${where}.${name}.description`);
  }
  const policy = config.parallel.overlapPolicy;
  exactKeys(policy, PARALLEL_POLICY_KEYS, `${where}.overlapPolicy`);
  text(policy.description, `${where}.overlapPolicy.description`);
  if (!Array.isArray(policy.values) || policy.values.length === 0 || policy.values.some((v) => typeof v !== "string" || !OVERLAP_POLICIES.includes(v))) {
    fail(`${where}.overlapPolicy.values: valori ammessi ${OVERLAP_POLICIES.join(", ")}`);
  }
  if (!OVERLAP_POLICIES.includes(policy.default)) fail(`${where}.overlapPolicy.default: value not allowed (${String(policy.default)})`);
}

function validateConfig(config) {
  if (!isPlain(config)) fail("limits.json: oggetto atteso");
  exactKeys(config, LIMITS_KEYS, "limits.json");
  if (config.version !== 1) fail(`limits.json: unsupported version (${String(config.version)})`);
  exactKeys(config.fields, FIELD_NAMES, "limits.json: fields");
  for (const name of FIELD_NAMES) validateField(name, config.fields[name]);
  validateParallel(config);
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
  if (st.isSymbolicLink()) fail(`${label}: symlink rejected, a regular file is required`);
  if (!st.isFile()) fail(`${label}: file regolare richiesto`);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(file, flags);
  } catch (err) {
    if (err.code === "ENOENT" && missingOk) return null;
    if (err.code === "ELOOP") fail(`${label}: symlink rejected, a regular file is required`);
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
    fail(`invalid limits.json template: ${err.message}`);
  }
  return validateConfig(raw);
}

function ensureDir(dir) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if (err.code !== "ENOENT") fail(`limits.json: active folder not accessible (${err.code || err.message})`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) fail(`the active path is not a directory: ${dir}`);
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
      if (Date.now() >= deadline) fail("limits.json busy: lock not acquired, retry");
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
    fail(`invalid limits.json (JSON): ${err.message}`);
  }
  return validateConfig(migrateMissing(raw));
}

// File dell'utente scritto prima di un campo nuovo del template (es. parallel): i campi mancanti si
// riempiono dal template, senza toccare quelli presenti e senza riscrivere il file.
function migrateMissing(raw) {
  if (!isPlain(raw)) return raw;
  let tpl = null;
  try {
    tpl = readTemplate();
  } catch {
    return raw;
  }
  if (raw.parallel === undefined && tpl.parallel !== undefined) raw.parallel = structuredClone(tpl.parallel);
  if (isPlain(raw.fields)) {
    for (const name of ["maxParallelGlobal", "maxParallelSameProject", "maxParallelOverlapping"]) {
      if (raw.fields[name] === undefined && tpl.fields[name] !== undefined) raw.fields[name] = structuredClone(tpl.fields[name]);
    }
  }
  return raw;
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
      if (!(written > 0)) fail("incomplete write");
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
  if (!isPlain(opts)) fail(`${where}: invalid options, an object is expected`);
  for (const key of Object.keys(opts)) {
    if (DANGEROUS.has(key) || !allowed.includes(key)) fail(`${where}: unknown option ${key}`);
  }
  return opts;
}

function defaultLevelName(field) {
  // Con livelli duplicati il default vive sul primo livello corrispondente (nel template sempre L0).
  return LEVELS.find((lvl) => field.levels[lvl] === field.default) ?? fail("default does not match a level");
}

function levelFor(field, opts) {
  if (opts.level !== undefined && opts.round !== undefined) fail("opzioni incompatibili: livello e round insieme");
  if (opts.level !== undefined) {
    if (typeof opts.level !== "string" || !LEVELS.includes(opts.level)) fail(`invalid level: ${String(opts.level)}`);
    return opts.level;
  }
  if (opts.round !== undefined) {
    const key = typeof opts.round === "number" && Number.isInteger(opts.round) ? String(opts.round) : opts.round;
    if (typeof key !== "string" || !ROUND_KEYS.includes(key)) fail(`invalid round: ${String(opts.round)}`);
    const lvl = field.rounds[key];
    if (typeof lvl !== "string" || !LEVELS.includes(lvl)) fail(`invalid round: ${String(opts.round)}`);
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

function envValue(name, field, env) {
  if (!env || typeof env !== "object") fail("invalid env: an object is expected");
  if (!own(env, field.env)) return null;
  const value = parseEnvNumber(env[field.env]);
  if (value === null) return null;
  // t165: gli env paralleli rispettano PARALLEL_RANGES come il file (clamp dichiarato, mai fuori scala).
  const range = PARALLEL_RANGES[name];
  return range ? Math.min(range[1], Math.max(range[0], value)) : value;
}

export function limitsConfig(opts) {
  if (opts !== undefined) fail("limitsConfig: no option allowed");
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
    const fromEnv = envValue(name, field, env);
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
  if (typeof fieldName !== "string" || !FIELD_NAMES.includes(fieldName)) fail(`unknown threshold: ${String(fieldName)}`);
  const cfg = opts.config === undefined ? limitsConfig() : validateConfig(opts.config);
  const env = opts.env === undefined ? process.env : opts.env;
  return envValue(fieldName, cfg.fields[fieldName], env);
}

export function setLimit(fieldName, value, opts = {}) {
  if (typeof fieldName !== "string" || !FIELD_NAMES.includes(fieldName)) fail(`unknown threshold: ${String(fieldName)}`);
  positiveInt(value, "valore");
  optsObject(opts, SET_KEYS, "setLimit");
  if (opts.role !== undefined && opts.team !== undefined) fail("opzioni incompatibili: ruolo e team insieme");
  if (opts.role !== undefined) checkId(opts.role, "ruolo");
  if (opts.team !== undefined) checkId(opts.team, "team");
  if (opts.level !== undefined && opts.round !== undefined) fail("opzioni incompatibili: livello e round insieme");
  if (opts.level === undefined && opts.round === undefined) fail("a level or a round is required");
  if (opts.level !== undefined && (typeof opts.level !== "string" || !LEVELS.includes(opts.level))) {
    fail(`invalid level: ${String(opts.level)}`);
  }
  if (opts.round !== undefined) {
    const key = typeof opts.round === "number" && Number.isInteger(opts.round) ? String(opts.round) : opts.round;
    if (typeof key !== "string" || !ROUND_KEYS.includes(key)) fail(`invalid round: ${String(opts.round)}`);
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

// Parallelismo dei task (t146): tre limiti numerici nelle soglie + politica di sovrapposizione.
// Lettura senza cache come le soglie: il demone rilegge a ogni giro e vede i cambi subito.
export function parallelLimits(opts = {}) {
  const eff = effectiveLimits(opts);
  const cfg = opts.config === undefined ? limitsConfig() : validateConfig(opts.config);
  return {
    maxParallelGlobal: eff.maxParallelGlobal,
    maxParallelSameProject: eff.maxParallelSameProject,
    maxParallelOverlapping: eff.maxParallelOverlapping,
    overlapPolicy: cfg.parallel.overlapPolicy.default,
  };
}

// Campi parallel scritti dall'utente (valore diverso dal default del template), letti dal file grezzo.
// Il daemon li applica uno a uno: campo mai toccato = regola storica, campo toccato = valore da limits.
export function parallelTouched() {
  const out = { maxParallelGlobal: false, maxParallelSameProject: false, maxParallelOverlapping: false, overlapPolicy: false };
  try {
    const raw = JSON.parse(fs.readFileSync(activeFile(), "utf8"));
    if (!isPlain(raw) || !isPlain(raw.fields)) return out;
    out.maxParallelGlobal = raw.parallel?.maxParallelGlobal?.chosen === true || raw.fields.maxParallelGlobal?.default !== undefined && raw.fields.maxParallelGlobal.default !== DEFAULT_PARALLEL.maxParallelGlobal;
    out.maxParallelSameProject = raw.parallel?.maxParallelSameProject?.chosen === true || raw.fields.maxParallelSameProject?.default !== undefined && raw.fields.maxParallelSameProject.default !== DEFAULT_PARALLEL.maxParallelSameProject;
    out.maxParallelOverlapping = raw.parallel?.maxParallelOverlapping?.chosen === true || raw.fields.maxParallelOverlapping?.default !== undefined && raw.fields.maxParallelOverlapping.default !== DEFAULT_PARALLEL.maxParallelOverlapping;
    out.overlapPolicy = raw.parallel?.overlapPolicy?.default !== undefined && raw.parallel.overlapPolicy.default !== DEFAULT_PARALLEL.overlapPolicy;
  } catch { /* file assente o rotto: nessun campo toccato */ }
  return out;
}

// True se l'utente ha configurato almeno un campo parallel (globale incluso: `limits set maxParallelGlobal` da solo
// deve bastare perché il tetto venga applicato). Non semina mai il file.
export function parallelConfigured() {
  const t = parallelTouched();
  return t.maxParallelGlobal || t.maxParallelSameProject || t.maxParallelOverlapping || t.overlapPolicy;
}

export function parallelSchema(config) {
  const cfg = config === undefined ? limitsConfig() : validateConfig(config);
  const out = {};
  for (const name of PARALLEL_FIELDS) {
    out[name] = { description: cfg.parallel[name].description, field: structuredClone(cfg.fields[name]) };
  }
  out.overlapPolicy = {
    description: cfg.parallel.overlapPolicy.description,
    default: cfg.parallel.overlapPolicy.default,
    values: cfg.parallel.overlapPolicy.values.map((id) => ({ id, description: PARALLEL_POLICY_DESCRIPTIONS[id] ?? id })),
  };
  return out;
}

export function limitsShow(opts = {}) {
  const cfg = opts.config === undefined ? limitsConfig() : validateConfig(opts.config);
  const eff = effectiveLimits({ ...(opts.env !== undefined ? { env: opts.env } : {}), ...(opts.level !== undefined ? { level: opts.level } : {}), config: cfg });
  const par = parallelLimits({ config: cfg, ...(opts.env !== undefined ? { env: opts.env } : {}) });
  const parallel = {};
  for (const name of PARALLEL_FIELDS) {
    parallel[name] = {
      description: cfg.parallel[name].description,
      value: par[name],
      min: PARALLEL_RANGES[name][0],
      max: PARALLEL_RANGES[name][1],
      field: structuredClone(cfg.fields[name]),
    };
  }
  parallel.overlapPolicy = {
    description: cfg.parallel.overlapPolicy.description,
    value: par.overlapPolicy,
    values: cfg.parallel.overlapPolicy.values.map((id) => ({ id, description: PARALLEL_POLICY_DESCRIPTIONS[id] ?? id })),
  };
  return { fields: structuredClone(cfg.fields), effective: eff, parallel };
}

export function setParallelLimit(fieldName, value, opts = {}) {
  if (fieldName === "overlapPolicy") {
    if (!OVERLAP_POLICIES.includes(value)) fail(`invalid overlap policy: ${String(value)} (allowed: ${OVERLAP_POLICIES.join(", ")})`);
    const file = activeFile();
    return withLock(path.dirname(file), () => {
      const cfg = opts.config === undefined ? readActiveUnlocked(file) : validateConfig(opts.config);
      cfg.parallel.overlapPolicy.default = value;
      validateConfig(cfg);
      if (opts.config === undefined) writeAtomic(file, JSON.stringify(cfg, null, 2) + "\n");
      return cfg;
    });
  }
  if (!PARALLEL_FIELDS.includes(fieldName)) fail(`unknown parallelism field: ${String(fieldName)} (allowed: ${PARALLEL_FIELDS.join(", ")}, overlapPolicy)`);
  const [lo, hi] = PARALLEL_RANGES[fieldName];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < lo || value > hi) fail(`value: integer between ${lo} and ${hi} required for ${fieldName}`);
  optsObject(opts, ["config"], "setParallelLimit");
  const file = activeFile();
  return withLock(path.dirname(file), () => {
    const cfg = opts.config === undefined ? readActiveUnlocked(file) : validateConfig(opts.config);
    const field = cfg.fields[fieldName];
    const lvl = defaultLevelName(field);
    field.levels[lvl] = value;
    field.default = value;
    cfg.parallel[fieldName].chosen = true;
    validateConfig(cfg);
    if (opts.config === undefined) writeAtomic(file, JSON.stringify(cfg, null, 2) + "\n");
    return cfg;
  });
}

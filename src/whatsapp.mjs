// WhatsApp per un progetto registrato: coda persistente, intervallo fisso, tetto giornaliero,
// consenso/opt-out e approvazione umana. Nessun jitter, nessuna casualità (contratto t71, E).
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { HOME } from "./config.mjs";
import * as projectsApi from "./projects.mjs";

export const TIMEOUT_MS = 20_000;
const CHANNELS = {
  evolution: { max: 150, cap: 80, interval: 60 },
  cloud: { max: 1000, cap: 1000, interval: 1 },
};

const dir = () => path.join(HOME, "whatsapp");
export const configFile = () => path.join(dir(), "config.json");
export const projectDir = (key) => path.join(dir(), key);
const queueFile = (key) => path.join(projectDir(key), "queue.json");
const recipientsFile = (key) => path.join(projectDir(key), "recipients.json");
const auditFile = (key) => path.join(projectDir(key), "audit.jsonl");
const sendLockFile = (key) => path.join(projectDir(key), "send.lock");
const queueLockFile = (key) => path.join(projectDir(key), "queue.json.lock");

const nowMs = (now) => Number(now());
const iso = (ms) => new Date(ms).toISOString();
const localDay = (ms) => new Date(ms).toLocaleDateString("sv-SE"); // YYYY-MM-DD nel fuso locale
const hhmm = (value) => {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "--:--" : d.toTimeString().slice(0, 5);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- dati su file

function ensureDir(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
}

function writeJsonFile(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}

function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

export function readConfig() {
  return readJsonFile(configFile(), { version: 1, projects: {} });
}

const saveConfig = (cfg) => writeJsonFile(configFile(), cfg);

const emptyQueue = (day) => ({
  version: 1, day, sentToday: 0, lastAttemptAt: null,
  limitWarn: { day, state: "none" }, nextId: 1, items: [],
});
const emptyRecipients = () => ({ version: 1, items: {} });

function loadQueue(key, now = Date.now) {
  const q = readJsonFile(queueFile(key), null);
  if (!q) return emptyQueue(localDay(nowMs(now)));
  q.items ??= [];
  q.day ??= localDay(nowMs(now));
  q.nextId ??= q.items.length + 1;
  q.limitWarn ??= { day: q.day, state: "none" };
  return q;
}
const saveQueue = (key, q) => writeJsonFile(queueFile(key), q);

function loadRecipients(key) {
  const r = readJsonFile(recipientsFile(key), null) ?? emptyRecipients();
  r.items ??= {};
  return r;
}
const saveRecipients = (key, r) => writeJsonFile(recipientsFile(key), r);

function audit(key, line) {
  ensureDir(projectDir(key));
  // Numeri mascherati: il testo del messaggio e i token non entrano mai nell'audit (contratto N).
  const row = { at: new Date().toISOString(), project: key, ...line };
  if (row.phone) row.phone = mask(row.phone);
  fs.appendFileSync(auditFile(key), `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

// ---------------------------------------------------------------- validazione

export function normalizePhone(value) {
  const phone = String(value ?? "").replace(/[\s-]/g, "");
  if (!/^\+\d{8,15}$/.test(phone)) throw new Error(`numero non valido: ${value} (E.164, es. +393331234567)`);
  return phone;
}

export const mask = (phone) => `${String(phone).slice(0, 3)}***${String(phone).slice(-4)}`;

const channelRules = (channel) => {
  const rules = CHANNELS[channel];
  if (!rules) throw new Error("canale non valido: usa evolution o cloud");
  return rules;
};

const validInterval = (value, channel) => {
  if (value === undefined || value === null) return CHANNELS[channel].interval;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 86_400) throw new Error("intervallo non valido: intero tra 1 e 86400 secondi");
  return n;
};

const validCap = (value, channel) => {
  const rules = CHANNELS[channel];
  if (value === undefined || value === null) return rules.cap;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > rules.max) throw new Error("tetto non valido: evolution 1..150, cloud 1..1000");
  return n;
};

const localHost = (host) => host === "127.0.0.1" || host === "localhost" || host === "::1";

function validBaseUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { throw new Error("serve --base-url (https://host) per il canale evolution"); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && localHost(url.hostname))) throw new Error("il canale non ufficiale vuole https");
  return `${url.protocol}//${url.host}`;
}

const validInstance = (value) => {
  const instance = value ?? "yano";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(instance))) throw new Error("istanza non valida");
  return String(instance);
};

const validPhoneNumberId = (value) => {
  if (!value || !/^\d{5,32}$/.test(String(value))) throw new Error("phone_number_id non valido");
  return String(value);
};

const safeName = (name) => {
  const base = String(name).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "") || "progetto";
  return base.slice(0, 64);
};

// Progetto registrato → cartella reale. Si accetta il percorso, la chiave di config o il nome della
// cartella (basename); un percorso libero non entra (contratto N).
function resolveDir(project) {
  const given = String(project ?? "");
  const registered = (dir) => {
    try { return projectsApi.resolveProject(dir); } catch (err) { throw new Error(`progetto non trovato: ${given} (${err.message})`); }
  };
  if (fs.existsSync(given)) return registered(given);
  const byKey = readConfig().projects?.[given];
  if (byKey?.project) return registered(byKey.project);
  const matches = (projectsApi.load().dirs ?? []).filter((d) => path.basename(d) === given);
  if (matches.length === 1) return registered(matches[0]);
  throw new Error(`progetto non trovato: ${given}`);
}

function findEntry(cfg, projectDirPath) {
  for (const [key, entry] of Object.entries(cfg.projects ?? {})) if (entry.project === projectDirPath) return { key, entry };
  return null;
}

function uniqueKey(cfg, projectDirPath) {
  const base = safeName(path.basename(projectDirPath));
  let key = base;
  for (let n = 2; cfg.projects?.[key] && cfg.projects[key].project !== projectDirPath; n++) key = `${base}-${n}`;
  return key;
}

// Il progetto configurato: senza configurazione non si accoda niente.
function configured(project) {
  const target = resolveDir(project);
  const cfg = readConfig();
  const found = findEntry(cfg, target);
  if (!found) throw new Error(`WhatsApp non configurato per ${path.basename(target)} (yano whatsapp setup …)`);
  return { ...found, cfg, dir: target };
}

// La cassaforte si importa solo quando serve: i test iniettano un finto.
async function defaultSecrets() {
  const vault = await import("./vault.mjs");
  return {
    list: () => vault.list(),
    get: (name) => vault.secret(name),
  };
}

async function secretsFrom(deps) {
  if (deps.secrets) return deps.secrets;
  return defaultSecrets();
}

// ---------------------------------------------------------------- lock

// I lock vivono nel tempo vero (`Date.now`): l'orologio iniettato serve agli intervalli, non
// all'heartbeat, altrimenti un orologio finto farebbe scadere un lock vivo.
function tryLock(file, now = () => Date.now()) {
  ensureDir(path.dirname(file));
  try {
    const fd = fs.openSync(file, "wx", 0o600);
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: nowMs(now) }));
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    return false;
  }
}

const lockFresh = (file, now, staleMs) => {
  const body = readJsonFile(file, null);
  return !!body && nowMs(now) - Number(body.at ?? 0) <= staleMs;
};

async function acquire(file, { now = Date.now, staleMs, waitMs = 0, sleepFn = sleep, heartbeat = false } = {}) {
  const started = Date.now();
  for (;;) {
    if (tryLock(file)) {
      let timer = null;
      if (heartbeat) {
        timer = setInterval(() => {
          try { fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() })); } catch {}
        }, 5000);
        timer.unref?.();
      }
      return () => {
        if (timer) clearInterval(timer);
        try { fs.rmSync(file, { force: true }); } catch {}
      };
    }
    if (!lockFresh(file, () => Date.now(), staleMs)) { fs.rmSync(file, { force: true }); continue; }
    if (Date.now() - started >= waitMs) return null;
    await sleepFn(25);
  }
}

const withQueueLock = async (key, deps, fn) => {
  const release = await acquire(queueLockFile(key), { now: deps.now ?? Date.now, staleMs: 10_000, waitMs: 2000, sleepFn: deps.sleep });
  if (!release) throw new Error("coda occupata: riprova");
  try { return await fn(); } finally { release(); }
};

const withSendLock = async (key, deps, waitMs, fn) => {
  const release = await acquire(sendLockFile(key), { now: deps.now ?? Date.now, staleMs: 60_000, waitMs, sleepFn: deps.sleep, heartbeat: true });
  if (!release) throw new Error("coda occupata: riprova");
  try { return await fn(); } finally { release(); }
};

// ---------------------------------------------------------------- configurazione

export async function setup(project, opts = {}, deps = {}) {
  const target = resolveDir(project);
  const channel = opts.channel ?? "evolution";
  const rules = channelRules(channel);
  const intervalSec = validInterval(opts.interval, channel);
  const dailyCap = validCap(opts.cap, channel);
  const secret = String(opts.secret ?? "").trim();
  if (!secret) throw new Error("serve --secret <nome> (yano vault list)");
  const vault = await secretsFrom(deps);
  const known = (await vault.list()).find((s) => s.name === secret);
  if (!known) throw new Error(`segreto sconosciuto: ${secret} (yano vault add …)`);
  if (known.kind && !["api", "generic"].includes(known.kind)) throw new Error(`segreto sconosciuto: ${secret} (yano vault add …)`);

  const entry = {
    project: target, channel, enabled: true, intervalSec, dailyCap, secret,
    evolution: channel === "evolution"
      ? { baseUrl: validBaseUrl(opts.baseUrl), instance: validInstance(opts.instance) }
      : null,
    cloud: channel === "cloud"
      ? { phoneNumberId: validPhoneNumberId(opts.phoneNumberId) }
      : null,
  };
  const cfg = readConfig();
  cfg.version ??= 1;
  cfg.projects ??= {};
  const existing = findEntry(cfg, target);
  const key = existing?.key ?? uniqueKey(cfg, target);
  cfg.projects[key] = entry;
  saveConfig(cfg);
  ensureDir(projectDir(key));
  const label = `${channel}, intervallo ${intervalSec}s, tetto ${dailyCap}/giorno, segreto ${secret}`;
  return { key, entry, line: `WhatsApp per ${key}: ${label}` };
}

export function off(project) {
  const { key, cfg, entry } = configured(project);
  entry.enabled = false;
  saveConfig(cfg);
  return { key, line: `WhatsApp per ${key}: spento (coda intatta)` };
}

// ---------------------------------------------------------------- destinatari

export async function consent(project, phone, opts = {}, deps = {}) {
  const { key } = configured(project);
  const to = normalizePhone(phone);
  const source = String(opts.source ?? "").trim();
  if (!source) throw new Error('fonte del consenso mancante: --source "<come>"');
  return withSendLock(key, deps, 30_000, () => {
    const now = deps.now ?? Date.now;
    const r = loadRecipients(key);
    const prev = r.items[to];
    if (prev?.optedOutAt && !/^ri-consenso\s*:/i.test(source)) {
      throw new Error("destinatario in opt-out: serve un nuovo consenso esplicito (ri-consenso: <come>)");
    }
    r.items[to] = { phone: to, name: opts.name ?? prev?.name ?? null, consentAt: iso(nowMs(now)), consentSource: source, optedOutAt: null };
    saveRecipients(key, r);
    audit(key, { event: "consent", phone: to, reason: source });
    return { phone: to, line: `${to} con consenso (fonte: ${source})` };
  });
}

export async function optout(project, phone, deps = {}) {
  const { key } = configured(project);
  const to = normalizePhone(phone);
  const started = Date.now();
  return withSendLock(key, deps, 30_000, () => {
    const now = deps.now ?? Date.now;
    const r = loadRecipients(key);
    const rec = r.items[to];
    if (!rec) throw new Error(`destinatario sconosciuto: ${to}`);
    rec.optedOutAt = iso(nowMs(now));
    saveRecipients(key, r);
    const q = loadQueue(key, now);
    let cancelled = 0;
    for (const item of q.items) {
      if (item.to !== to) continue;
      if (item.status === "pending_approval" || item.status === "queued") {
        item.status = "cancelled";
        item.lastError = "opt-out";
        cancelled++;
      }
    }
    saveQueue(key, q);
    audit(key, { event: "optout", phone: to, reason: "opt-out", cancelled, waitedMs: Date.now() - started });
    return { cancelled, line: `${to} in opt-out; annullate ${cancelled} voci in coda` };
  });
}

// ---------------------------------------------------------------- coda

export async function enqueue(project, input = {}, deps = {}) {
  const { key } = configured(project);
  const to = normalizePhone(input.to);
  const text = String(input.text ?? "");
  if (!text.trim()) throw new Error("testo mancante");
  if (text.length > 4096) throw new Error("testo troppo lungo: massimo 4096 caratteri");
  const idempotencyKey = input.key ? String(input.key) : null;
  return withQueueLock(key, deps, () => {
    const now = deps.now ?? Date.now;
    const r = loadRecipients(key);
    const rec = r.items[to];
    if (!rec?.consentAt) throw new Error("destinatario senza consenso registrato");
    if (rec.optedOutAt) throw new Error("destinatario in opt-out");
    const q = loadQueue(key, now);
    if (idempotencyKey) {
      const same = q.items.find((i) => i.idempotencyKey === idempotencyKey);
      if (same) return { id: same.id, created: false, line: `già accodato ${same.id} per ${to}` };
    }
    const id = `w${q.nextId}`;
    q.nextId += 1;
    q.items.push({
      id, to, text, idempotencyKey, status: "pending_approval", createdAt: iso(nowMs(now)),
      approvedAt: null, approvedBy: null, claimedAt: null, attempts: 0,
      nextAttemptAt: null, lastError: null, providerId: null, sentAt: null,
    });
    saveQueue(key, q);
    audit(key, { id, event: "enqueued", phone: to });
    return { id, created: true, line: `accodato ${id} per ${to}: aspetta la tua approvazione (yano whatsapp approve ${key} ${id})` };
  });
}

// L'approvazione umana non si basa sul terminale (si aggira con un pty, anche rinominato): serve un
// codice a uso singolo che yano manda SOLO su Telegram all'utente. L'agente non lo legge, quindi non
// può approvare, qualunque cosa faccia con pty, PATH o wrapper.
const CODE_TTL_MS = 5 * 60_000;
// Il codice è un token casuale a 64 bit, non 6 cifre: `approvals.json` è leggibile dallo stesso uid,
// quindi un hash di 6 cifre si cracca offline in un attimo. Con 64 bit non si cracca, e dopo
// MAX_CODE_ATTEMPTS tentativi sbagliati il record si invalida (lockout).
const CODE_BYTES = 8;
const CODE_FORMAT = /^[A-Za-z0-9_-]{8,32}$/;
const MAX_CODE_ATTEMPTS = 5;

const approvalsFile = () => path.join(dir(), "approvals.json");
const loadApprovals = () => {
  const store = readJsonFile(approvalsFile(), null) ?? { version: 1, items: [] };
  store.items ??= [];
  return store;
};
const saveApprovals = (store) => writeJsonFile(approvalsFile(), store);
const hashCode = (salt, code) => createHash("sha256").update(`${salt}:${code}`).digest("hex");

// Il codice scade e si consuma: i record vecchi o usati non si tengono.
function pruneApprovals(store, at) {
  store.items = store.items.filter((i) => !i.usedAt && Date.parse(i.expiresAt) > at);
}

// Le voci che il codice copre, già validate: si chiede il codice solo per qualcosa che può partire.
function approvableTargets(key, all, target, now = Date.now) {
  const q = loadQueue(key, now);
  const r = loadRecipients(key);
  const targets = all ? q.items.filter((i) => i.status === "pending_approval") : q.items.filter((i) => i.id === target);
  if (!targets.length) throw new Error(all ? "nessuna voce in attesa di approvazione" : `id sconosciuto: ${target}`);
  for (const item of targets) {
    // L'opt-out viene prima: una voce annullata dall'opt-out resta rifiutata per il motivo giusto.
    if (r.items[item.to]?.optedOutAt) throw new Error("destinatario in opt-out");
    if (item.status !== "pending_approval") throw new Error(`la voce ${item.id} non aspetta l'approvazione`);
  }
  return targets;
}

// Due passi: senza `--code` si chiede il codice (va SOLO su Telegram, mai su stdout, log o audit);
// con `--code` lo si verifica e si approvano esattamente le voci che quel codice copriva.
export async function approve(project, target, opts = {}, deps = {}) {
  const by = String(opts.by ?? "").trim();
  if (!by) throw new Error('serve --by "<chi>"');
  const { key } = configured(project);
  const now = deps.now ?? Date.now;
  const all = target === "--all" || target === true;
  const code = String(opts.code ?? "").trim();

  if (!code) {
    const targets = approvableTargets(key, all, target, now);
    const at = nowMs(now);
    const value = randomBytes(CODE_BYTES).toString("base64url");
    const salt = randomBytes(16).toString("hex");
    const record = {
      id: randomBytes(8).toString("hex"), project: key, all, ids: targets.map((i) => i.id), by,
      salt, hash: hashCode(salt, value), createdAt: iso(at), expiresAt: iso(at + CODE_TTL_MS), usedAt: null, attempts: 0,
    };
    const store = loadApprovals();
    pruneApprovals(store, at);
    store.items.push(record);
    saveApprovals(store);
    const discard = () => {
      const again = loadApprovals();
      again.items = again.items.filter((i) => i.id !== record.id);
      saveApprovals(again);
    };
    if (typeof deps.deliver !== "function") {
      discard();
      throw new Error("il codice arriva solo su Telegram: configura gli avvisi con yano telegram setup");
    }
    const what = record.ids.length === 1 ? `la voce ${record.ids[0]}` : `${record.ids.length} voci (${record.ids.join(",")})`;
    const text = `yano: codice ${value} per approvare ${what} WhatsApp di ${key}. Scade alle ${hhmm(record.expiresAt)} `
      + `(5 minuti). Scrivilo con: yano whatsapp approve ${key} ${all ? "--all" : record.ids[0]} --by "${by}" --code ${value}`;
    try {
      await deps.deliver(text);
    } catch (err) {
      discard();
      throw new Error(`codice non inviato (Telegram): ${err.message}`);
    }
    return { requested: true, ids: record.ids, line: "codice inviato su Telegram: rilancia con --code <codice> (scade fra 5 minuti)" };
  }

  if (!CODE_FORMAT.test(code)) throw new Error("codice non valido: copia il codice dal messaggio Telegram");
  const at = nowMs(now);
  const store = loadApprovals();
  pruneApprovals(store, at);
  const candidates = store.items.filter((i) => i.project === key && i.all === all && i.by === by);
  let record = null;
  for (const candidate of candidates) {
    const expected = Buffer.from(candidate.hash, "hex");
    const given = Buffer.from(hashCode(candidate.salt, code), "hex");
    if (expected.length === given.length && timingSafeEqual(expected, given)) { record = candidate; break; }
  }
  if (!record) {
    // Lockout: dopo N tentativi sbagliati il codice non vale più (tentativi online e offline non
    // ripagano, e il record sparisce dal file).
    for (const candidate of candidates) candidate.attempts = (candidate.attempts ?? 0) + 1;
    const burned = candidates.filter((c) => c.attempts >= MAX_CODE_ATTEMPTS).map((c) => c.id);
    if (burned.length) store.items = store.items.filter((i) => !burned.includes(i.id));
    saveApprovals(store);
    throw new Error(candidates.some((c) => c.attempts >= MAX_CODE_ATTEMPTS)
      ? `troppi tentativi sbagliati: il codice è annullato, richiedine uno nuovo`
      : "codice non valido o scaduto (richiedine uno nuovo)");
  }
  const q = loadQueue(key, now);
  const r = loadRecipients(key);
  for (const id of record.ids) {
    const item = q.items.find((i) => i.id === id);
    if (!item) throw new Error(`id sconosciuto: ${id}`);
    if (r.items[item.to]?.optedOutAt) throw new Error("destinatario in opt-out");
    if (item.status !== "pending_approval") throw new Error(`la voce ${id} non aspetta l'approvazione`);
  }
  record.usedAt = iso(at);
  saveApprovals(store);
  return withSendLock(key, deps, 30_000, () => {
    const current = loadQueue(key, now);
    const recipients = loadRecipients(key);
    for (const id of record.ids) {
      const item = current.items.find((i) => i.id === id);
      // Fra la verifica e il lock un opt-out può aver annullato la voce: si ricontrolla qui.
      if (!item) throw new Error(`id sconosciuto: ${id}`);
      if (recipients.items[item.to]?.optedOutAt) throw new Error("destinatario in opt-out");
      if (item.status !== "pending_approval") throw new Error(`la voce ${id} non aspetta l'approvazione`);
      item.status = "queued";
      item.approvedAt = iso(nowMs(now));
      item.approvedBy = by;
      audit(key, { id: item.id, event: "approved", phone: item.to, reason: by });
    }
    saveQueue(key, current);
    return { ids: record.ids, line: `approvate ${record.ids.length} voci: ${record.ids.join(",")}` };
  });
}

export async function cancel(project, id, deps = {}) {
  const { key } = configured(project);
  return withSendLock(key, deps, 30_000, () => {
    const q = loadQueue(key, deps.now ?? Date.now);
    const item = q.items.find((i) => i.id === id);
    if (!item) throw new Error(`id sconosciuto: ${id}`);
    if (item.status === "sending" || item.status === "sent") throw new Error(`la voce ${id} non si annulla (${item.status})`);
    item.status = "cancelled";
    item.lastError = "annullata";
    saveQueue(key, q);
    audit(key, { id, event: "cancelled", phone: item.to });
    return { id, line: `annullata ${id}` };
  });
}

function describeWarn(entry, q, today) {
  const queued = q.items.filter((i) => i.status === "queued").length;
  if (q.limitWarn?.day === today && q.limitWarn.state === "delivered") return `tetto raggiunto oggi: ${queued} in coda (avviso dato alle ${hhmm(q.limitWarn.deliveredAt)})`;
  if (q.limitWarn?.day === today && q.limitWarn.state === "pending") return `tetto raggiunto oggi: ${queued} in coda (avviso in attesa)`;
  if (q.sentToday >= entry.dailyCap && queued) return `tetto raggiunto oggi: ${queued} in coda (da avvisare)`;
  return "tetto raggiunto oggi: 0 in coda";
}

const fmtWhen = (value) => {
  if (!value) return "-";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "-" : `${d.toISOString().slice(0, 10)} ${d.toTimeString().slice(0, 5)}`;
};

export function status(project, deps = {}) {
  const now = deps.now ?? Date.now;
  const cfg = readConfig();
  const keys = project
    ? [configured(project).key]
    : Object.keys(cfg.projects ?? {}).sort();
  if (project && !keys.length) throw new Error(`WhatsApp non configurato per ${project}`);
  const lines = [];
  for (const key of keys) {
    const entry = cfg.projects[key];
    if (!entry) continue;
    const q = loadQueue(key, now);
    const r = loadRecipients(key);
    const today = localDay(nowMs(now));
    const pending = q.items.filter((i) => i.status === "pending_approval").length;
    const queued = q.items.filter((i) => i.status === "queued").length;
    const optedOut = Object.values(r.items).filter((x) => x.optedOutAt).length;
    lines.push(`WhatsApp ${key}: ${entry.channel}, ${entry.enabled === false ? "spento" : "attivo"}, intervallo ${entry.intervalSec}s, tetto ${entry.dailyCap}/giorno, inviati oggi: ${q.sentToday}/${entry.dailyCap}, da approvare: ${pending}, in coda: ${queued}, opt-out: ${optedOut}, ${describeWarn(entry, q, today)}`);
  }
  return lines;
}

export function list(project, opts = {}, deps = {}) {
  const now = deps.now ?? Date.now;
  const cfg = readConfig();
  const keys = project
    ? [configured(project).key]
    : Object.keys(cfg.projects ?? {}).sort();
  const lines = [];
  for (const key of keys) {
    const entry = cfg.projects[key];
    if (!entry) continue;
    const q = loadQueue(key, now);
    for (const item of q.items) {
      if (!opts.all && ["sent", "cancelled"].includes(item.status)) continue;
      const when = fmtWhen(item.createdAt);
      let tail = item.status === "pending_approval"
        ? `aspetta te: yano whatsapp approve ${key} ${item.id} --by "<tuo nome>"`
        : item.status === "queued" && item.nextAttemptAt
          ? `invio ${hhmm(item.nextAttemptAt)}`
          : item.status === "queued"
            ? "in attesa"
            : item.status;
      if (item.status === "sent" && item.sentAt) tail = `inviata ${hhmm(item.sentAt)}`;
      if (item.status === "failed" && item.lastError) tail = `fallita: ${item.lastError}`;
      lines.push(`${item.id}  ${item.status.padEnd(16)} ${mask(item.to)}  ${when}  ${tail}`);
    }
  }
  return lines;
}

export function readQueue(key, deps = {}) {
  return loadQueue(key, deps.now ?? Date.now);
}

// ---------------------------------------------------------------- adapter

function fail(where, reason, extra = {}) {
  const err = new Error(`${where}: ${reason}`);
  Object.assign(err, extra);
  return err;
}

async function postJson(where, url, init, { fetch = globalThis.fetch, timeoutMs = TIMEOUT_MS, idOf } = {}) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    const code = err?.cause?.code ?? err?.code;
    throw fail(where, timedOut ? `timeout dopo ${Math.round(timeoutMs / 1000)}s` : `rete: ${code ?? err?.message}`, { code: 0 });
  }
  const raw = await res.text().catch(() => "");
  if (res.status === 429) {
    const retryAfter = Math.min(Number(res.headers.get("retry-after")) || 60, 3600);
    throw fail(where, `429 retry_after ${retryAfter}`, { code: 429, retryAfter });
  }
  if (!res.ok) throw fail(where, `HTTP ${res.status}`, { code: res.status });
  let body = null;
  try { body = JSON.parse(raw || "null"); } catch {}
  const providerId = idOf?.(body);
  if (!providerId) throw fail(where, "risposta senza id", { code: 502 });
  return { providerId: String(providerId) };
}

// Header e corpo: contratto t71, F. Il segreto arriva già sciolto dalla cassaforte.
export async function evolution(entry, message, { secret, fetch = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const base = String(entry?.evolution?.baseUrl ?? "").replace(/\/+$/, "");
  const url = `${base}/message/sendText/${entry?.evolution?.instance}`;
  return postJson("whatsapp evolution", url, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: secret },
    body: JSON.stringify({ number: String(message.to).replace(/^\+/, ""), text: message.text }),
  }, { fetch, timeoutMs, idOf: (b) => b?.key?.id ?? b?.id });
}

export async function cloud(entry, message, { secret, fetch = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const url = `https://graph.facebook.com/v21.0/${entry?.cloud?.phoneNumberId}/messages`;
  return postJson("whatsapp cloud", url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({ messaging_product: "whatsapp", to: message.to, type: "text", text: { body: message.text } }),
  }, { fetch, timeoutMs, idOf: (b) => b?.messages?.[0]?.id });
}

// Nessun token, header o URL in errori, log e audit (contratto N).
export function sanitize(message, entry, secret) {
  let out = String(message ?? "");
  const secrets = [secret, entry?.secretValue].filter((s) => typeof s === "string" && s.length >= 4);
  for (const needle of secrets) out = out.split(needle).join("***");
  out = out.replace(/(https?:\/\/)[^\s"']+/g, "$1***");
  out = out.replace(/\b(bearer)\s+[^\s"']+/gi, "$1 ***");
  out = out.replace(/\b(apikey|authorization)\b\s*[:=]\s*[^\s"',}]+/gi, "$1: ***");
  return out;
}

async function secretValue(entry, deps) {
  const store = await secretsFrom(deps);
  const value = await store.get(entry.secret);
  if (value && typeof value === "object") return String(value.value ?? value.secret ?? value.token ?? "");
  return value == null ? "" : String(value);
}

async function attemptSend(entry, item, deps) {
  const secret = await secretValue(entry, deps);
  const options = { secret, fetch: deps.fetch, timeoutMs: deps.timeoutMs };
  try {
    return await (entry.channel === "cloud" ? cloud(entry, item, options) : evolution(entry, item, options));
  } catch (err) {
    // Il segreto serve solo a toglierlo dal messaggio: non esce da qui.
    err.secret = secret;
    throw err;
  }
}

// ---------------------------------------------------------------- worker

const oldest = (a, b) => (Number(a.id.slice(1)) || 0) - (Number(b.id.slice(1)) || 0);
const RECOVER_MS = 5 * 60_000;

function warnText(key, entry, queued, ms) {
  const when = new Date(ms);
  const day = when.toLocaleDateString("it-IT", { day: "numeric", month: "short" });
  const time = when.toTimeString().slice(0, 5);
  return `yano: WhatsApp ${key}: tetto di ${entry.dailyCap} messaggi al giorno raggiunto, ${queued} in coda (${day}, ${time}).\n`
    + "I messaggi restano in coda e ripartono domani. Per volumi più alti passa al canale ufficiale\n"
    + `(WhatsApp Business, Cloud API), dal terminale: yano whatsapp setup ${key} --channel cloud`;
}

// Ogni scrittura della coda passa dal lock breve, anche dentro il `send.lock`: `enqueue` non prende
// il `send.lock` (contratto D), quindi senza questo un accodamento concorrente perderebbe una
// transizione o riporterebbe a `queued` una voce gia' in `sending` (doppio invio).
async function mutateQueue(key, deps, fn) {
  return withQueueLock(key, deps, () => {
    const q = loadQueue(key, deps.now ?? Date.now);
    const out = fn(q);
    saveQueue(key, q);
    return out;
  });
}

function limitEvent(key, entry, queued) {
  return {
    type: "notify", event: "whatsapp_limit", project: key, channel: entry.channel,
    dailyCap: entry.dailyCap, queued,
    command: `yano whatsapp setup ${key} --channel cloud`,
    reason: "tetto giornaliero raggiunto: passa al canale ufficiale",
  };
}

async function runProject({ key, entry, opts, today }) {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? console.log;

  // 1-2. giorno nuovo, crash di una voce `sending`, avviso di tetto: transizioni senza consegna.
  const phase = await mutateQueue(key, opts, (q) => {
    const at = nowMs(now);
    if (q.day !== today) {
      q.day = today;
      q.sentToday = 0;
      q.lastAttemptAt = null;
      q.limitWarn = { day: today, state: "none" };
    }
    for (const item of q.items) {
      if (item.status !== "sending") continue;
      if (at - Date.parse(item.claimedAt ?? 0) < RECOVER_MS) continue;
      item.status = "queued";
      item.claimedAt = null;
      item.attempts += 1;
      item.nextAttemptAt = iso(at);
      audit(key, { id: item.id, event: "requeued", phone: item.to, reason: "crash durante l'invio" });
    }
    const queued = q.items.filter((i) => i.status === "queued");
    if (q.limitWarn.day !== today) q.limitWarn = { day: today, state: "none" };
    const blocked = entry.enabled !== false && q.sentToday >= entry.dailyCap && queued.length > 0;
    let emit = null;
    if (!blocked) {
      if (q.limitWarn.state !== "none") q.limitWarn = { day: today, state: "none" };
    } else if (q.limitWarn.state === "none") {
      q.limitWarn = {
        day: today, state: "pending", text: warnText(key, entry, queued.length, at),
        attempts: 0, nextTryAt: null, lastError: null, deliveredAt: null,
      };
      emit = limitEvent(key, entry, queued.length);
    }
    return {
      emit,
      warn: { state: q.limitWarn.state, text: q.limitWarn.text, nextTryAt: q.limitWarn.nextTryAt ?? null },
      queued: queued.length,
    };
  });
  if (phase.emit) {
    try { await opts.emit?.(phase.emit); } catch (err) { log(`whatsapp ${key}: evento non emesso: ${sanitize(err.message, entry)}`); }
    audit(key, { event: "limit_warn", phone: null, reason: `queued: ${phase.queued}` });
  }

  // 3-4. consegna dell'avviso: solo con Telegram configurato e te assente, stato scritto prima.
  if (phase.warn.state === "pending") {
    const due = !phase.warn.nextTryAt || Date.parse(phase.warn.nextTryAt) <= nowMs(now);
    const canDeliver = !!(opts.configured?.() && opts.away?.() && typeof opts.deliver === "function");
    if (due && canDeliver) {
      let error = null;
      try { await opts.deliver(phase.warn.text); } catch (err) { error = err; }
      await mutateQueue(key, opts, (q) => {
        if (q.limitWarn?.state !== "pending") return;
        if (!error) {
          q.limitWarn = { ...q.limitWarn, state: "delivered", deliveredAt: iso(nowMs(now)), lastError: null };
        } else {
          const attempts = (q.limitWarn.attempts ?? 0) + 1;
          q.limitWarn = {
            ...q.limitWarn, attempts, lastError: sanitize(error.message, entry, error.secret),
            nextTryAt: iso(nowMs(now) + Math.min(60_000 * 2 ** (attempts - 1), 30 * 60_000)),
          };
        }
      });
      audit(key, { event: error ? "limit_warn_failed" : "limit_warn_delivered", phone: null, reason: error ? sanitize(error.message, entry, error.secret) : "telegram" });
    }
  }

  // 5. claim atomico: consenso ricontrollato sotto il `send.lock`, cap e intervallo sotto il lock
  //    breve. La voce in volo non viene toccata da nessun accodamento concorrente.
  const recipients = loadRecipients(key);
  const claim = await mutateQueue(key, opts, (q) => {
    const at = nowMs(now);
    if (entry.enabled === false || q.sentToday >= entry.dailyCap) return { attempt: false };
    const lastAttempt = q.lastAttemptAt ? Date.parse(q.lastAttemptAt) : null;
    if (lastAttempt !== null && at - lastAttempt < entry.intervalSec * 1000) return { attempt: false };
    const candidate = q.items
      .filter((i) => i.status === "queued" && (!i.nextAttemptAt || Date.parse(i.nextAttemptAt) <= at))
      .sort(oldest)[0];
    if (!candidate) return { attempt: false };
    const rec = recipients.items[candidate.to];
    if (!rec?.consentAt || rec.optedOutAt) {
      candidate.status = "blocked";
      candidate.lastError = rec?.consentAt ? "opt-out registrato" : "consenso mancante";
      audit(key, { id: candidate.id, event: "blocked", phone: candidate.to, reason: candidate.lastError });
      return { attempt: true };
    }
    candidate.status = "sending";
    candidate.claimedAt = iso(at);
    candidate.attempts ??= 0;
    q.lastAttemptAt = iso(at); // l'intervallo si misura da qui, anche per i ritentativi
    return { attempt: true, item: { id: candidate.id, to: candidate.to, text: candidate.text } };
  });

  let sent = false;
  if (claim.item) {
    try {
      const { providerId } = await attemptSend(entry, claim.item, opts);
      await mutateQueue(key, opts, (q) => {
        const item = q.items.find((i) => i.id === claim.item.id);
        if (!item) return;
        item.status = "sent";
        item.providerId = providerId;
        item.sentAt = iso(nowMs(now));
        item.lastError = null;
        q.sentToday += 1;
      });
      sent = true;
      audit(key, { id: claim.item.id, event: "sent", phone: claim.item.to });
    } catch (err) {
      const code = Number(err.code) || 0;
      const lastError = sanitize(err.message, entry, err.secret);
      await mutateQueue(key, opts, (q) => {
        const item = q.items.find((i) => i.id === claim.item.id);
        if (!item) return;
        item.lastError = lastError;
        item.claimedAt = null;
        if (code === 429) {
          // 429: si rispetta Retry-After e non si consuma un tentativo.
          item.status = "queued";
          item.nextAttemptAt = iso(nowMs(now) + Math.max(Number(err.retryAfter ?? 60) * 1000, entry.intervalSec * 1000));
        } else if (code >= 400 && code < 500) {
          item.status = "failed";
          item.nextAttemptAt = null;
        } else {
          item.attempts += 1;
          if (item.attempts >= 5) {
            item.status = "failed";
            item.nextAttemptAt = null;
          } else {
            const backoff = Math.min(30_000 * 2 ** (item.attempts - 1), 15 * 60_000);
            item.status = "queued";
            item.nextAttemptAt = iso(nowMs(now) + Math.max(backoff, entry.intervalSec * 1000));
          }
        }
      });
      audit(key, { id: claim.item.id, event: "failed", phone: claim.item.to, reason: lastError });
    }
  }

  return { sent, attempted: claim.attempt, warn: loadQueue(key, now).limitWarn?.state ?? "none" };
}

// Un tick del motore: **una voce** per giro, in sequenza (mai due POST in parallelo). La voce tentata
// chiude il giro, riuscita o no; se fallisce prende `nextAttemptAt`, quindi non occupa i giri
// successivi e gli altri progetti passano.
export async function step(opts = {}) {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? console.log;
  const today = localDay(nowMs(now));
  const cfg = readConfig();
  const results = [];
  let attemptedOne = false;
  for (const key of Object.keys(cfg.projects ?? {}).sort()) {
    if (attemptedOne) break;
    const entry = cfg.projects[key];
    try {
      const release = await acquire(sendLockFile(key), { now, staleMs: 60_000, waitMs: 0, heartbeat: true });
      if (!release) {
        log(`whatsapp ${key}: coda occupata, salto questo giro`);
        continue;
      }
      try {
        const out = await runProject({ key, entry, opts, today });
        if (out.attempted) attemptedOne = true;
        results.push({ key, ...out });
      } finally {
        release();
      }
    } catch (err) {
      log(`whatsapp ${key}: ${sanitize(err.message, entry)}`);
      results.push({ key, error: true });
    }
  }
  return results;
}

// ---------------------------------------------------------------- export per i test

export const _internals = { CHANNELS, loadQueue, saveQueue, loadRecipients, saveRecipients, queueFile, recipientsFile, auditFile, projectDir };

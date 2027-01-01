// Controllo deterministico dei consumi e del contesto. Nessun LLM, nessun effetto: riceve numeri e
// restituisce i problemi trovati. Chi lo chiama (daemon, `yano usage`) decide come mostrarli.
//
// Nato da un guasto vero: la compattazione non scattava (contesti fino a 900k token, 3 compattazioni
// in 1.000 consegne) e nessuno se n'è accorto per settimane. Ogni regola qui sotto è un numero.
import fs from "node:fs";
import path from "node:path";
import { compactTokens } from "./context.mjs";
import { HOME } from "./config.mjs";
import { effectiveLimits, limitsConfig } from "./limits.mjs";
import { addUsage, emptyUsage, formatTokens } from "./usage.mjs";

const envNum = (name, fallback) => {
  const v = process.env[name];
  return /^\s*\d+(\.\d+)?\s*$/.test(String(v ?? "")) ? Number(v) : fallback;
};

// Le sei soglie vengono da config/limits.json passando per effectiveLimits; qui restano solo
// l'adattatore, i fattori (contesto/cache) e i giri di concessione derivati dalle chiavi `rounds`.
export function limits(selector = {}) {
  if (selector === null || selector === undefined) selector = {};
  if (typeof selector !== "object" || Array.isArray(selector)) throw new TypeError("limits: object expected");
  const { task, ...options } = selector;
  const cfg = options.config ?? limitsConfig();
  const eff = applyGrants(effectiveLimits({ ...options, config: cfg }), task, options.role);
  return {
    ...eff,
    threshold: eff.contextTokens,
    // Il contesto vivo oltre questo valore vuol dire che la compattazione non sta lavorando.
    contextFactor: envNum("YANO_LIMIT_CONTEXT_FACTOR", 1.5),
    // Un passo che ha toccato più di (soglia × fattore) senza compattare mai.
    noCompactFactor: envNum("YANO_LIMIT_NOCOMPACT_FACTOR", 2),
    minInferencesForCache: envNum("YANO_LIMIT_CACHE_MIN_INFERENCES", 20),
    cacheMinRatio: envNum("YANO_LIMIT_CACHE_MIN_RATIO", 0.5),
    stepGrantRounds: maxRoundsOf(cfg),
  };
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const UNSAFE_ID = new Set(["__proto__", "prototype", "constructor"]);
const safeId = (v) => typeof v === "string" && !UNSAFE_ID.has(v) && SAFE_ID.test(v);
const maxRoundsOf = (cfg) => Math.max(0, ...Object.values(cfg.fields).flatMap((f) => Object.keys(f.rounds)).map(Number).filter(Number.isFinite));
const grantOf = (task, role, max) => role === undefined ? 0 : Math.min(max, Math.max(0, Math.trunc(Number(task?.stepExtra?.[role]) || 0)));
const taskGrant = (task, max) => Math.min(max, Math.max(0, ...Object.entries(task?.stepExtra ?? {}).filter(([k]) => safeId(k)).map(([, n]) => Math.trunc(Number(n) || 0))));
const selectorFor = (task, role, max) => {
  const r = safeId(role) ? role : undefined;
  return {
    task,
    ...(safeId(task?.team) ? { team: task.team } : {}),
    ...(r !== undefined ? { role: r } : {}),
    round: grantOf(task, r, max),
  };
};
const taskSelector = (task, max) => ({
  task,
  ...(safeId(task?.team) ? { team: task.team } : {}),
  round: taskGrant(task, max),
});
// L'ultimo grant valido per campo sostituisce il tetto base: grant > round/stepExtra > ruolo/team > livello > env.
const applyGrants = (base, task, role) => {
  const chosen = new Map();
  for (const grant of Array.isArray(task?.grants) ? task.grants : []) {
    if (typeof grant?.field !== "string" || !Number.isFinite(grant.to)) continue;
    if (grant.field !== "taskTokens" && grant.role !== role) continue;
    chosen.set(grant.field, grant.to);
  }
  if (chosen.size === 0) return base;
  const legacyExtra = Math.max(0, Number(task?.extraTokens) || 0);
  const out = { ...base };
  for (const [field, to] of chosen) {
    if (!Object.hasOwn(out, field)) continue;
    out[field] = to - (field === "taskTokens" ? legacyExtra : 0);
  }
  if (Object.hasOwn(out, "contextTokens")) out.threshold = out.contextTokens;
  return out;
};
const limFor = (lim, task, role, cfg, max) => applyGrants(lim ?? limits({ ...selectorFor(task, role, max), config: cfg }), task, role);
const roleOfStep = (task, stepId) => task.playbook?.steps?.find((d) => d.id === stepId)?.role
  ?? (task.history ?? []).filter((h) => h.step === stepId && h.role).at(-1)?.role ?? stepId;
const taskCap = (lim, task) => lim.taskTokens + Math.max(0, Number(task?.extraTokens) || 0);

// Il contesto di una inferenza = quello che il modello ha letto (nuovo + cache) più quello che ha scritto.
export const readTokens = (u = {}) => (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
export const totalTokens = (u = {}) => readTokens(u) + (u.output ?? 0);
// Per i tetti: i token riletti dalla cache costano circa un decimo (YANO_CACHE_WEIGHT), quindi pesano meno.
// Un passo con tanti giri sullo stesso contesto non sfora per ciò che costa poco.
export const weightedTokens = (u = {}) => (u.input ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0) + Math.round((u.cacheRead ?? 0) * envNum("YANO_CACHE_WEIGHT", 0.1));

const finding = (key, severity, text, extra = {}) => ({ key, severity, text, ...extra });
const k = formatTokens;

/**
 * Regole sul conteggio di un solo passo (o di una parte): vale per i dati chiusi e per quelli vivi.
 * `who` è come si chiama nel messaggio ("t5 passo backend").
 */
export function checkUsage(who, usage, lim = limits(), { live = false, cacheExpected = true, stepRules = true } = {}) {
  const out = [];
  const u = usage ?? emptyUsage();
  const ctx = u.maxContext ?? 0;
  if (live && ctx > lim.threshold * lim.contextFactor) {
    out.push(finding(`context:${who}`, "alta", `${who}: contesto a ${k(ctx)} token, la soglia di compattazione è ${k(lim.threshold)}. La compattazione non sta scattando.`, { rule: "context" }));
  }
  if (!live && ctx > lim.threshold * lim.noCompactFactor && !(u.compactions > 0)) {
    out.push(finding(`nocompact:${who}`, "alta", `${who}: contesto arrivato a ${k(ctx)} token senza nessuna compattazione (soglia ${k(lim.threshold)}).`, { rule: "nocompact" }));
  }
  // L'orchestratore è un agente di lunga vita, non un passo: i tetti "per passo" non hanno senso (lo limita il budget orario).
  if (stepRules && (u.compactions ?? 0) > lim.compactions) {
    out.push(finding(`compactions:${who}`, "media", `${who}: ${u.compactions} compattazioni in un passo (limite ${lim.compactions}), gira a vuoto: il riassunto non basta a ripartire.`, { rule: "compactions" }));
  }
  if (stepRules && (u.inferences ?? 0) > lim.stepInferences) {
    out.push(finding(`inferences:${who}`, "media", `${who}: ${u.inferences} inferenze in un passo (limite ${lim.stepInferences}).`, { rule: "inferences" }));
  }
  if (stepRules && weightedTokens(u) > lim.stepTokens) {
    out.push(finding(`tokens:${who}`, "alta", `${who}: ${k(weightedTokens(u))} token in un passo (limite ${k(lim.stepTokens)}).`, { rule: "tokens" }));
  }
  const read = readTokens(u);
  if (cacheExpected && (u.inferences ?? 0) >= lim.minInferencesForCache && read > 0 && (u.cacheRead ?? 0) / read < lim.cacheMinRatio) {
    const pct = Math.round(((u.cacheRead ?? 0) / read) * 100);
    out.push(finding(`cache:${who}`, "alta", `${who}: solo il ${pct}% dei token letti viene dalla cache (minimo ${Math.round(lim.cacheMinRatio * 100)}%). Il modello non usa la cache o la sessione cambia account.`, { rule: "cache" }));
  }
  return out;
}

/** Battiti vivi degli agenti: id → { usage, ctx, model, busy }. Solo gli agenti al lavoro contano. */
export function checkLive(beats, lim, noCache = () => false, tasks) {
  let chosenLim = lim;
  if (Array.isArray(lim) || lim instanceof Map) { tasks = lim; chosenLim = undefined; }
  const cfg = chosenLim ? null : limitsConfig();
  const max = cfg ? maxRoundsOf(cfg) : 0;
  const list = tasks instanceof Map ? [...tasks.values()] : [...(tasks ?? [])];
  const byId = new Map(list.map((t) => [t.id, t]));
  const out = [];
  for (const [id, b] of beats ?? []) {
    if (!b?.busy || !b.usage) continue;
    const live = { ...b.usage, maxContext: Math.max(b.usage.maxContext ?? 0, b.ctx ?? 0) };
    const at = String(id).lastIndexOf(".");
    const task = byId.get(at < 0 ? id : String(id).slice(0, at));
    const role = at < 0 ? undefined : String(id).slice(at + 1);
    const current = limFor(chosenLim, task, id === "orchestrator" || at < 0 ? undefined : role, cfg, max);
    out.push(...checkUsage(id, live, current, { live: true, cacheExpected: !noCache(b.model), stepRules: id !== "orchestrator" }));
  }
  return out;
}

/**
 * Tetti duri: oltre i limiti del livello/giro selezionato l'agente al lavoro si ferma.
 * Il resto di questo file avvisa soltanto; qui si smette di spendere. Numeri e soglie, nessun LLM.
 * Ritorna [{ id, taskId, role, why }] degli agenti da fermare.
 */
export function hardStops(beats, tasks, lim) {
  const cfg = lim ? null : limitsConfig();
  const max = cfg ? maxRoundsOf(cfg) : 0;
  const byId = new Map([...(tasks ?? [])].map((t) => [t.id, t]));
  const out = [];
  // Metadati del livello pertinente all'osservato (L0-L3): letti solo al primo stop di token, mai
  // usati per decidere lo stop. Per un taskTokens il ruolo non entra nella scelta del tetto.
  let ladder = null;
  const levelMeta = (field, observed, task, role) => {
    if (!ladder) { const c = cfg ?? limitsConfig(); ladder = { c, max: maxRoundsOf(c) }; }
    const { task: _t, round: _r, ...sel } = role === undefined ? taskSelector(task, ladder.max) : selectorFor(task, role, ladder.max);
    const cap = (i) => effectiveLimits({ ...sel, level: `L${i}`, config: ladder.c })[field];
    let level = 1;
    if (observed > cap(0)) {
      level = 3;
      for (const i of [1, 2, 3]) if (observed < cap(i)) { level = i; break; }
    }
    return { field, observed, from: cap(level - 1), ceiling: cap(level) };
  };
  for (const [id, b] of beats ?? []) {
    if (!b?.busy || !b.usage) continue;
    const [taskId, role] = String(id).split(".");
    const task = byId.get(taskId);
    if (!task || task.status !== "running" || !task.assignments?.[role]) continue;
    const u = b.usage;
    const now = weightedTokens(u);
    const current = limFor(lim, task, role, cfg, max);
    let why = null;
    let kind = "step";
    let meta = null;
    const step = task.assignments[role].step;
    if (now > current.stepTokens) {
      why = `${k(now)} token in un passo (tetto ${k(current.stepTokens)})`;
      meta = levelMeta("stepTokens", now, task, role);
    }
    else if (step === "plan" && (u.inferences ?? 0) > current.planInferences) why = `${u.inferences} inferenze nel piano (tetto ${current.planInferences}): un piano non deve girare a vuoto`;
    else if ((u.compactions ?? 0) > current.compactions) why = `${u.compactions} compattazioni in un passo (tetto ${current.compactions}): il riassunto non basta a ripartire, si divide il lavoro`;
    else if ((u.inferences ?? 0) > current.stepInferences) why = `${u.inferences} inferenze in un passo (tetto ${current.stepInferences})`;
    else {
      let sum = now;
      for (const s of Object.values(task.steps ?? {})) if (s?.usage) sum += weightedTokens(s.usage);
      const cap = taskCap(current, task);
      if (sum > cap) { why = `${k(sum)} token in tutto il task (tetto ${k(cap)})`; kind = "task"; meta = levelMeta("taskTokens", sum, task, undefined); }
    }
    if (why) out.push({ id, taskId, role, why, kind, ...meta });
  }
  return out;
}

/** Il task è già oltre il tetto (somma pesata dei passi, con le proroghe)? Ritorna il motivo o null. */
export function taskCapReason(task, lim) {
  if (!task || task.status !== "running") return null;
  const cfg = lim ? null : limitsConfig();
  const max = cfg ? maxRoundsOf(cfg) : 0;
  const current = applyGrants(lim ?? limits({ ...taskSelector(task, max), config: cfg }), task, undefined);
  let sum = 0;
  for (const st of Object.values(task.steps ?? {})) if (st?.usage) sum += weightedTokens(st.usage);
  const cap = taskCap(current, task);
  return sum > cap ? `${k(sum)} tokens in the whole task (cap ${k(cap)})` : null;
}

/** Task su disco: passi chiusi (nessuna regola "vivo") e somma del task. */
export function checkTasks(tasks, lim, noCache = () => false) {
  const cfg = lim ? null : limitsConfig();
  const max = cfg ? maxRoundsOf(cfg) : 0;
  const out = [];
  for (const task of tasks ?? []) {
    let sum = emptyUsage();
    for (const [stepId, step] of Object.entries(task.steps ?? {})) {
      if (!step?.usage) continue;
      sum = addUsage(sum, step.usage);
      // I passi già giudicati non si riaccusano a ogni giro: solo l'ultima risposta di chi ha lavorato.
      const model = (task.history ?? []).filter((h) => h.step === stepId && h.models?.length).at(-1)?.models?.[0];
      const current = limFor(lim, task, roleOfStep(task, stepId), cfg, max);
      out.push(...checkUsage(`${task.id} passo ${stepId}`, step.usage, current, { live: false, cacheExpected: !noCache(model) }));
    }
    const total = lim ?? limits({ ...taskSelector(task, max), config: cfg });
    const cap = taskCap(total, task);
    if (weightedTokens(sum) > cap) {
      out.push(finding(`task:${task.id}`, "alta", `${task.id}: ${k(weightedTokens(sum))} token in tutto il task (limite ${k(cap)}).`, { rule: "task" }));
    }
  }
  return out;
}

// Tabella per ruolo di un insieme di task: serve a `yano usage`.
export function byRole(tasks) {
  const rows = new Map();
  for (const task of tasks ?? []) {
    for (const h of task.history ?? []) {
      if (!h.usage || !h.role) continue;
      const r = rows.get(h.role) ?? { role: h.role, deliveries: 0, usage: emptyUsage() };
      r.deliveries += 1;
      r.usage = addUsage(r.usage, h.usage);
      rows.set(h.role, r);
    }
  }
  return [...rows.values()].map((r) => ({
    ...r,
    avgReadPerInference: r.usage.inferences ? Math.round(readTokens(r.usage) / r.usage.inferences) : 0,
    cacheRatio: readTokens(r.usage) ? r.usage.cacheRead / readTokens(r.usage) : 0,
  })).sort((a, b) => weightedTokens(b.usage) - weightedTokens(a.usage));
}

// ---- stato su file: i problemi aperti, con la prima volta che si sono visti ------------------------
export const stateFile = (home = HOME) => path.join(home, "consumption.json");
export function readState(home = HOME) {
  try { return JSON.parse(fs.readFileSync(stateFile(home), "utf8")); } catch { return { at: null, findings: [] }; }
}

/**
 * Unisce i problemi di adesso con quelli già visti: `since` resta la prima volta; quelli spariti escono.
 * Ritorna { findings, opened, closed } (chiavi) così il daemon avvisa solo quando qualcosa si apre.
 */
export function reconcile(previous, current, now = Date.now()) {
  const before = new Map((previous?.findings ?? []).map((f) => [f.key, f]));
  const seen = new Set();
  const findings = [];
  const opened = [];
  for (const f of current) {
    if (seen.has(f.key)) continue;
    seen.add(f.key);
    const old = before.get(f.key);
    findings.push({ ...f, since: old?.since ?? now });
    if (!old) opened.push(f);
  }
  const closed = [...before.keys()].filter((key) => !seen.has(key));
  return { findings, opened, closed };
}

export function writeState(state, home = HOME) {
  const file = stateFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), findings: state.findings }, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

export const summaryLine = (state) => {
  const n = state?.findings?.length ?? 0;
  return n ? `consumi: ${n} problemi aperti (yano usage)` : "usage: no problem";
};

// Modelli che per natura non usano la cache (yano non li accusa): sottostringhe del nome.
export const noCacheModels = () => (process.env.YANO_NOCACHE_MODELS ?? "inkling").split(",").map((x) => x.trim()).filter(Boolean);
export const isNoCache = (model, list = noCacheModels()) => !!model && list.some((x) => String(model).includes(x));
const stamp = (v) => (typeof v === "number" ? v : Date.parse(v ?? "") || 0);

/** Un giro completo: legge battiti e task, aggiorna il file di stato, avvisa una volta per giro. */
export function tick({ beats, tasks, notifier, log = () => {}, home = HOME, now = Date.now(), lim }) {
  // Solo il lavoro di adesso: task in corso o attivi nelle ultime 24 ore (i vecchi non si riaccusano).
  const recent = [...tasks].filter((t) => t.status === "running" || (t.history ?? []).some((h) => now - stamp(h.since) < 24 * 3600_000));
  const found = [...checkLive(beats, lim, isNoCache, recent), ...checkTasks(recent, lim, isNoCache)];
  const r = reconcile(readState(home), found, now);
  writeState(r, home);
  for (const f of r.opened) log(`consumi: ${f.text}`);
  // Su Telegram solo ciò che costa davvero: il resto sta in `yano usage` e nel log.
  const loud = r.opened.filter((f) => f.severity === "alta");
  if (loud.length && notifier) {
    const top = loud.slice(0, 5);
    const more = loud.length - top.length;
    notifier.raise("usage:new", `yano: ${loud.length} problemi di consumo o contesto:\n${top.map((f) => `• ${f.text}`).join("\n")}${more > 0 ? `\n… e altri ${more} (yano usage)` : ""}`);
  }
  return r;
}

/**
 * Budget dell'orchestratore a finestra mobile: nessun incarico lo limita, quindi se gira a vuoto
 * (215 inferenze in un'ora, 12M token) lo ferma questo. `samples` = [{ at, tokens }] con i token
 * cumulativi del processo; un calo (riavvio) riparte da zero. Restituisce i token spesi nella finestra.
 */
export function orchestratorSpent(samples = [], { now = Date.now(), windowMs = 3600000 } = {}) {
  let sum = 0;
  let prev = null;
  for (const s of samples) {
    if (prev && s.at >= now - windowMs) sum += s.tokens >= prev.tokens ? s.tokens - prev.tokens : s.tokens;
    prev = s;
  }
  return sum;
}
export const orchestratorBudget = () => envNum("YANO_ORCH_HOURLY_TOKENS", 3000000);

// Controllo deterministico dei consumi e del contesto. Nessun LLM, nessun effetto: riceve numeri e
// restituisce i problemi trovati. Chi lo chiama (daemon, `yano usage`) decide come mostrarli.
//
// Nato da un guasto vero: la compattazione non scattava (contesti fino a 900k token, 3 compattazioni
// in 1.000 consegne) e nessuno se n'è accorto per settimane. Ogni regola qui sotto è un numero.
import fs from "node:fs";
import path from "node:path";
import { compactTokens } from "./context.mjs";
import { HOME } from "./config.mjs";
import { addUsage, emptyUsage, formatTokens } from "./usage.mjs";

const envNum = (name, fallback) => {
  const v = process.env[name];
  return /^\s*\d+(\.\d+)?\s*$/.test(String(v ?? "")) ? Number(v) : fallback;
};

// I limiti si leggono a ogni controllo: cambiare una variabile vale al giro dopo.
export function limits(threshold = compactTokens()) {
  return {
    threshold,
    // Il contesto vivo oltre questo valore vuol dire che la compattazione non sta lavorando.
    contextFactor: envNum("YANO_LIMIT_CONTEXT_FACTOR", 1.5),
    // Un passo che ha toccato più di (soglia × fattore) senza compattare mai.
    noCompactFactor: envNum("YANO_LIMIT_NOCOMPACT_FACTOR", 2),
    minInferencesForCache: envNum("YANO_LIMIT_CACHE_MIN_INFERENCES", 20),
    cacheMinRatio: envNum("YANO_LIMIT_CACHE_MIN_RATIO", 0.5),
    stepInferences: envNum("YANO_LIMIT_STEP_INFERENCES", 150),
    stepTokens: envNum("YANO_LIMIT_STEP_TOKENS", 8_000_000),
    taskTokens: envNum("YANO_LIMIT_TASK_TOKENS", 30_000_000),
    // Un passo che ricompatta più spesso di così gira a vuoto: il riassunto non basta a ripartire.
    stepCompactions: envNum("YANO_LIMIT_STEP_COMPACTIONS", 8),
    // Tetto duro: oltre queste compattazioni (più una per ogni milione di proroga) il passo si ferma e decide il capo.
    hardCompactions: envNum("YANO_HARD_COMPACTIONS", 6),
    // Il piano è un passo di sola lettura e decisione: oltre questo numero di inferenze gira a vuoto.
    planInferences: envNum("YANO_LIMIT_PLAN_INFERENCES", 80),
    // Concessioni automatiche per passo: a ogni tetto di passo raggiunto il motore concede un giro in più (fino a questo numero)
    // prima di passare al capo. Ogni giro aggiunge una quota dei tetti di passo.
    stepGrantRounds: envNum("YANO_STEP_GRANT_ROUNDS", 3),
    stepGrantShare: envNum("YANO_STEP_GRANT_SHARE", 0.5),
  };
}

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
  if (stepRules && (u.compactions ?? 0) > lim.stepCompactions) {
    out.push(finding(`compactions:${who}`, "media", `${who}: ${u.compactions} compattazioni in un passo, gira a vuoto: il riassunto non basta a ripartire.`, { rule: "compactions" }));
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
export function checkLive(beats, lim = limits(), noCache = () => false) {
  const out = [];
  for (const [id, b] of beats ?? []) {
    if (!b?.busy || !b.usage) continue;
    const live = { ...b.usage, maxContext: Math.max(b.usage.maxContext ?? 0, b.ctx ?? 0) };
    out.push(...checkUsage(id, live, lim, { live: true, cacheExpected: !noCache(b.model), stepRules: id !== "orchestrator" }));
  }
  return out;
}

/**
 * Tetti duri: oltre i limiti di controllo (× YANO_HARD_FACTOR, 1 di norma: blocco a 100%) l'agente al lavoro si ferma.
 * Il resto di questo file avvisa soltanto; qui si smette di spendere. Numeri e soglie, nessun LLM.
 * Ritorna [{ id, taskId, role, why }] degli agenti da fermare.
 */
export function hardStops(beats, tasks, lim = limits()) {
  const mult = envNum("YANO_HARD_FACTOR", 1);
  const byId = new Map([...(tasks ?? [])].map((t) => [t.id, t]));
  const out = [];
  for (const [id, b] of beats ?? []) {
    if (!b?.busy || !b.usage) continue;
    const [taskId, role] = String(id).split(".");
    const task = byId.get(taskId);
    if (!task || task.status !== "running" || !task.assignments?.[role]) continue;
    const u = b.usage;
    const now = weightedTokens(u);
    // Giri di concessione già dati a questo passo: ognuno alza i tetti di passo di una quota dei valori base.
    const grants = Math.max(0, Number(task.stepExtra?.[role]) || 0);
    const gm = 1 + grants * lim.stepGrantShare;
    let why = null;
    let kind = "step";
    // Ricerca e progettazione leggono molto prima di scrivere: tetto per passo doppio (il tetto del task resta lo stesso).
    const stepCap = lim.stepTokens * mult * gm * (/^(researcher|architect|designer)$/.test(role) ? 2 : 1);
    if (now > stepCap) why = `${k(now)} token in un passo (tetto ${k(stepCap)})`;
    else if (task.assignments[role].step === "plan" && (u.inferences ?? 0) > lim.planInferences * mult * gm + 40 * Math.floor(Math.max(0, Number(task.extraTokens) || 0) / 1_000_000)) why = `${u.inferences} inferenze nel piano (tetto ${Math.round(lim.planInferences * mult)}, +40 per milione di proroga): un piano non deve girare a vuoto`;
    else if ((u.compactions ?? 0) > Math.round(lim.hardCompactions * gm) + Math.floor(Math.max(0, Number(task.extraTokens) || 0) / 1_000_000)) why = `${u.compactions} compattazioni in un passo (tetto ${lim.hardCompactions}): il riassunto non basta a ripartire, si divide il lavoro`;
    else if ((u.inferences ?? 0) > lim.stepInferences * mult * gm) why = `${u.inferences} inferenze in un passo (tetto ${Math.round(lim.stepInferences * mult * gm)})`;
    else {
      let sum = now;
      for (const s of Object.values(task.steps ?? {})) if (s?.usage) sum += weightedTokens(s.usage);
      const cap = lim.taskTokens * mult + Math.max(0, Number(task.extraTokens) || 0);
      if (sum > cap) { why = `${k(sum)} token in tutto il task (tetto ${k(cap)})`; kind = "task"; }
    }
    if (why) out.push({ id, taskId, role, why, kind });
  }
  return out;
}

/** Il task è già oltre il tetto (somma pesata dei passi, con le proroghe)? Ritorna il motivo o null. */
export function taskCapReason(task, lim = limits()) {
  if (!task || task.status !== "running") return null;
  const mult = envNum("YANO_HARD_FACTOR", 1);
  let sum = 0;
  for (const st of Object.values(task.steps ?? {})) if (st?.usage) sum += weightedTokens(st.usage);
  const cap = lim.taskTokens * mult + Math.max(0, Number(task.extraTokens) || 0);
  return sum > cap ? `${k(sum)} token in tutto il task (tetto ${k(cap)})` : null;
}

/** Task su disco: passi chiusi (nessuna regola "vivo") e somma del task. */
export function checkTasks(tasks, lim = limits(), noCache = () => false) {
  const out = [];
  for (const task of tasks ?? []) {
    let sum = emptyUsage();
    for (const [stepId, step] of Object.entries(task.steps ?? {})) {
      if (!step?.usage) continue;
      sum = addUsage(sum, step.usage);
      // I passi già giudicati non si riaccusano a ogni giro: solo l'ultima risposta di chi ha lavorato.
      const model = (task.history ?? []).filter((h) => h.step === stepId && h.models?.length).at(-1)?.models?.[0];
      out.push(...checkUsage(`${task.id} passo ${stepId}`, step.usage, lim, { live: false, cacheExpected: !noCache(model) }));
    }
    if (weightedTokens(sum) > lim.taskTokens) {
      out.push(finding(`task:${task.id}`, "alta", `${task.id}: ${k(weightedTokens(sum))} token in tutto il task (limite ${k(lim.taskTokens)}).`, { rule: "task" }));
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
  return n ? `consumi: ${n} problemi aperti (yano usage)` : "consumi: nessun problema";
};

// Modelli che per natura non usano la cache (yano non li accusa): sottostringhe del nome.
export const noCacheModels = () => (process.env.YANO_NOCACHE_MODELS ?? "inkling").split(",").map((x) => x.trim()).filter(Boolean);
export const isNoCache = (model, list = noCacheModels()) => !!model && list.some((x) => String(model).includes(x));
const stamp = (v) => (typeof v === "number" ? v : Date.parse(v ?? "") || 0);

/** Un giro completo: legge battiti e task, aggiorna il file di stato, avvisa una volta per giro. */
export function tick({ beats, tasks, notifier, log = () => {}, home = HOME, now = Date.now(), lim = limits() }) {
  // Solo il lavoro di adesso: task in corso o attivi nelle ultime 24 ore (i vecchi non si riaccusano).
  const recent = [...tasks].filter((t) => t.status === "running" || (t.history ?? []).some((h) => now - stamp(h.since) < 24 * 3600_000));
  const found = [...checkLive(beats, lim, isNoCache), ...checkTasks(recent, lim, isNoCache)];
  const r = reconcile(readState(home), found, now);
  writeState(r, home);
  for (const f of r.opened) log(`consumi: ${f.text}`);
  if (r.opened.length && notifier) {
    const top = [...r.opened].sort((a, b) => (a.severity === "alta" ? 0 : 1) - (b.severity === "alta" ? 0 : 1)).slice(0, 5);
    const more = r.opened.length - top.length;
    notifier.raise("usage:new", `yano: ${r.opened.length} problemi di consumo o contesto:\n${top.map((f) => `• ${f.text}`).join("\n")}${more > 0 ? `\n… e altri ${more} (yano usage)` : ""}`);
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

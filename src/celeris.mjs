// Celeris: decisioni veloci (sì/no, scelta) in uscita dal motore. Unico punto che parla col
// servizio: scrubbing prima dell'invio, ripiego sempre al comportamento di oggi, registro in
// $YANO_HOME. Contratto: docs/api-contract.md §«Celeris nel motore».
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOME, ROOT } from "./config.mjs";
import * as env from "./env.mjs";
import { redact, secretLike } from "./diary.mjs";
import { git } from "./git.mjs";

const MODEL = "celeris-1.1-decision";
const MAX_STATE = 8000;
const TIMEOUT_MS = 1200;

export const configFile = path.join(HOME, "celeris.json");
export const rowFile = path.join(HOME, "celeris.jsonl");
export const outcomeFile = path.join(HOME, "celeris-outcomes.jsonl");

// Set chiuso: nessun altro punto del motore può chiedere una decisione.
export const USES = {
  advisor: { question: "advise", type: "noul", instructions: "Una consulenza di un modello piu forte sbloccherebbe questo passo.", threshold: 0.85 },
  route: { question: "route", type: "noul", instructions: "Serve subito il modello piu forte per questo passo?", threshold: 0.85 },
  watchdog: { question: "state", type: "choice", options: ["working", "idle", "stuck"], instructions: "Lo stato vero dell'agente.", threshold: 0.8 },
  toolout: { question: "cause", type: "noul", instructions: "Questa riga e la causa del guasto?", threshold: 0.7 },
  triage: { question: "kind", type: "choice", options: ["difetto", "instabile", "ambiente"], instructions: "Perche la suite e rossa.", threshold: 0.85 },
  // Quale assegnazione di modelli ai ruoli. Le opzioni sono già valide (regole d'indipendenza verificate dal
  // codice): Celeris sceglie solo tra quelle, mai fuori. Le etichette A, B, C… le passa chi chiama.
  assign: { question: "assign", type: "choice", options: ["A", "B"], instructions: "Quale assegnazione di modelli ai ruoli e la piu adatta e conveniente per il lavoro di sviluppo.", threshold: 0.6 },
};

export const DEFAULTS = {
  version: 1,
  shadow: true,
  projects: [],
  uses: Object.fromEntries(Object.entries(USES).map(([use, u]) => [use, { enabled: false, threshold: u.threshold }])),
  caps: { callsPerDay: 2000, inputTokensPerDay: 2_000_000, usdPerDay: 0.05 },
  price: { usdPerMillionInputTokens: 0.004, strongUsdPerMillionTokens: null, source: "docs.celeris.ai/pricing (2026-11-30)" },
};

export const config = () => ({ ...structuredClone(DEFAULTS), ...(fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, "utf8")) : {}) });

export function save(cfg) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ ...DEFAULTS, ...cfg }, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(configFile, 0o600);
  return config();
}

export const key = () => env.get("CELERIS_API_KEY");
const baseUrl = () => (env.get("CELERIS_BASE_URL") || "https://inference.celeris.ai/celeris-1-decision").replace(/\/+$/, "");
const day = (d) => d.toLocaleDateString("sv-SE");

// --- Oscuramento: segreti noti (diary) sopra i pattern di dati personali (contratto D) ---
const PII = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  [/(^|[\s"'(])@[A-Za-z0-9_]{2,}/g, "$1[utente]"],
  [/(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^/\\\s"']+/g, "~"],
  [/\b\d{11,}\b/g, "[numero]"],
  [/\b(?:10\.\d{1,3}|127\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2}\b/g, "[ip]"],
  [/(https?:\/\/[^\s?#]+)\?[^\s]*/g, "$1"],
];

// Taglio su un confine di riga: una riga sola più lunga del tetto non si può tagliare con
// certezza (potrebbe spezzare un token), quindi non parte affatto (too_big).
export function scrub(text) {
  let out = redact(String(text ?? ""));
  let scrubbed = 0;
  for (const [re, to] of PII) out = out.replace(re, (...args) => { scrubbed += 1; return typeof to === "string" ? to : to(...args); });
  const firstBreak = out.indexOf("\n");
  const longestLine = out.split("\n").reduce((n, l) => Math.max(n, l.length), firstBreak < 0 ? out.length : 0);
  let tooBig = false;
  if (out.length > MAX_STATE) {
    const head = out.slice(0, MAX_STATE);
    const nl = head.lastIndexOf("\n");
    if (nl < MAX_STATE / 2 || longestLine > MAX_STATE) tooBig = true;
    else out = `${head.slice(0, nl)}\n[… tagliato …]`;
  }
  if (!tooBig && secretLike(out)) tooBig = true;
  return { text: out, scrubbed, tooBig };
}

// L'hash è dello stato già oscurato: su un segreto in chiaro permetterebbe di confermarlo.
const hash = (text) => crypto.createHash("sha256").update(redact(String(text))).digest("hex").slice(0, 12);

// Contratto §F: oltre 50 MB il registro diventa `.1` (il precedente `.1` si butta).
const ROTATE_BYTES = 50 * 1024 * 1024;
export function rotateIfBig(file, maxBytes = ROTATE_BYTES) {
  let size;
  try { size = fs.statSync(file).size; } catch { return false; }
  if (size <= maxBytes) return false;
  fs.rmSync(`${file}.1`, { force: true });
  fs.renameSync(file, `${file}.1`);
  return true;
}

function append(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  rotateIfBig(file);
  fs.appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* già a posto */ }
}

const readRows = (file) => {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
};

// Una sola riga per motivo di ripiego, sempre: il testo dello stato non entra mai nel registro.
function record(base, cfg, extra) {
  const row = {
    id: base.id, at: base.at, use: base.use, mode: base.mode, allowed: false,
    fallback: null, decision: null, prob: null, confidence: null, latencyMs: 0,
    inputTokens: 0, outputTokens: 0, price: { usdPerMillionInputTokens: cfg.price.usdPerMillionInputTokens, source: cfg.price.source },
    costUsd: 0, stateHash: hash(base.state), stateChars: String(base.state).length, scrubbed: 0,
    ...extra,
  };
  append(rowFile, row);
  return row;
}

// Fail-closed: senza un progetto dichiarato non si chiama nessuno.
const projectAllowed = (cfg, project) => Boolean(project) && (isOwnRepo(project) || cfg.projects.includes(String(project)));

// Stessa regola di selfupdate.isOwnRepo, senza importare health/broker: questo modulo gira anche
// dentro i container, dove quelle dipendenze non ci sono. `toplevel` è una riga di git.
const top = (dir) => {
  try { return fs.realpathSync(git(dir, "rev-parse", "--show-toplevel")); } catch { return null; }
};
const isOwnRepo = (project) => {
  const mine = top(ROOT);
  const theirs = top(project);
  return !!mine && !!theirs && mine === theirs;
};

function overCap(cfg, now) {
  const today = day(now());
  // Solo le chiamate contano: le righe di evento (es. force) non consumano il tetto.
  const rows = readRows(rowFile).filter((r) => r.mode && r.at && day(new Date(r.at)) === today);
  const tokens = rows.reduce((n, r) => n + (r.inputTokens ?? 0), 0);
  const usd = rows.reduce((n, r) => n + (r.costUsd ?? 0), 0);
  return rows.length >= cfg.caps.callsPerDay || tokens >= cfg.caps.inputTokensPerDay || usd >= cfg.caps.usdPerDay;
}

const STATUS_FALLBACK = { 400: "bad_request", 422: "bad_request", 401: "auth", 403: "auth", 402: "no_credit", 429: "rate_limit" };

export async function ask(use, state, { project, mode = "shadow", now = () => new Date(), timeoutMs = TIMEOUT_MS, fetcher = fetch, options } = {}) {
  const proto = USES[use];
  if (!proto) throw new Error(`uso Celeris sconosciuto: ${use}`);
  // Solo per le scelte: le opzioni le decide il chiamante (es. le assegnazioni valide di questo momento).
  const spec = options && proto.type === "choice" ? { ...proto, options } : proto;
  const cfg = config();
  const threshold = cfg.uses[use]?.threshold ?? spec.threshold;
  const at = typeof now === "function" ? now() : now;
  const base = { id: crypto.randomUUID(), at: at.toISOString(), use, mode, state };
  const started = Date.now();
  const faint = (extra) => record(base, cfg, { latencyMs: Date.now() - started, ...extra });

  if (!key()) return faint({ fallback: "no_key" });
  if (!projectAllowed(cfg, project)) return faint({ fallback: "project_off" });
  const at2 = () => (typeof now === "function" ? now() : now);
  if (overCap(cfg, at2)) return faint({ fallback: "cap" });

  const scrubbed = scrub(state);
  if (scrubbed.tooBig) return faint({ fallback: "too_big", scrubbed: scrubbed.scrubbed });

  const questions = {
    [spec.question]: {
      type: spec.type,
      instructions: spec.instructions,
      // Scelta multipla: il servizio vuole `criteria`, un oggetto opzione → descrizione (null = nessuna).
      ...(spec.options ? { criteria: Object.fromEntries(spec.options.map((o) => [o, null])) } : {}),
      x_celeris: { explain: false },
    },
  };
  let res;
  let data;
  try {
    res = await fetcher(`${baseUrl()}/v1/systemone`, {
      method: "POST",
      headers: { authorization: `Bearer ${key()}`, "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, state: scrubbed.text, questions }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    data = await res.json();
  } catch {
    return faint({ fallback: "unavailable", scrubbed: scrubbed.scrubbed });
  }
  if (!res.ok) return faint({ fallback: STATUS_FALLBACK[res.status] ?? "unavailable", scrubbed: scrubbed.scrubbed });
  if (data?.model !== MODEL) return faint({ fallback: "wrong_model", scrubbed: scrubbed.scrubbed, inputTokens: Number(data?.usage?.input_tokens) || 0 });
  const answer = data?.answers?.[spec.question];
  const inputTokens = Number(data?.usage?.input_tokens);
  if (!answer || !Number.isFinite(inputTokens)) return faint({ fallback: "unavailable", scrubbed: scrubbed.scrubbed });

  const out = { scrubbed: scrubbed.scrubbed, inputTokens, outputTokens: Number(data?.usage?.output_tokens) || 0, price: { usdPerMillionInputTokens: cfg.price.usdPerMillionInputTokens, source: cfg.price.source } };
  out.costUsd = inputTokens * cfg.price.usdPerMillionInputTokens / 1e6;
  if (spec.type === "noul") {
    const prob = Number(answer.noul);
    if (!Number.isFinite(prob)) return faint({ fallback: "unavailable", ...out });
    out.prob = prob;
    out.decision = prob >= 0.5;
    // La soglia vale per le decisioni positive ("agirei"): un "no" a bassa probabilità è una
    // decisione vera e va misurata, altrimenti non si potrebbero mai vedere i falsi negativi.
    if (out.decision && prob < threshold) return faint({ fallback: "below_threshold", ...out });
    return faint(out);
  }
  const confidence = Number(answer.confidence);
  if (!answer.choice || !Number.isFinite(confidence)) return faint({ fallback: "unavailable", ...out });
  out.decision = answer.choice;
  out.confidence = confidence;
  if (confidence < threshold) return faint({ fallback: "below_threshold", ...out });
  return faint(out);
}

// In ombra: fire-and-forget. Senza chiave non si registra nulla (non c'è niente da decidere).
export function shadow(use, state, opts = {}) {
  if (!key()) return null;
  try {
    return ask(use, state, { ...opts, mode: "shadow" }).catch(() => null);
  } catch {
    return null;
  }
}

// L'esito vero di una decisione, quando arriva: solo aggiunte, nessuna riscrittura.
export function outcome(id, label, extra = {}) {
  append(outcomeFile, { at: new Date().toISOString(), id, label, ...extra });
}

// In ombra su un passo o su un agente: l'id resta appeso al titolare, uno per uso, così due usi
// sullo stesso passo non si rubano l'esito.
// Una riga del registro è una decisione solo se non è un ripiego.
export const decided = (row) => row?.fallback === null;

export function shadowOn(holder, use, state, opts = {}) {
  const p = shadow(use, state, opts);
  if (!p) return null;
  p.then((r) => { if (r?.id && decided(r)) (holder.celeris ??= {})[use] = r.id; }).catch(() => {});
  return p;
}

// Valutazione con etichette indipendenti (contratto §K.7): una decisione per campione, esito solo
// se la riga è una decisione vera. `source` dice da dove viene l'etichetta (mai dal regex misurato).
export async function evaluate(use, samples, { project, mode = "shadow", fetcher, now } = {}) {
  const results = [];
  for (const sample of samples) {
    const row = await ask(use, sample.state, { project, mode, fetcher, now });
    if (decided(row)) outcome(row.id, sample.label, { source: sample.source ?? "manuale", ...(sample.ref ? { ref: sample.ref } : {}) });
    results.push({ id: row.id, fallback: row.fallback, decision: row.decision, label: sample.label ?? null });
  }
  return results;
}

// L'esito si scrive fuori dal percorso sincrono del motore: submit resta senza I/O.
export function takeOutcome(holder, use, label) {
  const id = holder.celeris?.[use];
  if (!id) return false;
  delete holder.celeris[use];
  if (!Object.keys(holder.celeris).length) delete holder.celeris;
  queueMicrotask(() => { try { outcome(id, label); } catch { /* il registro non ferma il motore */ } });
  return true;
}

// --- Rapporto: accuratezza, calibrazione, latenza, costo, risparmio, costo d'errore ---
const GATES = {
  advisor: { kind: "pr", precision: 0.85, recall: 0.5, minCases: 30, minScore: 0.85 },
  route: { kind: "pr", precision: 0.85, recall: 0.5, minCases: 30, minScore: 0.85 },
  watchdog: { kind: "acc", accuracy: 0.9, minCases: 50, minScore: 0.8 },
  toolout: { kind: "pr", precision: 0.9, recall: null, minCases: 200, minScore: 0.7 },
  triage: { kind: "acc", accuracy: 0.8, minCases: 40, minScore: 0.85 },
  assign: { kind: "acc", accuracy: 0.8, minCases: 20, minScore: 0.6 },
};
const truthy = (label) => label === true || label === 1 || ["1", "true", "yes", "si", "sì", "pass", "passed"].includes(String(label).toLowerCase());
const percentile = (values, q) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
};
const ece = (samples) => {
  if (!samples.length) return null;
  const bins = Array.from({ length: 10 }, () => ({ n: 0, p: 0, y: 0 }));
  for (const { p, y } of samples) {
    const b = bins[Math.min(9, Math.floor(p * 10))];
    b.n += 1;
    b.p += p;
    b.y += y ? 1 : 0;
  }
  return bins.filter((b) => b.n).reduce((sum, b) => sum + (b.n / samples.length) * Math.abs(b.p / b.n - b.y / b.n), 0);
};

export function report({ days = 30, now = () => new Date() } = {}) {
  const cfg = config();
  const to = typeof now === "function" ? now() : now;
  const from = new Date(to.getTime() - (days - 1) * 86_400_000);
  const rows = readRows(rowFile).filter((r) => r.mode && r.at && new Date(r.at) >= from);
  const labels = new Map(readRows(outcomeFile).filter((o) => o.at && new Date(o.at) >= from).map((o) => [o.id, o]));
  const strong = cfg.price.strongUsdPerMillionTokens;
  const uses = {};
  for (const use of Object.keys(USES)) {
    const mine = rows.filter((r) => r.use === use);
    // Una riga con ripiego non è una decisione: non entra nelle metriche, solo nel conteggio.
    const decided = mine.filter((r) => r.fallback === null);
    const pairs = decided.filter((r) => labels.has(r.id)).map((r) => ({ row: r, out: labels.get(r.id) }));
    // Per un sì/no il campione di calibrazione è la probabilità contro la verità; per una scelta
    // è la confidenza contro l'essere andata bene.
    const samples = pairs.map(({ row, out }) => ({ p: row.prob ?? row.confidence ?? 0.5, y: USES[use].type === "noul" ? truthy(out.label) : String(row.decision) === String(out.label) }));
    const positive = (r) => (USES[use].type === "noul" ? truthy(r.decision) : true);
    const tp = pairs.filter(({ row, out }) => positive(row) && truthy(out.label)).length;
    const fp = pairs.filter(({ row, out }) => positive(row) && !truthy(out.label)).length;
    const fn = pairs.filter(({ row, out }) => !positive(row) && truthy(out.label)).length;
    const correct = pairs.filter(({ row, out }) => (USES[use].type === "noul" ? truthy(row.decision) === truthy(out.label) : String(row.decision) === String(out.label))).length;
    const latencies = decided.map((r) => r.latencyMs ?? 0);
    const costUsd = decided.reduce((n, r) => n + (r.costUsd ?? 0), 0);
    const savingsUsd = strong == null ? 0 : pairs.reduce((n, { row, out }) => n + ((out.savedTokens ?? 0) * strong / 1e6) - (row.costUsd ?? 0), 0);
    const fixes = pairs.map(({ out }) => out.tokensFix).filter((n) => Number.isFinite(n));
    const gate = GATES[use];
    const reasons = [];
    if (pairs.length < gate.minCases) reasons.push(`casi ${pairs.length} < ${gate.minCases}`);
    if (gate.kind === "pr") {
      const precision = tp + fp ? tp / (tp + fp) : null;
      const recall = tp + fn ? tp / (tp + fn) : null;
      if (precision == null || precision < gate.precision) reasons.push(`precisione ${precision ?? "n/d"} < ${gate.precision}`);
      if (gate.recall != null && (recall == null || recall < gate.recall)) reasons.push(`richiamo ${recall ?? "n/d"} < ${gate.recall}`);
      const lowScore = decided.filter((r) => positive(r) && (r.prob ?? r.confidence ?? 0) < gate.minScore).length;
      if (lowScore) reasons.push(`${lowScore} decisioni con probabilità < ${gate.minScore}`);
      uses[use] = { rows: mine.length, decided: decided.length, cases: pairs.length, precision, recall, accuracy: pairs.length ? correct / pairs.length : null };
    } else {
      const accuracy = pairs.length ? correct / pairs.length : null;
      if (accuracy == null || accuracy < gate.accuracy) reasons.push(`accuratezza ${accuracy ?? "n/d"} < ${gate.accuracy}`);
      const lowScore = decided.filter((r) => (r.confidence ?? 0) < gate.minScore).length;
      if (lowScore) reasons.push(`${lowScore} decisioni con confidenza < ${gate.minScore}`);
      uses[use] = { rows: mine.length, decided: decided.length, cases: pairs.length, precision: null, recall: null, accuracy };
    }
    Object.assign(uses[use], {
      brier: pairs.length ? samples.reduce((n, s) => n + (s.p - (s.y ? 1 : 0)) ** 2, 0) / samples.length : null,
      ece: ece(samples),
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      inputTokens: decided.reduce((n, r) => n + (r.inputTokens ?? 0), 0),
      costUsd,
      savingsUsd,
      errorCostUsd: strong != null && fixes.length ? (fixes.reduce((a, b) => a + b, 0) / fixes.length) * strong / 1e6 : null,
      gate: { pass: reasons.length === 0, reasons },
    });
  }
  return {
    days,
    from: from.toISOString(),
    to: to.toISOString(),
    price: {
      usdPerMillionInputTokens: cfg.price.usdPerMillionInputTokens,
      strongUsdPerMillionTokens: strong,
      source: cfg.price.source,
      note: "Prezzo in vigore scritto in ogni riga. docs.celeris.ai/pricing dice 0,004 USD per milione di token in ingresso (uscita gratuita); se la console fattura 0,04 si aggiorna solo price.usdPerMillionInputTokens.",
    },
    uses,
    totals: {
      rows: rows.length,
      costUsd: Object.values(uses).reduce((n, u) => n + u.costUsd, 0),
      inputTokens: Object.values(uses).reduce((n, u) => n + u.inputTokens, 0),
      savingsUsd: Object.values(uses).reduce((n, u) => n + u.savingsUsd, 0),
    },
  };
}

export function activate(use, { force = false, now = () => new Date() } = {}) {
  if (!USES[use]) throw new Error(`uso Celeris sconosciuto: ${use}`);
  const cfg = config();
  const result = report({ now: typeof now === "function" ? now : () => now }).uses[use];
  if (!force && !result.gate.pass) return { ok: false, reasons: result.gate.reasons, metrics: result };
  cfg.uses[use] = { ...cfg.uses[use], enabled: true };
  save(cfg);
  // Forzare una soglia non rispettata resta scritto: il rapporto lo deve dire.
  if (!result.gate.pass) append(rowFile, { at: new Date().toISOString(), use, event: "force", reason: result.gate.reasons.join("; ") });
  return { ok: true, forced: !result.gate.pass, reasons: result.gate.reasons, metrics: result };
}

export function deactivate(use) {
  if (!USES[use]) throw new Error(`uso Celeris sconosciuto: ${use}`);
  const cfg = config();
  cfg.uses[use] = { ...cfg.uses[use], enabled: false };
  return save(cfg);
}

export function allow(project) {
  const cfg = config();
  if (!cfg.projects.includes(String(project))) cfg.projects.push(String(project));
  return save(cfg);
}

// Azzera il registro del giorno (non la configurazione né gli esiti).
export function clear({ now = () => new Date() } = {}) {
  const today = day(typeof now === "function" ? now() : now);
  const keep = readRows(rowFile).filter((r) => !r.at || day(new Date(r.at)) !== today);
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(rowFile, keep.map((r) => JSON.stringify(r)).join("\n") + (keep.length ? "\n" : ""), { mode: 0o600 });
  return keep.length;
}

export function status({ now = () => new Date() } = {}) {
  const cfg = config();
  const today = day(typeof now === "function" ? now() : now);
  const rows = readRows(rowFile).filter((r) => r.at && day(new Date(r.at)) === today && r.mode);
  return {
    key: Boolean(key()),
    project: isOwnRepo(process.cwd()) || cfg.projects.includes(String(process.cwd())),
    shadow: cfg.shadow,
    uses: Object.fromEntries(Object.entries(cfg.uses).map(([use, u]) => [use, { enabled: u.enabled, threshold: u.threshold }])),
    today: { calls: rows.length, inputTokens: rows.reduce((n, r) => n + (r.inputTokens ?? 0), 0), usd: rows.reduce((n, r) => n + (r.costUsd ?? 0), 0) },
    caps: cfg.caps,
    fallbacks: rows.filter((r) => r.fallback).slice(-5).map((r) => ({ at: r.at, use: r.use, fallback: r.fallback })),
  };
}

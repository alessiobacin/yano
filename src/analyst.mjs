// Analista giornaliero dei run (contratto v20): i numeri li misura il codice, le parole le scrive
// il modello. Qui regole pure e file in $YANO_HOME; l'analista non tocca mai il repository vero.
import fs from "node:fs";
import path from "node:path";
import { HOME, ROOT, readJson, writeJson } from "./config.mjs";
import { formatTokens } from "./usage.mjs";
// Nel materiale dell'analista non finiscono segreti: stesse regole del diario.
import { redact } from "./diary.mjs";

export const FILE = path.join(HOME, "analyst.json");
export const PROPOSALS_FILE = path.join(HOME, "proposals.json");
export const REPORT_DIR = path.join(HOME, "analyst");
export const TASKS_DIR = path.join(HOME, "tasks");
export const EXPERIMENTS = path.join(HOME, "experiments");
export const SEED = "swarm-free-models";

const pad = (n) => String(n).padStart(2, "0");
export const localDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const DAY_MS = 86_400_000;

export const defaults = () => ({
  version: 1, enabled: true, at: "06:30", model: "group:kimi-k3.1-pro",
  caps: { tokensPerDay: 120_000, proposalsPerRun: 2, newsPerRun: 2, experimentsPerDay: 1, runTimeoutMs: 900_000 },
  web: {}, project: ROOT, spend: { day: null, input: 0, output: 0, runs: 0 }, lastRun: null, lastDay: null,
});

export function loadConfig() {
  const saved = fs.existsSync(FILE) ? readJson(FILE) : {};
  const cfg = { ...defaults(), ...saved };
  cfg.caps = { ...defaults().caps, ...(saved.caps ?? {}) };
  cfg.web = saved.web ?? {};
  return cfg;
}
export function saveConfig(cfg) {
  writeJson(FILE, cfg);
  fs.chmodSync(FILE, 0o600);
}

// --- Pianificazione: una volta al giorno alle `at`, o al primo giro utile se il Mac dormiva.

const atOf = (cfg) => {
  const [h, m] = String(cfg.at ?? "06:30").split(":").map(Number);
  return { h: h || 0, m: m || 0 };
};
export function nextAt(cfg = {}, now = new Date()) {
  if (cfg.enabled === false) return null;
  const { h, m } = atOf(cfg);
  const last = cfg.lastRun ? new Date(cfg.lastRun) : null;
  // Senza analisi precedente vale oggi: al primo avvio utile l'analisi parte.
  const base = last ?? now;
  const target = new Date(base.getFullYear(), base.getMonth(), base.getDate() + (last ? 1 : 0), h, m, 0, 0);
  return target.toISOString();
}
export const due = (cfg = {}, now = new Date()) => {
  const next = nextAt(cfg, now);
  return !!next && Date.parse(next) <= now.getTime();
};
// Il giorno di cui si parla: quello prima dell'analisi.
export const dayBefore = (now = new Date()) => localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
export function windowOf(day) {
  const [y, m, d] = String(day).split("-").map(Number);
  return { from: new Date(y, m - 1, d).toISOString(), to: new Date(y, m - 1, d + 1).toISOString() };
}

// --- Tetto di token: la spesa è per giorno, si azzera da sola.

export function spendOf(cfg, now = new Date()) {
  const day = localDay(now);
  return cfg.spend?.day === day ? cfg.spend : { day, input: 0, output: 0, runs: 0 };
}
export function addSpend(cfg, cost = {}, now = new Date()) {
  const s = spendOf(cfg, now);
  cfg.spend = { day: s.day, input: s.input + (cost.input ?? 0), output: s.output + (cost.output ?? 0), runs: s.runs + 1 };
  return cfg.spend;
}
export const left = (cfg, now = new Date()) => {
  const s = spendOf(cfg, now);
  return Math.max(0, (cfg.caps?.tokensPerDay ?? 0) - s.input - s.output);
};
export function setBudget(cfg, value) {
  if (!Number.isInteger(value) || value < 1000 || value > 10_000_000) throw new Error("tetto di token non valido: serve un intero tra 1000 e 10000000");
  cfg.caps = { ...cfg.caps, tokensPerDay: value };
  return cfg.caps;
}

// --- Statistiche: nessun LLM. Un run è un task con attività nella finestra.

export const normalizeError = (s) => String(s).toLowerCase().replace(/0x[0-9a-f]+|\b\d+\b/g, "n").replace(/\s+/g, " ").trim().slice(0, 160);
const span = (h) => Math.max(0, Date.parse(h.at) - Date.parse(h.since ?? h.at));

export function stats(tasks = [], { from, to, day, queue = [] } = {}) {
  const queued = new Map(queue.map((i) => [i.id, i]));
  const lo = from ? Date.parse(from) : -Infinity;
  const hi = to ? Date.parse(to) : Infinity;
  const inside = (at) => { const t = Date.parse(at); return Number.isFinite(t) && t >= lo && t < hi; };
  const runs = [];
  const errors = new Map();
  for (const task of tasks) {
    const history = task.history ?? [];
    const here = history.filter((h) => inside(h.at));
    const created = Date.parse(task.createdAt ?? "");
    if (!here.length && !(created >= lo && created < hi)) continue;
    const start = Number.isFinite(created) ? created : (here.length ? Date.parse(here[0].at) : NaN);
    const end = here.length ? Math.max(...here.map((h) => Date.parse(h.at))) : start;
    const defs = new Map((task.playbook?.steps ?? []).map((s) => [s.id, s]));
    const steps = [];
    const tokens = { input: 0, output: 0, cache: 0 };
    const waits = { question: 0, blocked: 0, queue: 0 };
    let ms = 0, rounds = 0, rejections = 0, failedCommands = 0, slow = 0;
    for (const [id, step] of Object.entries(task.steps ?? {})) {
      const delivers = here.filter((h) => h.type === "deliver" && h.step === id);
      const usage = step.usage ?? {};
      const t = { input: usage.input ?? 0, output: usage.output ?? 0, cache: (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) };
      const r = step.round ?? 0;
      const def = defs.get(id);
      const stepMs = delivers.reduce((sum, h) => sum + span(h), 0);
      const over = def?.limitMin ? stepMs > def.limitMin * 60_000 : false;
      if (over) slow++;
      if (delivers.length || r || t.input || t.output) {
        steps.push({ id, kind: def?.kind ?? "work", role: def?.role ?? null, ms: stepMs, rounds: r, status: step.status ?? null, tokens: t, overLimit: over });
        ms += stepMs;
        rounds += r;
        tokens.input += t.input;
        tokens.output += t.output;
        tokens.cache += t.cache;
      }
      for (const h of delivers) {
        if (h.verdict === "changes_requested" || h.verdict === "failed") rejections++;
        const err = String(h.errors ?? "").trim();
        if (!err) continue;
        failedCommands++;
        const key = normalizeError(redact(err));
        errors.set(key, (errors.get(key) ?? 0) + 1);
      }
    }
    // Attese: dal blocco o dalla domanda fino all'incarico successivo dello stesso passo.
    for (const h of here) {
      if (h.type !== "blocked" && h.type !== "question") continue;
      const next = here.find((x) => x.type === "assign" && x.step === h.step && Date.parse(x.at) > Date.parse(h.at));
      const until = next ? Date.parse(next.at) : end;
      waits[h.type === "question" ? "question" : "blocked"] += Math.max(0, until - Date.parse(h.at));
    }
    // Attesa in coda: da quando la voce è stata aggiunta a quando il task è nato.
    const entry = task.queueId ? queued.get(task.queueId) : null;
    const added = Date.parse(entry?.createdAt ?? "");
    if (Number.isFinite(added) && Number.isFinite(start) && added <= start) waits.queue = start - added;
    const consults = (task.consults ?? []).filter((c) => inside(c.at)).length;
    runs.push({
      id: task.id, title: task.title ?? "", project: task.project ?? null, status: task.status ?? null,
      from: Number.isFinite(start) ? new Date(start).toISOString() : null, to: Number.isFinite(end) ? new Date(end).toISOString() : null,
      ms: Math.max(0, end - start), steps, waits, tokens, rounds, rejections, consults,
      watchdog: here.filter((h) => h.type === "watchdog").length, failedCommands, slow,
    });
  }
  const sum = (pick) => runs.reduce((n, r) => n + pick(r), 0);
  const totals = {
    runs: runs.length,
    ms: sum((r) => r.ms),
    waits: { question: sum((r) => r.waits.question), blocked: sum((r) => r.waits.blocked), queue: sum((r) => r.waits.queue) },
    tokens: { input: sum((r) => r.tokens.input), output: sum((r) => r.tokens.output), cache: sum((r) => r.tokens.cache) },
    rounds: sum((r) => r.rounds), rejections: sum((r) => r.rejections), consults: sum((r) => r.consults),
    watchdog: sum((r) => r.watchdog), failedCommands: sum((r) => r.failedCommands), slow: sum((r) => r.slow),
    errors: [...errors].map(([text, count]) => ({ text, count })).sort((a, b) => b.count - a.count || a.text.localeCompare(b.text)).slice(0, 10),
  };
  return { day: day ?? (from ? String(from).slice(0, 10) : null), from: from ?? null, to: to ?? null, totals, runs };
}

export function readTasks() {
  if (!fs.existsSync(TASKS_DIR)) return [];
  return fs.readdirSync(TASKS_DIR).filter((f) => f.endsWith(".json")).map((f) => readJson(path.join(TASKS_DIR, f)));
}

// --- Registro delle proposte: proposta, data, esito, numeri, risultato misurato.

const ITEM = {
  kind: "proposal", fingerprint: "", title: "", hypothesis: "", metric: "", baseline: "", threshold: "",
  numbers: null, saving: "", risk: "", limits: "", novelty: null, needsApproval: [], blocker: null,
  status: "hypothesis", shownAt: null, answeredAt: null, answer: null,
  experiment: null, experimentTaskId: null, queueId: null, result: null, cost: { input: 0, output: 0 },
};

export const emptyRegistry = () => ({ version: 1, items: [] });
// L'id dell'esperimento lo assegna solo il codice: `e<n>`, mai un percorso.
export const validExperiment = (id) => (/^e\d+$/.test(String(id ?? "")) ? String(id) : null);

export function loadProposals() {
  const saved = fs.existsSync(PROPOSALS_FILE) ? readJson(PROPOSALS_FILE) : emptyRegistry();
  return { version: 1, items: (saved.items ?? []).map((i) => ({ ...ITEM, ...i, experiment: validExperiment(i.experiment) })) };
}
export function saveProposals(reg) {
  writeJson(PROPOSALS_FILE, reg);
  fs.chmodSync(PROPOSALS_FILE, 0o600);
}

const num = (id) => Number(String(id).replace(/^p/, "")) || 0;
// Primo id libero: regge anche un registro con duplicati o buchi (id mai riusati, mai doppi).
export const nextId = (items) => {
  const used = new Set(items.map((i) => i.id));
  let n = 1;
  while (used.has(`p${n}`)) n++;
  return `p${n}`;
};
export const fingerprint = (title = "", hypothesis = "") =>
  `${title} ${hypothesis}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 120);

export function addItem(reg, item) {
  // `experiment` non arriva mai dall'analista né dall'esterno: lo assegna il motore all'accettazione.
  const it = { ...ITEM, ...item, experiment: null };
  // L'id lo genera sempre il codice: quello del chiamante (o dell'analista) si ignora.
  it.id = nextId(reg.items);
  it.fingerprint = item.fingerprint ?? fingerprint(it.title, it.hypothesis);
  reg.items.push(it);
  return it;
}

const NEXT = {
  hypothesis: ["running", "proposed", "discarded", "accepted", "rejected", "postponed"],
  running: ["proposed", "discarded"],
  proposed: ["accepted", "rejected", "postponed", "discarded"],
  accepted: ["running", "done"],
  postponed: ["proposed", "accepted", "rejected", "discarded"],
  rejected: [], done: [], discarded: [],
};
export function transition(item, status) {
  if (item.status === status) return item;
  if (!NEXT[item.status]?.includes(status)) throw new Error(`transizione non ammessa: ${item.id} ${item.status} -> ${status}`);
  item.status = status;
  return item;
}

const STATUS_IT = {
  hypothesis: "un'ipotesi", running: "in prova", proposed: "proposta", accepted: "accettata",
  rejected: "rifiutata", postponed: "rimandata", done: "fatta", discarded: "scartata",
};
export const blocked = (item) => (item.needsApproval ?? []).length > 0;
// Download, servizi nuovi e spese: niente coda e niente esperimento finché non hai detto accetta.
export const queueAllowed = (item) => item.status === "accepted" && !blocked(item);

export function applyAnswer(reg, { id, action, note = "" }, now = new Date()) {
  const item = reg.items.find((i) => i.id === id);
  if (!item) {
    const open = reg.items.filter((i) => ["proposed", "postponed"].includes(i.status)).map((i) => i.id);
    throw new Error(`nessuna proposta ${id}: aperte ${open.join(", ") || "nessuna"}`);
  }
  // Le novità non sono proposte: non si accettano e non diventano voci di coda (prove prima di proporre).
  if (action === "accept" && item.kind === "news") throw new Error("una novità non è una proposta accettabile");
  if (action === "accept") {
    if (!["proposed", "postponed", "hypothesis"].includes(item.status)) throw new Error(`la proposta ${id} è già ${STATUS_IT[item.status] ?? item.status}`);
    item.needsApproval = []; // il tuo ok è l'unico modo per proseguire
    transition(item, "accepted");
  } else if (action === "reject" || action === "postpone") {
    if (!["proposed", "postponed"].includes(item.status)) throw new Error(`la proposta ${id} è già ${STATUS_IT[item.status] ?? item.status}`);
    transition(item, action === "reject" ? "rejected" : "postponed");
  } else throw new Error(`azione sconosciuta: ${action}`);
  item.answer = { action, note, at: now.toISOString() };
  item.answeredAt = now.toISOString();
  return { item };
}

// La stessa idea non si ripresenta: con una novità concreta sì (e va dichiarata).
export function dedupe(reg, item) {
  if (item.novelty) return null;
  const key = item.fingerprint || fingerprint(item.title, item.hypothesis);
  return reg.items.find((i) => (i.fingerprint || fingerprint(i.title, i.hypothesis)) === key) ?? null;
}

// Il seme scritto in codice: sciame di modelli gratuiti, con metrica, confronto e soglia fissati prima.
export function hypothesisSeed(reg) {
  if (reg.items.length) return null;
  return addItem(reg, {
    kind: "hypothesis",
    fingerprint: SEED,
    title: "Sciame di modelli gratuiti per funzioni piccole",
    hypothesis: "uno sciame di modelli gratuiti scrive funzioni piccole e verificabili, e i test li scrive il modello principale: a parità di difetti costa meno del flusso attuale con un solo modello a pagamento",
    metric: "tempo per funzione, token a pagamento (input+output), difetti trovati dai test, giri di correzione; almeno 3 ripetizioni per caso",
    baseline: "la stessa funzione fatta dal modello principale, con gli stessi test, sullo stesso caso",
    threshold: "token a pagamento per funzione: -50% rispetto alla baseline, difetti non superiori e giri non superiori",
    status: "hypothesis",
  });
}

export function briefOf(item, { result } = {}) {
  const lines = [
    `Ipotesi: ${item.hypothesis}`,
    `Misura: ${item.metric}`,
    `Termine di confronto: ${item.baseline}`,
    `Soglia di successo (fissata prima della prova): ${item.threshold}`,
  ];
  if (item.fingerprint === SEED) {
    lines.push(
      "Vincolo sui dati: SOLO codice pubblico o inventato. Niente codice, percorsi, nomi o dati del progetto.",
      "I modelli gratuiti possono registrare e riusare quanto ricevono: oltre a codice pubblico o inventato la prova non può andare.",
      "I test li scrive il modello principale; i modelli gratuiti scrivono funzioni piccole e verificabili.",
    );
  }
  if (result) lines.push(`Scrivi l'esito misurato in ${result}: {"experiment","hypothesis","metric","baseline":{"value","unit","runs","defects","rounds"},"variant":{...},"threshold","passed","notes","createdAt"}. passed lo decide la soglia, non gonfiarlo.`);
  lines.push("Nessun download, servizio nuovo o spesa senza il tuo ok.");
  return lines.join("\n");
}

// --- La prova: il codice legge result.json, non le parole dell'analista.

export function measured(file) {
  try {
    const r = readJson(file);
    if (!r || typeof r.passed !== "boolean" || !r.baseline || !r.variant) return null;
    if (!Number.isFinite(Number(r.baseline.value)) || !Number.isFinite(Number(r.variant.value))) return null;
    return { ...r, passed: r.passed };
  } catch { return null; }
}

const side = (x) => ({ value: Number(x?.value ?? 0), unit: x?.unit ?? "", runs: Number(x?.runs ?? 0), defects: Number(x?.defects ?? 0), rounds: Number(x?.rounds ?? 0) });
export function numbersOf(m, file) {
  const baseline = side(m.baseline);
  const variant = side(m.variant);
  const delta = baseline.value ? Math.round(((variant.value - baseline.value) / baseline.value) * 1000) / 10 : 0;
  return { baseline, variant, delta: { value: delta, defects: variant.defects - baseline.defects, rounds: variant.rounds - baseline.rounds }, measured: file ? [file] : [] };
}

// Un result.json vale solo se sta in experiments/<eN>/result.json e dichiara lo stesso esperimento.
const insideExperiments = (file) => {
  const full = path.resolve(String(file));
  const rel = path.relative(EXPERIMENTS, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const m = /^(e\d+)[\\/]result\.json$/.exec(rel);
  return m ? { full, experiment: m[1] } : null;
};
const slug = (t) => String(t ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// Il brief viene ricopiato nel result.json: testo uguale, contenuto o inizio in comune bastano.
export function relatedHypothesis(a, b) {
  const x = slug(a);
  const y = slug(b);
  if (!x || !y) return true;
  return x === y || x.includes(y) || y.includes(x) || x.slice(0, 40) === y.slice(0, 40);
}

export function validate(output, caps = {}, { readMeasure = measured } = {}) {
  if (!output || typeof output !== "object") throw new Error("risposta dell'analista non valida");
  const kept = [];
  const dropped = [];
  const failed = [];
  for (const p of output.proposals ?? []) {
    const paths = p?.numbers?.measured;
    const proofs = Array.isArray(paths) ? paths.map((f) => [insideExperiments(f), readMeasure(f)]) : [];
    if (!proofs.length || proofs.some(([, m]) => !m)) {
      dropped.push({ ...p, reason: "proposta senza numeri da un result.json misurato" });
      continue;
    }
    // Fuori da experiments/ non è una prova: un result.json altrui non si prende in prestito.
    if (proofs.some(([where]) => !where)) {
      dropped.push({ ...p, reason: "result.json fuori da experiments/: vale solo una prova registrata" });
      continue;
    }
    const foreign = proofs.find(([where, m]) => (m.experiment && m.experiment !== where.experiment) || !relatedHypothesis(m.hypothesis, p.hypothesis));
    if (foreign) {
      dropped.push({ ...p, reason: "numeri di un altro esperimento: result.json non corrisponde alla proposta" });
      continue;
    }
    // La prova c'è ma non passa la soglia: si annota nel registro, non si propone (contratto G4).
    const under = proofs.find(([, m]) => m.passed === false);
    if (under) {
      failed.push({ ...p, numbers: numbersOf(under[1], under[0].full), reason: "sotto la soglia fissata prima della prova" });
      continue;
    }
    kept.push(p);
  }
  const limit = Math.max(0, caps.proposalsPerRun ?? 2);
  for (const p of kept.slice(limit)) dropped.push({ ...p, reason: `oltre ${limit} proposte` });
  return {
    proposals: kept.slice(0, limit),
    news: (output.news ?? []).slice(0, Math.max(0, caps.newsPerRun ?? 2)),
    hypotheses: output.hypotheses ?? [],
    dropped,
    failed,
  };
}

export function parseOutput(text = "") {
  const raw = String(text).replace(/```(?:json)?/gi, " ");
  const from = raw.indexOf("{");
  const to = raw.lastIndexOf("}");
  if (from < 0 || to <= from) throw new Error("risposta dell'analista non valida: manca il JSON");
  try {
    const out = JSON.parse(raw.slice(from, to + 1));
    if (!out || typeof out !== "object") throw new Error("vuoto");
    return out;
  } catch {
    throw new Error("risposta dell'analista non valida: JSON rotto");
  }
}

export function parseAnswer(text = "") {
  const m = /^\s*(accetta|rifiuta|rimanda)\s+p(\d+)\b\s*([\s\S]*)$/i.exec(String(text));
  if (!m) return null;
  const action = { accetta: "accept", rifiuta: "reject", rimanda: "postpone" }[m[1].toLowerCase()];
  return { action, id: `p${m[2]}`, note: m[3].trim() };
}

export const answerText = ({ item, queueItem }) => {
  if (item.status === "accepted") {
    const tail = queueItem?.experiment ? `esperimento ${item.experiment}: parte quando non ci sono tuoi task in coda (yano queue list).` : `la voce ${queueItem?.id ?? item.queueId} parte quando c'è posto (yano queue list).`;
    return `yano: ${item.id} accettata. ${tail}`;
  }
  if (item.status === "rejected") return `yano: ${item.id} rifiutata${item.answer?.note ? `: ${item.answer.note}` : ""}.`;
  return `yano: ${item.id} rimandata. Torna quando c'è una novità concreta.`;
};

// --- Il giro di controllo: task finito o result.json arrivato.

export function refresh(reg, { taskOf = () => undefined, resultOf = () => null, now = new Date() } = {}) {
  let changed = false;
  for (const item of reg.items) {
    if (!item.queueId || !["accepted", "running"].includes(item.status)) continue;
    const task = taskOf(item.queueId);
    if (task && task.status !== "done") {
      if (item.status === "accepted" && item.kind === "hypothesis") { transition(item, "running"); changed = true; }
      continue;
    }
    if (item.kind === "hypothesis") {
      const file = resultOf(item);
      const result = file ? measured(file) : null;
      if (!result) continue; // senza result.json valido l'esperimento resta in corso
      if (item.status === "accepted") transition(item, "running");
      item.numbers = numbersOf(result, file);
      item.result = result;
      item.experimentTaskId ??= task?.id ?? null;
      transition(item, result.passed ? "proposed" : "discarded");
      item.answeredAt = result.passed ? null : now.toISOString();
      changed = true;
    } else if (task?.status === "done") {
      transition(item, "done");
      item.experimentTaskId = task.id ?? item.experimentTaskId;
      item.answeredAt = now.toISOString();
      changed = true;
    }
  }
  return changed;
}

// --- Messaggio e rapporto: numeri misurati, risparmio, rischio, limiti, cosa rispondere.

const shortDay = (day = "") => {
  const [y, m, d] = String(day).slice(0, 10).split("-");
  return m && d ? `${d}/${m}` : String(day);
};
const percent = (n) => `${n > 0 ? "+" : ""}${n}%`;

export function renderMessage({ day, cost = {}, proposals = [], news = [] }) {
  const shown = proposals.filter((p) => (p.status ?? "proposed") === "proposed");
  if (!shown.length && !news.length) return null;
  const lines = [`yano — analisi del ${shortDay(day)} (costo: ${formatTokens(cost.input ?? 0)} token in / ${formatTokens(cost.output ?? 0)} out)`, ""];
  for (const p of shown) {
    lines.push(`${p.id}. ${p.title}`);
    if (p.numbers?.baseline && p.numbers?.variant) {
      const b = p.numbers.baseline;
      const v = p.numbers.variant;
      lines.push(`Misurato (${p.numbers.measured?.length ? p.numbers.measured.map((f) => path.basename(path.dirname(f))).join(", ") : "prova"}, ${v.runs || b.runs} ripetizioni): token a pagamento ${percent(p.numbers.delta?.value ?? 0)}, difetti ${b.defects} → ${v.defects}, giri ${b.rounds} → ${v.rounds}`);
    }
    if (p.saving || p.risk || p.limits) lines.push(`Risparmio: ${p.saving || "-"} · Rischio: ${p.risk || "-"} · Limiti: ${p.limits || "-"}`);
    if (blocked(p)) lines.push(`Serve il tuo ok: ${p.needsApproval.join(", ")} (${p.blocker ?? p.risk ?? "la prova lo richiede"})`);
    lines.push(`Rispondi: accetta ${p.id} · rifiuta ${p.id} [nota] · rimanda ${p.id}`, "");
  }
  if (news.length) lines.push("Novità (non provate):", ...news.map((n) => `- ${n.title}${n.note ? ` — ${n.note}` : ""}`));
  return lines.join("\n").trimEnd();
}

export function renderReport({ day, stats, sample, output, cost = {}, web = {}, proposals = [], notes = [] }) {
  const t = stats?.totals ?? {};
  const lines = [
    `# Analisi del ${shortDay(day)}`,
    "",
    `Costo dell'analisi: ${formatTokens(cost.input ?? 0)} token in / ${formatTokens(cost.output ?? 0)} out.`,
    Object.keys(web ?? {}).length ? `Ricerca web: ${Object.keys(web).join(", ")}.` : "ricerca web non configurata: l'analisi sta sulle statistiche dei run.",
    "",
    "## Numeri del giorno",
    `- run: ${t.runs ?? 0}, durata totale: ${Math.round((t.ms ?? 0) / 60_000)} min`,
    `- token: ${t.tokens?.input ?? 0} in / ${t.tokens?.output ?? 0} out / ${t.tokens?.cache ?? 0} cache`,
    `- giri: ${t.rounds ?? 0}, bocciature: ${t.rejections ?? 0}, consulenze advisor: ${t.consults ?? 0}, watchdog: ${t.watchdog ?? 0}`,
    `- comandi falliti: ${t.failedCommands ?? 0}, passi oltre il limite: ${t.slow ?? 0}`,
    "",
    "## Errori ricorrenti",
    ...(t.errors?.length ? t.errors.map((e) => `- ${e.text} (${e.count})`) : ["- nessuno"]),
    "",
    "## Campione deterministico",
    sample || "(nessuno)",
    "",
    "## Risposta dell'analista",
    "```json",
    JSON.stringify(output ?? {}, null, 2),
    "```",
    "",
    "## Proposte",
    ...(proposals.length
      ? proposals.map((p) => `- ${p.id} [${p.status}] ${p.title}${blocked(p) ? ` — Serve il tuo ok: ${p.needsApproval.join(", ")}` : ""}\n  Rispondi: accetta ${p.id} · rifiuta ${p.id} [nota] · rimanda ${p.id}`)
      : ["- nessuna"]),
    ...(notes.length ? ["", "## Note", ...notes.map((n) => `- ${n}`)] : []),
    "",
  ];
  return redact(lines.join("\n"));
}

export function writeReport(day, text) {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORT_DIR, `${day}.md`), text);
  return path.join(REPORT_DIR, `${day}.md`);
}
export const reportFile = (day) => path.join(REPORT_DIR, `${day}.md`);

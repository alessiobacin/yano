// Memoria degli agenti (contratto v19): solo eventi deterministici, tetti stretti, mai segreti.
// Unico punto che conosce i payload di supermemory: il resto del motore parla di ricordi.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOME } from "./config.mjs";
import { redact, secretLike } from "./diary.mjs";

export const MAX_TEXT = 700;
export const MAX_ITEMS = 5;
export const MAX_ITEM = 350;
export const MAX_TOTAL = 1200;
// Tentativi falliti prima di dichiarare una voce non scritta (contratto v26, B/C).
export const MAX_WRITE_ATTEMPTS = 3;
// Il sigillo del token si ricontrolla al massimo ogni tanto. Ritardo accettato: `yano vault token
// --rotate` chiede comunque di riavviare il container (il vecchio token resta valido fino a lì), e la
// memoria serve solo agli agenti di quel team. Costo evitato: uno stat per ogni incarico.
export const TOKEN_RECHECK_MS = 2000;
// om impiega 1-2 s a cercare (embedding): con 1,5 s di attesa molti incarichi partivano senza memoria.
const RECALL_MS = Number(process.env.YANO_MEMORY_RECALL_MS) || 4000;

import { omConfig, yanoScope } from "./omshim.mjs";
const omConfigured = () => Boolean(omConfig() && yanoScope());
export const enabled = (e = process.env) => !/^(off|0|false)$/i.test(String(e.YANO_MEMORY ?? ""));
export const baseUrl = () => (process.env.YANO_MEMORY_URL || "http://127.0.0.1:6767").replace(/\/+$/, "");
export const apiKey = () => {
  try {
    return fs.readFileSync(path.join(os.homedir(), ".supermemory", "data", "api-key"), "utf8").trim().split(/\s+/).pop() ?? "";
  } catch {
    return "";
  }
};

// Radice delle rotte per namespace: supermemory vuole /ns/<ns>/..., il gateway /memory/<ns>/...
// YANO_MEMORY_URL è già la radice giusta (Mac: supermemory, container: gateway): non si raddoppia.
/**
 * Ambiente di memoria di un agente: col token del team passa dal gateway. Senza token non dichiara
 * né acceso né spento (`{}`): lo strumento resta disponibile e la ricerca risponde con l'errore
 * esplicito. Un `YANO_MEMORY=off` qui lo farebbe sparire e l'agente vedrebbe «strumento sconosciuto».
 */
export const agentEnv = ({ token, port } = {}) =>
  token ? { YANO_MEMORY_URL: `http://127.0.0.1:${port}/memory`, YANO_TEAM_TOKEN: token } : {};

/** YANO_MEMORY=off vale anche per i task già creati: la misura non deve dire «con memoria». */
export function alignMemory(tasks, on = enabled()) {
  if (on) return [];
  const changed = [];
  for (const t of tasks) {
    if (t?.memory?.enabled !== true) continue;
    t.memory.enabled = false;
    changed.push(t.id);
  }
  return changed;
}

/**
 * Namespace esposti allo strumento `yano_memory`: restano anche senza `YANO_MEMORY_URL` (token
 * mancante), perché la ricerca deve poter rispondere con l'errore esplicito. `null` solo con
 * `YANO_MEMORY=off`, l'unico interruttore che spegne la memoria: un elenco vuoto invece è un
 * incarico senza spazi, e allora il tool c'è e rifiuta ogni namespace.
 */
export const toolSpaces = (spaces = [], env = process.env) => (String(env.YANO_MEMORY ?? "") === "off" ? null : spaces);

/**
 * Memoizzazione del token di un team: il brief non rilegge `secrets.json` a ogni incarico. Un esito
 * senza token (errore) non si memorizza, così il prossimo incarico riprova.
 * `stamp()` è il sigillo del file dei segreti: se cambia (rotazione, riscrittura) la cache si azzera.
 * `clear(team?)` serve a chi ruota dentro lo stesso processo.
 */
export const tokenMemo = (read, stamp = () => "", { intervalMs = 0, now = Date.now, random = Math.random } = {}) => {
  const seen = new Map();
  let mark = null; // ultimo sigillo letto
  let checkedAt = 0;
  let window = 0; // finestra corrente, con jitter: i team non rileggono tutti nello stesso istante
  const get = (team) => {
    // Il sigillo (uno stat di secrets.json) si ricontrolla a intervalli, non a ogni incarico.
    const at = now();
    if (mark === null || intervalMs <= 0 || at - checkedAt >= window) {
      mark = stamp();
      checkedAt = at;
      window = intervalMs * (0.5 + random() * 0.5); // fra metà e tutto l'intervallo
    }
    const hit = seen.get(team);
    if (hit && hit.mark === mark) return hit.value;
    const value = read(team);
    if (value?.token) seen.set(team, { mark, value });
    else seen.delete(team);
    return value;
  };
  get.clear = (team) => {
    mark = null; // il prossimo get ricontrolla subito il sigillo
    return team ? seen.delete(team) : seen.clear();
  };
  return get;
};

/**
 * Cosa risponde lo strumento `yano_memory` a una richiesta: il namespace validato, oppure il motivo
 * del rifiuto. Con un elenco vuoto il rifiuto è esplicito («ammessi: nessuno»), mai un silenzio.
 */
export const toolQuery = (exposed = [], requested) => {
  const ns = String(requested ?? exposed[0] ?? "");
  if (!ns || !exposed.includes(ns)) return { error: `namespace non consentito: ${ns || "(nessuno)"} (ammessi: ${exposed.join(", ") || "nessuno"})` };
  return { ns };
};

/** L'unico avviso quando la memoria di un agente resta spenta, con il motivo se c'è. */
export const agentWarning = (team, reason = "") =>
  `memoria: nessun token per il team ${team}: l'agente parte senza memoria${reason ? ` (${reason})` : ""}`;

export const nsBase = () => {
  const base = baseUrl();
  return /\/(ns|memory)$/.test(base) ? base : `${base}/ns`;
};

const slug = (s) =>
  String(s ?? "").toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "progetto";
export const projectSpace = (root) => `progetto_${slug(path.basename(String(root ?? "")))}`;
export const roleSpace = (team, role) => `ruolo_${slug(team)}_${slug(role)}`;

// Spazi di un agente: il proprio ruolo, il progetto, l'utente. Chi controlla non può leggere il
// ruolo dell'autore perché non è nel suo elenco (il gateway da solo lo ammetterebbe).
export const spaces = (task, role) => [roleSpace(task.team, role), projectSpace(task.root), "utente"];

const oneLine = (s) => redact(String(s ?? "").replace(/\s+/g, " ").trim()).slice(0, MAX_TEXT);
const hashOf = (s) => createHash("sha1").update(s).digest("hex").slice(0, 16);
export const hashKey = (e) => hashOf([e.ns, e.kind, e.text, e.step ?? ""].join("|"));

const timeout = (ms) => AbortSignal.timeout(ms);

// Interruttore (O7): dopo BREAKER_FAILS errori di rete di fila il servizio si considera fermo per BREAKER_MS.
// Le scritture restano in coda (si ritentano) e le letture rispondono subito vuote, senza attendere ogni volta il timeout.
export const BREAKER_FAILS = 3;
export const BREAKER_MS = 10 * 60_000;
export const BREAKER_PROBE_MS = 60_000;
const breaker = { fails: 0, until: 0, probing: false };
const breakerOn = () => process.env.YANO_MEMORY_BREAKER !== "off";
export const breakerState = () => ({ ...breaker, open: Date.now() < breaker.until });
export const breakerReset = () => { breaker.fails = 0; breaker.until = 0; };
async function http(method, url, body, timeoutMs = 3000) {
  // In container vale il token del team (gateway); il motore e la CLI, sul Mac, usano la chiave.
  // Un agente al lavoro (YANO_AGENT + YANO_TASK_ID) non usa mai la master key: senza token lo dice,
  // invece di chiamare senza credenziale (un 401 silenzioso sembrerebbe «servizio fermo»). YANO_AGENT
  // ereditato senza incarico è il motore: la chiave resta disponibile.
  const team = process.env.YANO_TEAM_TOKEN;
  if (!team && process.env.YANO_AGENT && process.env.YANO_TASK_ID) {
    return { ok: false, status: 0, data: {}, error: "manca il token del team per la memoria" };
  }
  const key = team || apiKey();
  const probe = /\/health$|\/profile$/.test(url);
  if (!probe && breakerOn() && Date.now() < breaker.until) {
    // Half-open: uno solo fra le chiamate reali prova la strada dopo BREAKER_MS/10, così un om
    // tornato su viene scoperto entro un minuto invece di restare "fermo" per 10 minuti.
    if (!breaker.probing && Date.now() >= breaker.until - BREAKER_MS + BREAKER_PROBE_MS) {
      breaker.probing = true;
      try {
        const res = await fetch(url, {
          method,
          headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: timeout(Math.min(timeoutMs, 5000)),
        });
        const raw = await res.text();
        let data = {};
        try { data = raw ? JSON.parse(raw) : {}; } catch { data = {}; }
        if (res.ok) { breaker.fails = 0; breaker.until = 0; return { ok: true, status: res.status, data }; }
        return { ok: false, status: res.status, data, error: `HTTP ${res.status}` };
      } catch {
        return { ok: false, status: 0, data: {}, error: "rete: servizio fermo (interruttore aperto)" };
      } finally { breaker.probing = false; }
    }
    return { ok: false, status: 0, data: {}, error: "rete: servizio fermo (interruttore aperto)" };
  }
  try {
    const res = await fetch(url, {
      method,
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: timeout(timeoutMs),
    });
    breaker.fails = 0; breaker.until = 0;
    const raw = await res.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch { data = {}; }
    return { ok: res.ok, status: res.status, data, error: res.ok ? undefined : `HTTP ${res.status}` };
  } catch (err) {
    if (++breaker.fails >= BREAKER_FAILS && breakerOn()) breaker.until = Date.now() + BREAKER_MS;
    return { ok: false, status: 0, data: {}, error: `rete: ${/ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|EAI_AGAIN/.exec(String(err?.cause?.code ?? err?.cause?.message ?? err?.message ?? ""))?.[0] ?? "errore di rete"}` };
  }
}

const items = (data) => {
  const list = data?.results ?? data?.memories ?? data?.documents ?? data?.data ?? [];
  return (Array.isArray(list) ? list : []).map((x) => ({
    id: x?.id ?? x?.documentId ?? x?.document?.id ?? null,
    text: String(x?.text ?? x?.content ?? x?.memory ?? x?.document?.content ?? x?.document?.text ?? ""),
    meta: x?.metadata ?? x?.meta ?? x?.document?.metadata ?? {},
    kind: x?.metadata?.kind ?? x?.kind ?? null,
    at: x?.createdAt ?? x?.at ?? x?.metadata?.at ?? null,
  })).filter((x) => x.text);
};

// Il corpo è questo e solo questo: il server 0.0.9 rifiuta ogni chiave in più con 400
// `unrecognized_keys` (contratto v26, A). `text` non si manda più: il testo è `content`.
// Scrittura: non blocca nessuno (parte dopo, in coda), quindi aspetta quanto serve. Il proxy locale mette in fila le
// scritture verso om e om impiega 1-3 s a scrivere (embedding): con 3 s di attesa le raffiche andavano in timeout,
// l'interruttore si apriva e le voci restavano non salvate (guasto del 18/12).
export const WRITE_MS = Number(process.env.YANO_MEMORY_WRITE_MS) || 30_000;
export async function document(ns, { text, meta = {} } = {}, { timeoutMs = WRITE_MS } = {}) {
  if (!/^[a-z0-9_-]+$/.test(ns ?? "")) return { ok: false, error: "namespace non valido" };
  const route = `/ns/${ns}/document`;
  const r = await http("POST", `${nsBase()}/${ns}/document`, { content: text, metadata: meta }, timeoutMs);
  if (!r.ok) return { ok: false, error: `POST ${route} → ${r.error}` };
  const id = r.data?.id ?? r.data?.documentId ?? r.data?.document?.id ?? r.data?.memory?.id ?? null;
  return { ok: true, id };
}

export async function search(ns, query, { limit = 5, timeoutMs = 3000 } = {}) {
  if (!/^[a-z0-9_-]+$/.test(ns ?? "")) return { ok: false, error: "namespace non valido", items: [] };
  const r = await http("POST", `${nsBase()}/${ns}/search`, { query: String(query ?? "").slice(0, 300), limit }, timeoutMs);
  return r.ok ? { ok: true, items: items(r.data) } : { ok: false, error: r.error, items: [] };
}

export async function profile(ns) {
  return http("POST", `${nsBase()}/${ns}/profile`, {}, 3000);
}

export async function ping({ timeoutMs = 3000 } = {}) {
  const health = await http("GET", `${baseUrl()}/health`, undefined, timeoutMs);
  if (health.ok) return { ok: true, detail: baseUrl() };
  const p = await http("POST", `${nsBase()}/utente/profile`, {}, timeoutMs);
  return p.ok ? { ok: true, detail: baseUrl() } : { ok: false, detail: health.error ?? p.error ?? "non risponde" };
}

// Radice del servizio: la rotta di cancellazione è a livello di servizio (/v3), non di namespace.
const serviceRoot = () => baseUrl().replace(/\/(ns|memory)$/, "");

/** Cancellazione a monte: solo `DELETE /v3/documents/<id>` esiste in 0.0.9 (contratto v26, A). */
export async function remove({ id }, { timeoutMs = 3000 } = {}) {
  const route = `/v3/documents/${encodeURIComponent(id)}`;
  const r = await http("DELETE", `${serviceRoot()}${route}`, undefined, timeoutMs);
  return r.ok ? { ok: true } : { ok: false, error: `DELETE ${route} → ${r.error}` };
}

const metaOf = (task, e) => ({
  task: task.id,
  project: projectSpace(task.root),
  ...(e.step ? { step: e.step } : {}),
  ...(e.role ? { role: e.role } : {}),
  kind: e.kind,
  at: new Date().toISOString(),
});

/**
 * Scrive i ricordi nuovi una volta sola. La decisione (filtro, tetti, dedup) è sincrona e
 * aggiorna l'indice; la rete parte dopo, senza attesa e senza mai lanciare.
 */
export function remember(task, list = [], { save, onError } = {}) {
  if (!enabled() || task?.memory?.enabled !== true) return { ok: true, written: 0 };
  const mem = task.memory;
  mem.written ??= [];
  mem.queue ??= [];
  mem.deleted ??= [];
  const fresh = [];
  for (const e of list) {
    if (!e?.ns || !e?.kind) continue;
    const text = oneLine(e.text);
    if (text.length < 8 || secretLike(text)) continue;
    const entry = { ns: e.ns, kind: e.kind, text, step: e.step, role: e.role };
    const hash = hashKey(entry);
    // Dedup su salvati e coda: lo stesso evento non entra due volte, nemmeno dopo un ritentativo.
    if (mem.written.some((w) => w.hash === hash) || mem.queue.some((q) => q.hash === hash)) continue;
    const rec = { ns: e.ns, hash, kind: e.kind, at: new Date().toISOString(), text, ...(e.step ? { step: e.step } : {}), ...(e.role ? { role: e.role } : {}), attempts: 0, status: "pending" };
    mem.queue.push(rec);
    fresh.push(rec);
  }
  if (!fresh.length) return { ok: true, written: 0 };
  try { save?.(); } catch { /* il task resta com'era: si riproverà al prossimo evento */ }
  void flush(task, { save, onError });
  return { ok: true, written: fresh.length };
}

// Un flush alla volta per task: due chiamate ravvicinate non scrivono due volte la stessa voce.
const running = new WeakMap();
export function flush(task, opts = {}) {
  const current = running.get(task);
  if (current) return current;
  const p = runFlush(task, opts).finally(() => running.delete(task));
  running.set(task, p);
  return p;
}

/**
 * Scrive le voci in attesa: rete, mai un throw. Successo → `written` con l'id; fallimento →
 * `attempts+1` e un `onError` per tentativo; al terzo la voce è `failed` e non si ritenta da sola.
 */
async function runFlush(task, { save, onError } = {}) {
  const mem = task?.memory;
  if (!mem || !enabled() || mem.enabled !== true) return { written: 0, failed: 0 };
  mem.written ??= [];
  mem.queue ??= [];
  let touched = false;
  let okCount = 0;
  let failCount = 0;
  for (const rec of [...mem.queue]) {
    if (rec.status === "failed" || (rec.attempts ?? 0) >= MAX_WRITE_ATTEMPTS) continue;
    // Senza testo la voce aspetta `recover`: non si inventa niente (contratto v26, D).
    if (typeof rec.text !== "string" || !rec.text) continue;
    let r;
    try { r = await document(rec.ns, { text: rec.text, meta: metaOf(task, rec) }); }
    catch (err) { r = { ok: false, error: `POST /ns/${rec.ns}/document → rete: ${/ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|EAI_AGAIN/.exec(String(err?.cause?.code ?? err?.cause?.message ?? err?.message ?? ""))?.[0] ?? "errore di rete"}` }; }
    if (r.ok && r.id) {
      mem.queue = mem.queue.filter((q) => q !== rec);
      mem.written.push({ ns: rec.ns, id: r.id, hash: rec.hash, kind: rec.kind, at: rec.at });
      touched = true;
      okCount += 1;
      continue;
    }
    rec.error = r.error ?? "scrittura rifiutata";
    // Un errore di rete o il servizio fermo non consumano i tentativi: la voce resta nel buffer locale
    // finché om torna su. Solo un rifiuto vero del server (es. 400) conta come tentativo.
    if (!/→ rete:/.test(rec.error)) rec.attempts = (rec.attempts ?? 0) + 1;
    rec.status = rec.attempts >= MAX_WRITE_ATTEMPTS ? "failed" : "pending";
    if (/interruttore aperto/.test(rec.error)) { touched = true; failCount += 1; break; }
    touched = true;
    failCount += 1;
    try { onError?.(rec.error); } catch { /* il registro non ferma il motore */ }
  }
  if (touched) try { save?.(); } catch { /* l'indice si aggiorna al prossimo salvataggio */ }
  return { written: okCount, failed: failCount };
}

const def = (task, id) => (task.playbook?.steps ?? []).find((s) => s.id === id);

// Ricordi ricostruibili dagli eventi già nel task (contratto v26, D): stessi costruttori, stesso testo.
function rebuild(task) {
  const out = [];
  for (const s of task.playbook?.steps ?? []) {
    const paths = task.steps?.[s.id]?.paths;
    if (s.allowSkip && paths !== undefined) out.push(...entries.plan(task, { id: s.id, paths }));
  }
  for (const h of task.history ?? []) {
    if (h.type !== "deliver") continue;
    if (h.kind === "review" && h.verdict === "changes_requested") out.push(...entries.reviewFailed(task, { step: h.step, role: def(task, h.step)?.role, summary: h.summary ?? "" }));
    if (Array.isArray(h.defects) && h.defects.length) out.push(...entries.defects(task, h.defects.map((d) => ({ ...d, role: def(task, d.step)?.role }))));
    if (h.kind === "work" && h.verdict === "done" && task.steps?.[h.step]?.advisorModels?.length) out.push(...entries.resolved(task, { step: h.step, role: h.role, summary: h.summary ?? "" }));
    if (h.type === "merge") out.push(...entries.merged(task, { summary: task.title ?? "" }));
  }
  for (const c of task.consults ?? []) if (c.ok !== false) out.push(...entries.consult(task, { step: c.step, role: c.role, reason: c.reason, advice: c.advice ?? "ha risposto" }));
  for (const a of task.approvals ?? []) out.push(...entries.decision(task, { what: a.ok ? "autorizzato" : "negato", text: a.command }));
  return out
    .map((e) => ({ ns: e.ns, kind: e.kind, text: oneLine(e.text), step: e.step, role: e.role }))
    .filter((e) => e.ns && e.kind && e.text.length >= 8 && !secretLike(e.text));
}

/**
 * Retro-compatibilità e testi persi: le voci vecchie di `written` senza `id` non erano salvate →
 * tornano in coda. Il testo si riempie solo dove l'hash combacia con un evento del task.
 */
export function recover(task) {
  const mem = task?.memory;
  if (!mem) return { recovered: 0, unrecoverable: 0 };
  mem.written ??= [];
  mem.queue ??= [];
  const legacy = mem.written.filter((w) => !w.id);
  mem.written = mem.written.filter((w) => w.id);
  for (const w of legacy) {
    if (mem.queue.some((q) => q.hash === w.hash)) continue;
    mem.queue.push({ ns: w.ns, hash: w.hash, kind: w.kind, at: w.at, attempts: 0, status: "pending" });
  }
  const candidates = rebuild(task);
  let recovered = 0;
  let unrecoverable = 0;
  for (const rec of mem.queue) {
    if (rec.text) continue;
    const hit = candidates.find((c) => hashKey(c) === rec.hash);
    if (hit) {
      rec.text = hit.text;
      rec.attempts = 0;
      rec.status = "pending";
      delete rec.error;
      recovered += 1;
    } else {
      rec.status = "failed";
      rec.error = "testo non recuperabile";
      unrecoverable += 1;
    }
  }
  return { recovered, unrecoverable };
}

export const entries = {
  plan: (task, step) => [{
    ns: projectSpace(task.root),
    kind: "convenzione",
    text: `convenzioni: percorsi dichiarati ${(step.paths ?? []).slice(0, 8).join(", ") || "nessuno"}; design ${task.design?.choice?.library ?? task.design?.choice?.style ?? "non scelto"}`,
    step: step.id,
  }],
  reviewFailed: (task, { step, role, summary }) => [
    { ns: projectSpace(task.root), kind: "fallito", text: `[fallito] review ${step}: ${summary}`, step },
    { ns: roleSpace(task.team, role), kind: "fallito", text: `[fallito] review ${step}: ${summary}`, step, role },
  ],
  defects: (task, defects) => defects.flatMap((d) => [
    { ns: projectSpace(task.root), kind: "fallito", text: `[fallito] ${d.step}: ${d.text}`, step: d.step },
    ...(d.role ? [{ ns: roleSpace(task.team, d.role), kind: "fallito", text: `[fallito] ${d.step}: ${d.text}`, step: d.step, role: d.role }] : []),
  ]),
  consult: (task, { step, role, reason, advice }) => [
    { ns: projectSpace(task.root), kind: "consulenza", text: `[consulenza] ${reason}: ${advice}`, step },
    { ns: roleSpace(task.team, role), kind: "consulenza", text: `[consulenza] ${reason}: ${advice}`, step, role },
  ],
  resolved: (task, { step, role, summary, why = "dopo la consulenza" }) => [
    { ns: projectSpace(task.root), kind: "risolto", text: `[risolto] ${why}: ${summary}`, step },
    ...(role ? [{ ns: roleSpace(task.team, role), kind: "risolto", text: `[risolto] ${why}: ${summary}`, step, role }] : []),
  ],
  testsFailed: (task, { step, role, command, errors }) => [
    { ns: projectSpace(task.root), kind: "fallito", text: `[fallito] test ${command}: ${errors}`, step },
    ...(role ? [{ ns: roleSpace(task.team, role), kind: "fallito", text: `[fallito] test ${command}: ${errors}`, step, role }] : []),
  ],
  testsPassed: (task, { step, pass, fail }) => [
    { ns: projectSpace(task.root), kind: "risolto", text: `[risolto] la suite passa (${pass}/${fail})`, step },
  ],
  mergeConflict: (task, { step, detail }) => [{ ns: projectSpace(task.root), kind: "fallito", text: `[fallito] conflitto di merge: ${detail}`, step }],
  merged: (task, { summary }) => [{ ns: projectSpace(task.root), kind: "risolto", text: `[risolto] unito: ${summary}` }],
  decision: (task, { what, text }) => [{ ns: "utente", kind: "decisione", text: `[decisione] ${what}: ${text}` }],
  cancelled: (task, { step }) => [{ ns: projectSpace(task.root), kind: "tentato", text: `[tentato] annullato al passo ${step}` }],
};

const kindRank = (k) => (k === "fallito" ? 0 : k === "risolto" ? 1 : 2);
const atOf = (v) => Date.parse(v ?? 0) || 0;

/** Ordine fisso del contratto (D): stesso passo, stesso task, progetto, ruolo, utente; falliti prima. */
export function select(found, task, a) {
  const step = task.steps?.[a.step] ?? {};
  const retried = (step.round ?? 0) > 0 || (step.feedback ?? []).length > 0 || !!task.retry;
  const deleted = new Set(task.memory?.deleted ?? []);
  const ranked = found
    .filter((c) => !c.id || !deleted.has(c.id))
    .map((c) => {
      const same = c.meta?.task === task.id;
      const rank = retried && same && c.kind === "fallito" ? -1 : same && c.meta?.step === a.step ? 0 : same ? 1 : c.group === "project" ? 2 : c.group === "role" ? 3 : 4;
      return { ...c, rank };
    })
    .sort((x, y) => x.rank - y.rank || kindRank(x.kind) - kindRank(y.kind) || atOf(y.at) - atOf(x.at));
  const out = [];
  let chars = 0;
  for (const c of ranked) {
    if (out.length >= MAX_ITEMS) break;
    const text = String(c.text).replace(/\s+/g, " ").slice(0, MAX_ITEM);
    if (chars + text.length > MAX_TOTAL) break;
    chars += text.length;
    out.push({ ns: c.ns, kind: c.kind, task: c.meta?.task ?? null, step: c.meta?.step ?? null, role: c.meta?.role ?? null, at: c.at ?? null, text });
  }
  return out;
}

/**
 * Cosa entra nell'incarico: max 5 ricordi, tetti stretti, 1500 ms. Non lancia mai.
 * Servizio giù → { unavailable: true }: il brief lo dice e il task prosegue.
 */
export async function recall(task, a, { timeoutMs = RECALL_MS } = {}) {
  if (!enabled() || task?.memory?.enabled !== true) return [];
  const groups = [
    [projectSpace(task.root), "project"],
    [roleSpace(task.team, a.role), "role"],
    ["utente", "user"],
  ];
  const query = `${task.title ?? ""} ${a.step}`.slice(0, 300);
  const deadline = Date.now() + timeoutMs;
  const run = Promise.all(groups.map(async ([ns, group]) => {
    const left = Math.max(200, deadline - Date.now());
    const r = await search(ns, query, { limit: MAX_ITEMS, timeoutMs: left });
    return { group, ok: r.ok, items: r.items.map((x) => ({ ...x, ns, group })) };
  }));
  const timer = new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs + 100));
  const found = await Promise.race([run, timer]).catch(() => null);
  if (!found || found.every((f) => !f.ok)) return { unavailable: true };
  return select(found.flatMap((f) => f.items), task, a);
}

/** Il blocco dell'incarico: intestazione fissa, oppure una riga sola se il servizio è fermo. */
export function section(mems) {
  if (mems && !Array.isArray(mems) && mems.unavailable) {
    return [`# Memoria degli agenti: non disponibile (${mems.reason ?? "il servizio non risponde"}). Prosegui con il codice.`];
  }
  if (!Array.isArray(mems) || !mems.length) return [];
  return [
    "# Memoria degli agenti (indicazioni: possono essere vecchie, il codice prevale)",
    ...mems.map((m) => `- [${[m.kind, m.task, m.step ?? m.role].filter(Boolean).join(" · ")}] ${m.text}`),
  ];
}

/** Indice locale: funziona anche a servizio fermo (list/rm/stats). `status` dice se è salvato. */
export function index({ ns, taskId, limit = 20 } = {}) {
  const dir = path.join(HOME, "tasks");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  const rows = [];
  for (const f of files) {
    let task;
    try { task = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { continue; }
    if (taskId && task.id !== taskId) continue;
    const deleted = new Set(task.memory?.deleted ?? []);
    for (const w of task.memory?.written ?? []) {
      if (ns && w.ns !== ns) continue;
      if (w.id && deleted.has(w.id)) continue;
      rows.push({ task: task.id, ns: w.ns, id: w.id ?? null, kind: w.kind, at: w.at, hash: w.hash, status: w.id ? "salvato" : "pending" });
    }
    for (const q of task.memory?.queue ?? []) {
      if (ns && q.ns !== ns) continue;
      rows.push({ task: task.id, ns: q.ns, id: null, kind: q.kind, at: q.at, hash: q.hash, status: q.status ?? "pending", error: q.error });
    }
  }
  return rows.sort((x, y) => String(y.at).localeCompare(String(x.at))).slice(0, Math.max(1, limit));
}

/**
 * Quanti ricordi non sono salvati, letti a runtime dalla HOME (health non isola YANO_HOME):
 * il conteggio e l'ultimo motivo sanzionato bastano a far vedere il guasto (contratto v26, E).
 */
export function unsaved({ home = process.env.YANO_HOME || path.join(process.env.HOME || os.homedir(), ".yano") } = {}) {
  const dir = path.join(home, "tasks");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  let count = 0;
  let last = null;
  for (const f of files) {
    let task;
    try { task = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { continue; }
    // Le voci vecchie senza id sono anch'esse non salvate, anche prima di `recover`.
    for (const w of task.memory?.written ?? []) if (!w.id) count += 1;
    for (const q of task.memory?.queue ?? []) {
      count += 1;
      last = { task: task.id, ns: q.ns, kind: q.kind, error: q.error ?? "in attesa di scrittura" };
    }
  }
  return { count, last };
}

const avg = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);

/** Misura (H): token e giri per passo, divisi tra task con e senza memoria. */
export function stats(tasks = []) {
  const groups = { on: [], off: [] };
  for (const t of tasks) {
    const key = t.memory?.enabled === true ? "on" : "off";
    for (const [id, s] of Object.entries(t.steps ?? {})) {
      const u = s.usage ?? {};
      const delivers = (t.history ?? []).filter((h) => h.type === "deliver" && h.step === id).length;
      groups[key].push({ tokens: (u.input ?? 0) + (u.output ?? 0), rounds: (s.round ?? 0) + 1 + delivers, chars: s.memory?.chars ?? 0 });
    }
  }
  const one = (g) => ({ steps: g.length, tokens: avg(g.map((x) => x.tokens)), rounds: avg(g.map((x) => x.rounds)), chars: avg(g.map((x) => x.chars)) });
  return { on: one(groups.on), off: one(groups.off) };
}

/** Avvio del servizio: comando esplicito, PATH, ~/.supermemory/bin, ~/.supermemory/start.sh. */
export async function start({ timeoutMs = 20_000, log = () => {} } = {}) {
  if (!enabled()) return { started: false, reason: "spenta (YANO_MEMORY=off)" };
  // Con omni-memory configurato la memoria la serve il motore (src/omshim.mjs): supermemory non si avvia.
  if (omConfigured()) return { started: false, reason: "omni-memory (servita dal motore)" };
  try {
    if ((await ping()).ok) return { started: false, reason: "già attivo" };
    const custom = process.env.YANO_MEMORY_CMD?.trim();
    const candidates = custom
      ? [custom.split(/\s+/)]
      : [["supermemory"], [path.join(os.homedir(), ".supermemory", "bin", "supermemory")], [path.join(os.homedir(), ".supermemory", "start.sh")]];
    const file = path.join(HOME, "memory.log");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const [bin, ...rest] of candidates) {
      if (bin.startsWith("/") && !fs.existsSync(bin)) continue;
      let out;
      let failed = null;
      try {
        out = fs.openSync(file, "a");
        // staccato e senza argv proprio: la chiave non passa dai comandi dei processi
        const child = spawn(bin, rest, { detached: true, stdio: ["ignore", out, out] });
        // Comando inesistente: errore asincrono, mai un'eccezione non gestita.
        child.on("error", (err) => { failed = err; });
        child.unref();
      } catch (err) {
        log(`memoria: ${bin} non avviato: ${err.message}`);
        continue;
      }
      for (const end = Date.now() + timeoutMs; Date.now() < end && !failed; ) {
        if ((await ping({ timeoutMs: 500 })).ok) return { started: true, reason: bin };
        await new Promise((r) => setTimeout(r, 500));
      }
      if (failed) {
        log(`memoria: ${bin} non avviato: ${failed.message}`);
        continue;
      }
      return { started: false, reason: "non risponde" };
    }
    return { started: false, reason: "comando non trovato" };
  } catch (err) {
    return { started: false, reason: String(err?.message ?? err) };
  }
}

// Gestione nativa degli MCP degli agenti di yano, sopra le primitive di pi-bolt.
//
// Cosa NON rifà, perché pi-bolt lo ha già: connessione stdio/HTTP, paginazione di tools/list,
// ricerca BM25 (tool_search / searchTools), sandbox QuickJS di `codemode`, troncamento oltre 20 KB.
// Cosa aggiunge yano: la modalità per agente, i permessi per singolo strumento (anche nelle chiamate
// fatte dentro uno script), approvazioni, tetto sui risultati con integrale recuperabile, metriche.
// Solo logica e file: l'estensione è un adattatore. Vedi docs/mcp-tools.md.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MODES = ["classic", "progressive", "code"];
// Esposizione di pi-bolt che realizza ciascuna modalità (docs/mcp.md di pi-bolt, "Control tool exposure").
export const EXPOSURE = { classic: "direct", progressive: "deferred", code: "codemode" };
export const DEFAULT_MODE = "progressive";
export const DEFAULT_MAX_OUTPUT = 12_000;

export function normalizeMode(mode) {
  const m = String(mode ?? "").trim().toLowerCase();
  if (!m) return DEFAULT_MODE;
  if (!MODES.includes(m)) throw new Error(`modalità MCP sconosciuta: "${mode}" (${MODES.join(", ")})`);
  return m;
}

/** Stima locale dei token (caratteri/4). Non sono token fatturati da un provider. */
export const estimateTokens = (value) => Math.ceil((typeof value === "string" ? value : JSON.stringify(value ?? "")).length / 4);

// pi-bolt chiama gli strumenti `mcp__<server>__<strumento>` sostituendo con `_` ogni carattere che non sia
// lettera, cifra o `_`: i permessi si confrontano sulla stessa forma normalizzata.
const norm = (s) => String(s).replace(/[^A-Za-z0-9_*]/g, "_");

/** `mcp__github__search_code` → { server: "github", tool: "search_code" }; null se non è uno strumento MCP. */
export function parseToolName(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(name ?? ""));
  return m ? { server: m[1], tool: m[2] } : null;
}

/** Un solo `*` come jolly. Il confronto è sulla forma normalizzata, sensibile alle maiuscole. */
export function matches(pattern, text) {
  const re = new RegExp(`^${norm(pattern).split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return re.test(norm(text));
}

const splitId = (pattern) => {
  const i = String(pattern).indexOf(".");
  return i < 0 ? { server: String(pattern), tool: "*" } : { server: pattern.slice(0, i), tool: pattern.slice(i + 1) || "*" };
};
const idMatches = (pattern, server, tool) => {
  const p = splitId(pattern);
  return matches(p.server, server) && matches(p.tool, tool);
};

/**
 * Profilo di un agente. Accetta i nomi brevi (allow/deny/approve) e quelli lunghi
 * (allowedServers/allowedTools/deniedTools/approvalRequired). Gli identificatori sono `server.strumento`
 * con `*` come jolly; `server` da solo vale `server.*`.
 * Le annotazioni MCP (readOnlyHint…) non concedono niente: i permessi vengono solo da questo profilo.
 */
export function normalizePolicy(raw) {
  if (!raw) return null;
  const list = (v) => [].concat(v ?? []).map(String).map((s) => s.trim()).filter(Boolean);
  const p = {
    allow: [...list(raw.allow), ...list(raw.allowedTools), ...list(raw.allowedServers).map((s) => (s.includes(".") ? s : `${s}.*`))],
    deny: [...list(raw.deny), ...list(raw.deniedTools)],
    approve: [...list(raw.approve), ...list(raw.approvalRequired)],
  };
  return p.allow.length || p.deny.length || p.approve.length ? p : null;
}

/** Decisione per `server.strumento` (un server MCP, oppure un segreto api con la sua operazione). deny > lista consentiti > approvazione > consentito. */
export function decideId(policy, server, tool) {
  const p = normalizePolicy(policy);
  const label = `${server}.${tool}`;
  if (!p) return { action: "allow", mcp: true, id: label };
  if (p.deny.some((d) => idMatches(d, server, tool))) return { action: "deny", mcp: true, id: label, reason: `${label} è vietato al tuo profilo` };
  if (p.allow.length && !p.allow.some((a) => idMatches(a, server, tool))) return { action: "deny", mcp: true, id: label, reason: `${label} non è tra gli strumenti consentiti al tuo profilo` };
  if (p.approve.some((a) => idMatches(a, server, tool))) return { action: "approve", mcp: true, id: label, reason: `${label} richiede l'autorizzazione di chi ha chiesto il lavoro` };
  return { action: "allow", mcp: true, id: label };
}

/** Decisione per una chiamata a uno strumento di pi (`mcp__server__strumento`). */
export function decide(policy, toolName) {
  const id = parseToolName(toolName);
  return id ? decideId(policy, id.server, id.tool) : { action: "allow", mcp: false };
}

/** Lo stesso controllo per l'adattatore pi: evento tool_call → `{ block, reason }`, `{ approve }` o niente. */
export function gate(policy, event) {
  const d = decide(policy, event?.toolName);
  if (d.action === "deny") return { block: true, reason: d.reason };
  if (d.action === "approve") return { approve: { id: d.id, reason: d.reason, args: summarizeArgs(event?.input) } };
  return null;
}

/** Argomenti in una riga per la richiesta di autorizzazione: niente valori lunghi o segreti evidenti. */
export function summarizeArgs(input) {
  const SECRET = /pass|secret|token|key|auth|credential/i;
  const parts = Object.entries(input ?? {}).slice(0, 8).map(([k, v]) => `${k}=${SECRET.test(k) ? "***" : JSON.stringify(v)?.slice(0, 80)}`);
  return parts.join(" ").slice(0, 400);
}

/**
 * Configurazione MCP come la riceve pi-bolt, secondo modalità e profilo.
 *  - classic: ogni server `direct` (tutti gli schemi nel prompt).
 *  - progressive: si tiene l'esposizione scelta dal team (di norma `deferred`: tool_search carica lo schema a richiesta).
 *  - code: ogni server `codemode` (strumenti chiamabili solo da script `codemode`).
 *  - il profilo nasconde a pi-bolt (`toolExposure: hidden`) gli strumenti vietati o non consentiti; i server
 *    senza alcuno strumento consentito non vengono nemmeno avviati.
 */
export function shape(mcp = {}, { mode, policy } = {}) {
  const m = normalizeMode(mode);
  const p = normalizePolicy(policy);
  const out = {};
  for (const [name, cfg] of Object.entries(mcp)) {
    const config = { ...cfg };
    const wanted = config.exposure === "hidden" ? "hidden" : m === "progressive" ? config.exposure ?? EXPOSURE.progressive : EXPOSURE[m];
    config.exposure = wanted;
    if (p) {
      if (p.allow.length && !p.allow.some((a) => matches(splitId(a).server, name))) continue;
      const tools = { ...(config.toolExposure ?? {}) };
      for (const d of p.deny) { const s = splitId(d); if (matches(s.server, name)) tools[s.tool] = "hidden"; }
      if (p.allow.length) {
        for (const a of p.allow) { const s = splitId(a); if (matches(s.server, name) && !(s.tool in tools)) tools[s.tool] = wanted; }
        if (!("*" in tools)) tools["*"] = "hidden";
      }
      if (Object.keys(tools).length) config.toolExposure = tools;
    }
    out[name] = config;
  }
  return out;
}

/**
 * Risultato di uno strumento MCP chiamato direttamente dal modello: sopra il tetto resta un testo corto
 * con un indicatore esplicito, e l'integrale sta in un file leggibile con `read`. Null se sta nel tetto.
 * Le chiamate fatte da uno script `codemode` non si toccano: lo script deve ricevere il risultato intero.
 */
export function capResult(text, { max = DEFAULT_MAX_OUTPUT, save } = {}) {
  const s = String(text ?? "");
  if (Buffer.byteLength(s) <= max) return null;
  const head = Math.floor(max * 0.6);
  const tail = Math.floor(max * 0.3);
  const file = save?.(s) ?? null;
  const omitted = s.length - head - tail;
  const note = `[… ${omitted} caratteri omessi: risultato di ${Buffer.byteLength(s)} byte, tetto ${max}${file ? `. Integrale in ${file}: leggilo con read (offset e limit) o filtralo con codemode` : ". L'integrale non è stato salvato"} …]`;
  return `${s.slice(0, head)}\n${note}\n${s.slice(s.length - tail)}`;
}

export const maxOutput = (env = process.env) => {
  const n = Number(env.YANO_MCP_MAX_OUTPUT);
  return Number.isFinite(n) && n >= 1000 ? n : DEFAULT_MAX_OUTPUT;
};

/** Riga di metrica per una chiamata MCP (nessun argomento, nessun risultato: solo misure). */
export function usageRecord({ agent, toolName, ms, content, isError, via, decision, at = Date.now() }) {
  const id = parseToolName(toolName);
  const text = (content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  return { at, agent, server: id?.server ?? null, tool: id?.tool ?? toolName, ms: Math.round(ms ?? 0), bytes: Buffer.byteLength(text), tokensEst: estimateTokens(text), isError: Boolean(isError), via: via ?? "direct", decision: decision ?? "allow" };
}

export const USAGE_FILE = (home = path.join(os.homedir(), ".yano")) => path.join(home, "mcp-usage.jsonl");
const ROTATE_AT = 5 * 1024 * 1024;

export function appendUsage(record, file = USAGE_FILE()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { if (fs.statSync(file).size > ROTATE_AT) fs.renameSync(file, `${file}.1`); } catch { /* non esiste ancora */ }
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}

export function readUsage(file = USAGE_FILE(), { since = 0 } = {}) {
  const rows = [];
  for (const f of [`${file}.1`, file]) {
    let raw = "";
    try { raw = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const line of raw.split("\n")) { try { const r = JSON.parse(line); if (r.at >= since) rows.push(r); } catch { /* riga troncata */ } }
  }
  return rows;
}

/** Aggregati per agente e per server: chiamate, errori, latenza, byte e token (stima) restituiti al modello. */
export function summarize(all) {
  const rows = all.filter((r) => r.via !== "session"); // le righe di sessione servono alle statistiche, non sono chiamate
  const by = (key) => {
    const m = new Map();
    for (const r of rows) {
      const k = key(r);
      const a = m.get(k) ?? { calls: 0, errors: 0, denied: 0, ms: 0, bytes: 0, tokensEst: 0, viaCode: 0, viaApi: 0 };
      a.calls++; a.errors += r.isError ? 1 : 0; a.denied += r.decision === "deny" ? 1 : 0; a.ms += r.ms; a.bytes += r.bytes; a.tokensEst += r.tokensEst; a.viaCode += r.via === "code" ? 1 : 0; a.viaApi += r.via === "api" ? 1 : 0;
      m.set(k, a);
    }
    return Object.fromEntries([...m].map(([k, a]) => [k, { ...a, avgMs: a.calls ? Math.round(a.ms / a.calls) : 0 }]));
  };
  return { calls: rows.length, tokensEst: rows.reduce((n, r) => n + r.tokensEst, 0), byServer: by((r) => r.server ?? "?"), byAgent: by((r) => r.agent ?? "?") };
}

/** Il motore non si fida del record inviato dall'agente: tipi forzati, testi corti, identità dal topic MQTT. */
export function cleanRecord(raw, agent) {
  const num = (v, max = 1e9) => (Number.isFinite(Number(v)) ? Math.min(Math.max(Math.round(Number(v)), 0), max) : 0);
  const str = (v, n) => String(v ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, n);
  if (raw?.via === "session") return { at: Date.now(), agent: str(agent, 64), server: null, tool: "session", via: "session", ms: 0, bytes: 0, tokensEst: 0, isError: false, decision: "allow", servers: [].concat(raw.servers ?? []).slice(0, 30).map((s) => str(s, 64)), apiTokens: num(raw.apiTokens) };
  return { at: Date.now(), agent: str(agent, 64), server: raw?.server ? str(raw.server, 64) : null, tool: str(raw?.tool, 120), ms: num(raw?.ms, 3.6e6), bytes: num(raw?.bytes), tokensEst: num(raw?.tokensEst), isError: raw?.isError === true, via: raw?.via === "code" ? "code" : raw?.via === "api" ? "api" : "direct", decision: raw?.decision === "deny" ? "deny" : "allow" };
}

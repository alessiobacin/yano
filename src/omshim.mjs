// Memoria di yano su omni-memory.
// Rotte della memoria (/ns/<ns>/document|search|profile, /v3/documents/<id>, /health) servite
// dal motore su 127.0.0.1:6767: memory.mjs, il gateway e gli agenti non cambiano. Dietro le rotte c'è
// omni-memory: il progetto yano è lo scope, il namespace (progetto_*, ruolo_*, utente) è il `subject`.
import https from "node:https";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const dir = () => process.env.OMNI_CONFIG_DIR || path.join(os.homedir(), ".config", "omni");

/** URL e chiave del client om (mai stampati). null se om non è configurato su questo computer. */
export function omConfig() {
  try {
    const url = JSON.parse(fs.readFileSync(path.join(dir(), "config.json"), "utf8")).url;
    const key = fs.readFileSync(path.join(dir(), "key"), "utf8").trim();
    return url && key ? { url: String(url).replace(/\/$/, ""), key } : null;
  } catch { return null; }
}

/** Scope del progetto yano: `.om/config.json` del repo (messo da yano in om), oppure OMNI_YANO_SCOPE. */
export function yanoScope(root = process.env.YANO_ROOT || path.resolve(path.dirname(new URL(import.meta.url).pathname), "..")) {
  const env = process.env.OMNI_YANO_SCOPE;
  if (env && !env.startsWith("${")) return env;
  try { return JSON.parse(fs.readFileSync(path.join(root, ".om", "config.json"), "utf8")).scopeId ?? null; } catch { return null; }
}

const KINDS = { decision: "decision", procedure: "procedure", problem: "problem", fix: "procedure", antipattern: "antipattern", test: "artifact" };

// Non `fetch`: verso un server HTTP/2 (tailscale serve) tiene una connessione sola e ci manda i POST uno alla volta,
// quindi le ricerche di piu' agenti si mettevano in fila (misurato il 22/12: 3 al secondo invece di 12-19).
const AGENTS = { "http:": new http.Agent({ keepAlive: true, maxSockets: 16 }), "https:": new https.Agent({ keepAlive: true, maxSockets: 16 }) };
const READS = /^(memory_(search|context|recent|get)|scope_list|whoami|project_resolve|code_(overview|find|callers|impact))$/;
function post(url, headers, body, timeoutMs, retry = false) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const signal = AbortSignal.timeout(timeoutMs);
    const req = (u.protocol === "https:" ? https : http).request(u, {
      method: "POST", agent: AGENTS[u.protocol], signal, headers: { ...headers, "content-length": Buffer.byteLength(body) },
    }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("error", (e) => reject(signal.aborted ? signal.reason : e));
      res.on("end", () => resolve({ status: res.statusCode, raw: Buffer.concat(parts).toString("utf8") }));
    });
    req.on("error", (e) => {
      if (signal.aborted) return reject(signal.reason);
      // Connessione riusata che il server aveva gia' chiuso: una lettura si rifa una volta (una scrittura no: potrebbe essere arrivata).
      if (retry && req.reusedSocket && e.code === "ECONNRESET") return resolve(post(url, headers, body, timeoutMs));
      reject(e);
    });
    req.end(body);
  });
}

export async function omCall(cfg, op, body, timeoutMs = op === "memory_remember" ? 40_000 : 20_000) {
  const { status, raw } = await post(`${cfg.url}/v1/${op}`, { "content-type": "application/json", authorization: `Bearer ${cfg.key}` }, JSON.stringify(body), timeoutMs, READS.test(op));
  let data = {}; try { data = raw ? JSON.parse(raw) : {}; } catch { /* corpo non JSON */ }
  if (status < 200 || status > 299) { const e = new Error(`${op}: HTTP ${status}`); e.status = status; throw e; }
  return data.result ?? data;
}

// Le scritture vanno una alla volta e, se il server risponde 5xx sotto raffica, si ripetono con una pausa.
let chain = Promise.resolve();
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
export function omWrite(call, cfg, op, body) {
  const run = async () => {
    for (let i = 0; ; i++) {
      try { return await call(cfg, op, body); } catch (e) { if (i >= 3 || !(e.status >= 500)) throw e; await pause(400 * 2 ** i); }
    }
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

const json = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const readBody = async (req) => { const c = []; for await (const x of req) c.push(x); try { return JSON.parse(Buffer.concat(c).toString() || "{}"); } catch { return {}; } };

// Ricerca di sola lettura nelle memorie om, anche fuori dal progetto yano: la usano l'orchestratore e la CLI.
// `about`: "infra" (server e rete), il nome di un progetto o di una collezione, oppure niente (tutte).
export const INFRA_SCOPES = ["infra-tailscale", "my-infra"];
// La mappa dei server è un fatto solo in infra-tailscale: la ricerca per somiglianza non lo mette in cima, quindi la si chiede a parte.
const FLEET = { subject: "Flotta server", predicate: "mappa", query: "Mappa della flotta server di Alessio" };
const ABOUT_SERVERS = /\b(servers?|flotta|tailscale|infrastruttura|indirizz[io] ip)\b/i;
// I pezzi di documento sono lunghi e ripetitivi; un fatto (es. la mappa dei server) va letto intero.
const DOC_CHARS = 900, FACT_CHARS = 2200, TOTAL_CHARS = 9000;
export async function omSearch({ query, about, limit } = {}, { config = omConfig, call = omCall } = {}) {
  const q = String(query ?? "").trim().slice(0, 1000);
  if (!q) throw new Error("the search text is required");
  const cfg = config();
  if (!cfg) throw new Error("omni-memory is not configured on this computer (~/.config/omni)");
  const list = await call(cfg, "scope_list", {});
  const scopes = Array.isArray(list) ? list : list?.scopes ?? [];
  const names = new Map(scopes.map((s) => [s.id, s.name]));
  const key = String(about ?? "").trim().toLowerCase();
  let wanted = null;
  if (key && key !== "all" && key !== "tutto") {
    const match = key === "infra" ? INFRA_SCOPES : [key];
    wanted = scopes.filter((s) => match.includes(String(s.name).toLowerCase())).map((s) => s.id);
    if (!wanted.length) throw new Error(`no memory named "${about}" (use "infra", a project name, or nothing)`);
  }
  const max = Math.min(Math.max(Math.trunc(Number(limit)) || 10, 1), 20);
  const fleetScope = (key === "infra" || (!wanted && ABOUT_SERVERS.test(q))) && scopes.find((s) => s.name === INFRA_SCOPES[0])?.id;
  const [r, f] = await Promise.all([
    call(cfg, "memory_search", { query: q, ...(wanted ? { scopes: wanted } : {}), limit: max, budgetTokens: 4000 }),
    fleetScope ? call(cfg, "memory_search", { query: FLEET.query, scopes: [fleetScope], types: ["fact"], limit: 10, budgetTokens: 6000 }).catch(() => null) : null,
  ]);
  const map = (f?.hits ?? []).map((h) => h.memory).find((m) => m?.subject === FLEET.subject && m.predicate === FLEET.predicate);
  const hits = [];
  let used = 0;
  for (const m of [map, ...(r?.hits ?? []).map((h) => h.memory).filter((x) => x?.id === undefined || x.id !== map?.id)]) {
    if (!m?.statement) continue;
    const text = String(m.statement).slice(0, m.type === "artifact" ? DOC_CHARS : FACT_CHARS);
    if (used + text.length > TOTAL_CHARS) break;
    used += text.length;
    hits.push({ where: names.get(m.scopeId) ?? m.scopeId, type: m.type, date: String(m.validFrom ?? m.recordedAt ?? "").slice(0, 10), ...(m.type === "artifact" && m.subject ? { file: m.subject } : {}), text });
  }
  return hits;
}
export const formatHits = (hits) => hits.length
  ? hits.map((h) => `[${h.where} · ${h.file ?? h.type} · ${h.date}] ${h.text.replace(/\n{2,}/g, "\n")}`).join("\n")
  : "nothing found";

export function startOmShim({ port = Number(process.env.YANO_MEMORY_PORT || 6767), log = () => {}, config = omConfig, scope = yanoScope, call = omCall } = {}) {
  // "Sto bene" vuol dire che om risponde davvero, non solo che è configurato (esito tenuto 30 s).
  let seen = { at: 0, ok: false };
  const reachable = async (cfg) => {
    if (Date.now() - seen.at < 30_000 && seen.ok) return true;
    try { await call(cfg, "whoami", {}, 2500); seen = { at: Date.now(), ok: true }; } catch (err) { seen = { at: Date.now(), ok: false }; log(`memoria (om): ${err.message}`); }
    return seen.ok;
  };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      if (req.method === "GET" && url.pathname === "/health") {
        const cfg = config(); const sc = scope();
        const ok = Boolean(cfg && sc) && await reachable(cfg);
        return json(res, ok ? 200 : 503, { ok, backend: "omni-memory", ...(ok ? {} : { error: cfg && sc ? "omni-memory does not answer" : "omni-memory non configurato" }) });
      }
      const cfg = config(), scopeId = scope();
      if (!cfg || !scopeId) return json(res, 503, { error: "omni-memory non configurato" });
      const m = /^\/ns\/([a-z0-9_-]+)\/(document|search|profile)$/.exec(url.pathname);
      if (req.method === "POST" && m) {
        const [, ns, action] = m;
        const body = await readBody(req);
        if (action === "document") {
          const text = String(body.content ?? body.text ?? "").slice(0, 4000);
          if (!text) return json(res, 400, { error: "contenuto vuoto" });
          const meta = body.metadata ?? {};
          const mem = await omWrite(call, cfg, "memory_remember", { scopeId, type: KINDS[meta.kind] ?? "fact", statement: text, subject: ns });
          return json(res, 200, { id: mem.id });
        }
        if (action === "search") {
          const limit = Math.min(Number(body.limit) || 5, 20);
          const r = await call(cfg, "memory_search", { query: String(body.query ?? "").slice(0, 1000) || ns, scopes: [scopeId], limit: Math.min(limit * 5, 50), budgetTokens: 2000 });
          const results = (r.hits ?? []).map((h) => h.memory).filter((x) => x?.subject === ns).slice(0, limit)
            .map((x) => ({ id: x.id, content: x.statement, metadata: { kind: x.type, at: x.recordedAt }, createdAt: x.recordedAt }));
          return json(res, 200, { results });
        }
        const r = await call(cfg, "memory_recent", { scopes: [scopeId], limit: 30 });
        const mems = (Array.isArray(r) ? r : r.memories ?? r.hits ?? []).map((h) => h.memory ?? h).filter((x) => x?.subject === ns).slice(0, 10);
        return json(res, 200, { profile: { static: mems.map((x) => x.statement), dynamic: [] } });
      }
      if (req.method === "DELETE" && /^\/v3\/documents\//.test(url.pathname)) return json(res, 200, { ok: true });
      return json(res, 404, { error: "rotta sconosciuta" });
    } catch (err) {
      log(`memoria (om): ${err.message}`);
      json(res, 502, { error: err.message });
    }
  });
  server.on("error", (err) => log(`memoria (om): ${err.code === "EADDRINUSE" ? "porta occupata, la memoria è già servita" : err.message}`));
  server.listen(port, "127.0.0.1");
  return server;
}

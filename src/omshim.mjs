// Memoria di yano su omni-memory.
// Stesse rotte di supermemory (/ns/<ns>/document|search|profile, /v3/documents/<id>, /health) servite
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

export function startOmShim({ port = Number(process.env.YANO_MEMORY_PORT || 6767), log = () => {}, config = omConfig, scope = yanoScope, call = omCall } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      if (req.method === "GET" && url.pathname === "/health") {
        const cfg = config(); const sc = scope();
        return json(res, cfg && sc ? 200 : 503, { ok: Boolean(cfg && sc), backend: "omni-memory" });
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

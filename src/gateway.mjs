// Gateway: l'unica porta dei container verso llmProxy e memoria. Codice deterministico, nessun LLM.
// Il team si presenta con la sua password; le chiavi vere restano sul Mac.
import fs from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { readSecrets } from "./secrets.mjs";
import { cacheSessionId } from "./context.mjs";
import { REV } from "./rev.mjs";
import { codeConfig } from "./omcode.mjs";
import * as envVault from "./env.mjs";
import "./vault.mjs"; // le chiavi dei provider possono stare in cassaforte
import * as providers from "./providers.mjs";
import * as mcpOauth from "./mcpoauth.mjs";
import { teamUses } from "./mcpmanage.mjs";

export const PORT = Number(process.env.YANO_GATEWAY_PORT || 7046);

export function llmUpstream() {
  const p = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".pi", "agent", "models.json"), "utf8")).providers.llmproxy;
  return { base: p.baseUrl.replace(/\/$/, "").replace(/\/v1$/, ""), key: p.apiKey };
}

export function memoryUpstream() {
  const base = process.env.YANO_MEMORY_URL || "http://127.0.0.1:6767";
  return { base, key: "" };
}

// Solo inferenza: llmProxy ha anche funzioni di gestione che un team non deve toccare.
const LLM_ROUTES = { "POST /v1/messages": 1, "POST /v1/messages/count_tokens": 1, "GET /v1/models": 1, "GET /health": 1 };

// Spazi di un team: i propri ruoli in lettura e scrittura, quelli comuni in sola lettura.
// `team_<team>` non è più concesso: nessuno lo scriveva né lo leggeva (permesso morto).
export function memoryAccess(team, namespace) {
  if (team === "orchestrator") return null; // nessuno spazio: lo strumento yano_memory non esiste per lui
  if (new RegExp(`^ruolo_${team}_[a-z0-9-]+$`).test(namespace)) return "rw";
  if (namespace === "utente" || /^progetto_[a-z0-9-]+$/.test(namespace)) return "r";
  return null;
}

export const strictDefault = () => process.env.YANO_STRICT_MODEL !== "0";

const MEMORY_ACTIONS = { search: "r", profile: "r", document: "w" };
// Il grafo del codice è in sola lettura per gli agenti; code_index resta al motore sul Mac.
const CODE_READ = new Set(["code_overview", "code_find", "code_callers", "code_impact"]);
export const codeUpstream = () => { const c = codeConfig(); return c ? { base: c.url, key: c.key } : null; };
// Celeris (decisioni veloci della QA a obiettivi, visual/s1.mjs): la chiave resta sul Mac, il team usa la sua password.
export const celerisUpstream = () => { const key = envVault.get("CELERIS_API_KEY"); return key ? { base: (envVault.get("CELERIS_BASE_URL") || "https://inference.celeris.ai/celeris-1-decision").replace(/\/+$/, ""), key } : null; };

// Guasti visti in diretta (credito finito, limiti, errori del provider): il daemon li legge e rivede subito i modelli.
export const availabilityFile = () => path.join(process.env.YANO_HOME || path.join(os.homedir(), ".yano"), "availability.jsonl");
export const failureKind = (status) => (status === 402 ? "credit" : status === 429 ? "rate" : status >= 500 ? "server" : null);
function recordFailure(file, model, status, team, log) {
  const kind = failureKind(status);
  if (!kind || !model) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ at: Date.now(), model: String(model).slice(0, 120), status, kind, team }) + "\n", { mode: 0o600 });
  } catch (err) { log(`gateway: registro guasti: ${err.message}`); }
}

// Confronto a tempo costante (digest di pari lunghezza): niente indizi sul token dalla durata della risposta.
const sameToken = (a, b) => typeof a === "string" && typeof b === "string" &&
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

export function startGateway({ port = PORT, failures = availabilityFile(), llm = llmUpstream, memory = memoryUpstream, code = codeUpstream, celeris = celerisUpstream, direct = providers, oauth = mcpOauth, uses = teamUses, tokens = () => readSecrets()?.gateway ?? {}, log = () => {} } = {}) {
  const teamOf = (req) => {
    const token = req.headers["x-api-key"] || String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    return token ? Object.entries(tokens()).find(([, t]) => sameToken(t, token))?.[0] : undefined;
  };
  const reply = (res, status, message) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message } }));
  };

  const server = http.createServer(async (req, res) => {
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    try {
      const url = new URL(req.url, "http://gateway");
      if (url.pathname === "/ping") return res.end("yano-gateway");
      // Chi sta parlando è questo processo, col commit che esegue: nessun segreto, solo 127.0.0.1.
      if (url.pathname === "/version") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ name: "gateway", rev: REV, pid: process.pid }));
      }
      // Ritorno dal browser dopo un accesso OAuth: lo protegge lo `state`, usa e getta.
      if (url.pathname === "/oauth/callback" && req.method === "GET") {
        let text;
        try { text = `${await oauth.finish(Object.fromEntries(url.searchParams))}: collegato. Puoi chiudere questa pagina. / Connected. You can close this page.`; } catch (err) { text = `Non riuscito / Failed: ${err.message}`; }
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        return res.end(text);
      }
      const team = teamOf(req);
      if (!team) return reply(res, 401, "password del team mancante o sbagliata");

      let target;
      let headers;
      const space = /^\/memory\/([A-Za-z0-9_-]+)\/(\w+)$/.exec(url.pathname);
      const directReq = /^\/direct\/([a-z][a-z0-9-]*)(\/[a-z0-9_/]+)$/.exec(url.pathname);
      const mcpReq = /^\/mcp\/([a-z0-9_-]{1,40})$/.exec(url.pathname);
      const codeReq = /^\/code\/(?:v1\/)?([a-z_]+)$/.exec(url.pathname);
      if (url.pathname.startsWith("/llm/")) {
        const route = url.pathname.slice(4);
        if (!LLM_ROUTES[`${req.method} ${route}`]) return reply(res, 403, "operazione non consentita");
        const up = llm();
        target = up.base + route + url.search;
        headers = { "x-api-key": up.key, authorization: `Bearer ${up.key}` };
        for (const h of ["content-type", "accept", "anthropic-version", "anthropic-beta", "user-agent"]) if (req.headers[h]) headers[h] = req.headers[h];
        // La cache dei prompt di llmProxy si ritrova solo con una sessione stabile: validata, mai com'è.
        const session = cacheSessionId(req.headers["x-opencode-session"]);
        if (session) headers["x-opencode-session"] = session;
        // Modello vincolato alla QA visuale: dato del client, solo true/false, altrimenti scartato.
        // Di norma è il gateway a imporlo: un agente deve girare sul modello deciso da yano, mai su un altro
        // più caro o senza cache. YANO_STRICT_MODEL=0 lo spegne; un client può chiederlo esplicitamente.
        const strict = req.headers["x-llmproxy-strict-model"];
        if (strict === "true" || strict === "false") headers["x-llmproxy-strict-model"] = strict;
        else if (strictDefault() && req.method === "POST") headers["x-llmproxy-strict-model"] = "true";
      } else if (directReq) {
        // Un provider diretto (OpenAI, Anthropic…): solo inferenza, con la chiave che sta sul Mac.
        target = req.method === "POST" ? direct.target(directReq[1], directReq[2]) : null;
        if (!target) return reply(res, 403, "operazione non consentita");
        const secret = direct.key(directReq[1]);
        if (!secret) return reply(res, 401, `manca la chiave di ${directReq[1]}: yano env set ${direct.keyName(directReq[1])}`);
        target += url.search;
        headers = { ...direct.headers(directReq[1], secret) };
        for (const h of ["content-type", "accept", "anthropic-version", "anthropic-beta", "user-agent"]) if (req.headers[h]) headers[h] = req.headers[h];
      } else if (mcpReq) {
        // Server MCP con accesso dal browser: il token sta qui, l'agente presenta solo la password del team.
        if (!["POST", "GET", "DELETE"].includes(req.method) || !uses(team, mcpReq[1])) return reply(res, 403, `il team ${team} non può usare l'MCP ${mcpReq[1]}`);
        let up;
        try { up = await oauth.access(mcpReq[1]); } catch (err) { log(`gateway: mcp ${mcpReq[1]}: ${err.message}`); return reply(res, 502, err.message); }
        target = up.url;
        headers = { authorization: `Bearer ${up.token}` };
        for (const h of ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"]) if (req.headers[h]) headers[h] = req.headers[h];
      } else if (url.pathname === "/celeris/v1/systemone") {
        if (req.method !== "POST") return reply(res, 403, "operazione non consentita");
        const up = celeris();
        if (!up) return reply(res, 503, "Celeris non configurato");
        target = `${up.base}/v1/systemone`;
        headers = { authorization: `Bearer ${up.key}`, "content-type": "application/json" };
      } else if (codeReq) {
        const op = codeReq[1];
        if (req.method !== "POST" || !CODE_READ.has(op)) {
          log(`gateway: ${team} rifiutato su code/${op}`);
          return reply(res, 403, `il team ${team} non può usare code/${op}`);
        }
        const up = code();
        if (!up) return reply(res, 503, "grafo del codice non configurato");
        target = `${up.base}/v1/${op}`;
        headers = { authorization: `Bearer ${up.key}`, "content-type": "application/json" };
      } else if (space) {
        const [, namespace, action] = space;
        const access = memoryAccess(team, namespace);
        const need = MEMORY_ACTIONS[action];
        if (req.method !== "POST" || !need || !access || (need === "w" && access !== "rw")) {
          log(`gateway: ${team} rifiutato su ${namespace}/${action}`);
          return reply(res, 403, `il team ${team} non può usare ${namespace}/${action}`);
        }
        const up = memory();
        target = `${up.base}/ns/${namespace}/${action}`;
        headers = { authorization: `Bearer ${up.key}`, "content-type": "application/json" };
      } else return reply(res, 404, "indirizzo sconosciuto");

      const chunks = [];
      for await (const c of req) chunks.push(c);
      let model = null;
      if (url.pathname === "/llm/v1/messages") { try { model = JSON.parse(Buffer.concat(chunks).toString()).model ?? null; } catch { /* corpo non JSON: nessun modello */ } }
      if (directReq) {
        try { model = direct.idOf(directReq[1], JSON.parse(Buffer.concat(chunks).toString()).model); } catch { /* sotto: rifiutato */ }
        if (!direct.allowed(team, model)) {
          log(`gateway: ${team} rifiutato su ${model ?? directReq[1]}`);
          return reply(res, 403, `il team ${team} non può usare ${model ?? directReq[1]}`);
        }
      }
      const r = await fetch(target, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks), signal: abort.signal, redirect: "manual" });
      // Una chiave diretta rifiutata non torna a funzionare da sola: vale come credito finito.
      recordFailure(failures, model, directReq && [401, 403].includes(r.status) ? 402 : r.status, team, log);
      // Se llmProxy ha servito un altro modello, resta scritto: è consumo non voluto.
      if (r.headers.get("x-llmproxy-model-substituted") === "true") log(`gateway: SOSTITUZIONE modello per ${team}: servito ${r.headers.get("x-llmproxy-model") ?? "?"}`);
      const out = {};
      for (const h of ["content-type", "cache-control", "retry-after", "request-id", "mcp-session-id"]) if (r.headers.get(h)) out[h] = r.headers.get(h);
      res.writeHead(r.status, out);
      // Streaming: ogni pezzo passa appena arriva.
      if (!r.body) return res.end();
      Readable.fromWeb(r.body).on("error", () => res.destroy()).pipe(res);
    } catch (err) {
      if (abort.signal.aborted) return;
      log(`gateway: ${err.message}`);
      if (res.headersSent) res.destroy();
      else reply(res, 502, "servizio a monte non raggiungibile");
    }
  });
  server.requestTimeout = 0;
  return new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", () => resolve(server)));
}

// Processo a sé: i comandi sincroni del motore non devono fermare le risposte in streaming.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await startGateway({ log: (m) => console.log(`${new Date().toISOString()} ${m}`) });
  console.log(`${new Date().toISOString()} gateway in ascolto su 127.0.0.1:${PORT}`);
}

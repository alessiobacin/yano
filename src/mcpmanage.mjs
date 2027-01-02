// Gestione degli MCP e delle API degli agenti (`yano mcp …`, `yano api mode`): aggiunte e modalità stanno
// in ~/.yano/mcp-servers.json (mai nei team.json del repo), il catalogo misurato in ~/.yano/mcp-catalog.json.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOME, ROOT, listTeams, loadTeam, readJson, writeJson } from "./config.mjs";
import * as envFile from "./env.mjs";
import * as known from "./mcpknown.mjs";
import * as oauth from "./mcpoauth.mjs";
import { DEFAULT_MODE, MODES, estimateTokens, normalizeMode, readUsage, USAGE_FILE } from "./mcptools.mjs";

export const API_MODES = ["progressive", "classic"];
const overlayFile = (home) => path.join(home, "mcp-servers.json");
const catalogFile = (home) => path.join(home, "mcp-catalog.json");
const read = (file, fallback) => (fs.existsSync(file) ? readJson(file) : fallback);

export const loadOverlay = (home = HOME) => ({ agents: {}, ...read(overlayFile(home), {}) });
const saveOverlay = (o, home) => writeJson(overlayFile(home), o);
export const loadCatalog = (home = HOME) => read(catalogFile(home), {});

/** Il profilo di un agente con le scelte dell'utente sopra quelle del team. */
export function applyOverlay(spec = {}, team, role, overlay = loadOverlay()) {
  const own = overlay.agents[`${team}/${role}`] ?? {};
  const mcp = { ...(spec.mcp ?? {}) };
  for (const [name, config] of Object.entries(own.servers ?? {})) {
    if (config === null) delete mcp[name];
    else mcp[name] = config;
  }
  const mcpMode = own.mode ?? overlay.mode ?? spec.mcpMode;
  return { ...spec, mcp, ...(mcpMode ? { mcpMode } : {}) };
}

export const apiMode = (overlay = loadOverlay()) => (API_MODES.includes(overlay.apiMode) ? overlay.apiMode : "progressive");

/** Tutti gli agenti di tutti i team, con i server effettivi. */
export function agents({ team, role } = {}, home = HOME) {
  const overlay = loadOverlay(home);
  const out = [];
  for (const t of listTeams().map((x) => x.name)) {
    if (team && t !== team) continue;
    for (const [r, spec] of Object.entries(loadTeam(t).agents ?? {})) {
      if (role && r !== role) continue;
      const eff = applyOverlay(spec, t, r, overlay);
      out.push({ team: t, role: r, mode: normalizeMode(eff.mcpMode ?? process.env.YANO_MCP_MODE), servers: eff.mcp });
    }
  }
  return out;
}

export const envFileValues = (home = HOME) => {
  const file = path.join(home, ".env");
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(fs.readFileSync(file, "utf8").split("\n").flatMap((line) => {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/.exec(line);
    return m ? [[m[1], m[2].trim().replace(/^["']|["']$/g, "")]] : [];
  }));
};

const needs = (config) => [...new Set([...(config.requires ?? []), ...[...JSON.stringify({ e: config.env, h: config.headers, u: config.url }).matchAll(/\$\{([A-Z_][A-Z0-9_]*)\}/g)].map((m) => m[1])])];

// Le mette il motore quando avvia l'agente: non vanno scritte a mano.
const ENGINE_KEYS = new Set(["YANO_CODE_URL", "YANO_TEAM_TOKEN", "OMNI_YANO_SCOPE"]);

/** Un server per riga, con chi lo usa e le chiavi che gli servono (solo nomi, mai valori). */
export function servers(filter = {}, home = HOME) {
  const values = { ...process.env, ...envFileValues(home) };
  const catalog = loadCatalog(home);
  const byName = new Map();
  for (const a of agents(filter, home)) {
    for (const [name, config] of Object.entries(a.servers)) {
      const s = byName.get(name) ?? { name, type: config.url ? "http" : "stdio", ...(config.auth === "oauth" ? { auth: "oauth", connected: oauth.connected(name), ownClient: config.client === "manual" && !oauth.hasClient(name, config) } : {}), target: config.url ?? [config.command, ...(config.args ?? [])].join(" "), keys: needs(config).map((k) => ({ name: k, set: Boolean(values[k]), ...(ENGINE_KEYS.has(k) ? { engine: true } : {}) })), agents: [], config, last: catalog[name] ?? null };
      s.agents.push({ agent: `${a.team}/${a.role}`, mode: a.mode });
      byName.set(name, s);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const agentKey = (team, role) => {
  const spec = loadTeam(team).agents?.[role];
  if (!spec) throw new Error(`unknown agent: ${team}/${role} (see: yano mcp list)`);
  return `${team}/${role}`;
};

export function addServer({ team, role, name, url, command, args = [], keys = [], from }, home = HOME) {
  if (!/^[a-z0-9_-]{1,40}$/.test(name ?? "")) throw new Error("server name: lowercase letters, digits, - and _");
  if (from) {
    // Copia la configurazione che un altro agente ha già: stessi comando, variabili e intestazioni.
    const [t, r] = String(from).split("/");
    const source = applyOverlay(loadTeam(t).agents?.[r] ?? {}, t, r, loadOverlay(home)).mcp?.[name];
    if (!source) throw new Error(`${from} has no MCP server "${name}"`);
    const overlay = loadOverlay(home);
    ((overlay.agents[agentKey(team, role)] ??= {}).servers ??= {})[name] = source;
    saveOverlay(overlay, home);
    return source;
  }
  if (!url === !command) throw new Error("give exactly one of --url or a command after --");
  const key = agentKey(team, role);
  for (const k of keys) if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) throw new Error(`invalid variable name: ${k}`);
  const env = Object.fromEntries(keys.map((k) => [k, `\${${k}}`]));
  const config = { ...(url ? { url, ...(keys.length ? { headers: { Authorization: `Bearer \${${keys[0]}}` } } : {}) } : { command, args, ...(keys.length ? { env } : {}) }), ...(keys.length ? { requires: keys } : {}), exposure: "deferred" };
  const overlay = loadOverlay(home);
  const agent = (overlay.agents[key] ??= {});
  (agent.servers ??= {})[name] = config;
  saveOverlay(overlay, home);
  return config;
}

/**
 * I server che il team si è portato dietro ma che nessuno ha ancora acceso per questo agente, con ciò che manca:
 * chiavi (solo i nomi), accesso dal browser, indirizzo. Sono scelte pronte, non configurazioni da scrivere.
 */
export function available(team, role, { team: spec = loadTeam(team), home = HOME, vaultNames = [] } = {}) {
  const values = { ...process.env, ...envFileValues(home) };
  const active = applyOverlay(spec.agents?.[role] ?? {}, team, role, loadOverlay(home)).mcp;
  const out = new Map();
  for (const [raw, entry] of Object.entries(spec.mcpAvailable ?? {})) {
    if (!entry.roles?.includes(role)) continue;
    const name = known.canonical(raw);
    if (active[name] || out.has(name)) continue;
    const config = known.complete(name, entry.config);
    const info = Object.hasOwn(known.KNOWN, name) ? known.KNOWN[name] : {};
    out.set(name, {
      name, it: info.it ?? entry.about?.it ?? "", en: info.en ?? entry.about?.en ?? "", ...(info.get ? { get: info.get } : {}),
      configured: Boolean(config),
      target: config ? config.url ?? [config.command, ...(config.args ?? [])].join(" ") : "",
      ...(config?.auth === "oauth" ? { auth: "oauth", connected: oauth.connected(name), ownClient: config.client === "manual" && !oauth.hasClient(name, config) } : {}),
      keys: (config ? needs(config) : []).map((k) => ({ name: k, set: Boolean(values[k]), vault: vaultMatches(k, vaultNames) })),
    });
  }
  return [...out.values()];
}

const plain = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]/g, "");
/** Segreti già in cassaforte che sembrano la chiave cercata (per nome): si propongono, decide l'utente. */
export function vaultMatches(key, names) {
  const wanted = [plain(key), plain(key.replace(/_(ACCESS_)?TOKEN$|_API_KEY$/, ""))].filter((w, i) => w.length >= (i ? 9 : 5));
  return names.filter((n) => wanted.some((w) => plain(n).endsWith(w)));
}

const availableConfig = (team, role, name, url) => {
  const raw = Object.entries(loadTeam(team).mcpAvailable ?? {}).find(([n, e]) => known.canonical(n) === name && e.roles?.includes(role));
  const config = raw ? known.complete(name, raw[1].config) : Object.hasOwn(known.KNOWN, name) ? known.complete(name, null) : null;
  if (!raw && !config) throw new Error(`"${name}" is not among the servers ready for ${team}/${role} (see: yano team show ${team})`);
  if (config) return config;
  if (!url) throw new Error(`${name}: its address is missing (yano mcp enable ${name} --team ${team} --role ${role} --url https://…)`);
  const u = new URL(url);
  if (u.protocol !== "https:" || u.username || u.search) throw new Error("the address must start with https:// and carry no credentials");
  // Un server MCP remoto senza chiave quasi sempre chiede di entrare dal browser.
  return { url, auth: "oauth", exposure: "deferred" };
};

/** Accende un server pronto. Ciò che manca non blocca: resta spento per l'agente finché non arriva. */
export function enableServer({ team, role, name, url }, home = HOME) {
  const key = agentKey(team, role);
  const config = availableConfig(team, role, name, url);
  const keys = needs(config);
  const overlay = loadOverlay(home);
  ((overlay.agents[key] ??= {}).servers ??= {})[name] = { ...config, ...(keys.length ? { requires: keys } : {}) };
  saveOverlay(overlay, home);
  return { missing: keys.filter((k) => !envFileValues(home)[k]), connect: config.auth === "oauth" && !oauth.connected(name) };
}

/** Accende a ogni agente del team i server a cui non manca niente. */
export function enableReady(team, home = HOME) {
  const spec = loadTeam(team);
  return Object.keys(spec.agents).flatMap((role) => available(team, role, { team: spec, home })
    .filter((s) => s.configured && s.keys.every((k) => k.set) && !(s.auth === "oauth" && !s.connected))
    .map((s) => { enableServer({ team, role, name: s.name }, home); return `${role}/${s.name}`; }));
}

/** La configurazione OAuth di un server, acceso o solo pronto (serve all'accesso dal browser). */
export function oauthConfig(name) {
  for (const a of agents()) if (a.servers[name]?.auth === "oauth") return a.servers[name];
  const config = known.complete(name, null);
  if (config?.auth === "oauth") return config;
  throw new Error(`no MCP server "${name}" with browser sign-in`);
}
/** Il team ha un agente a cui questo server è stato acceso? Lo chiede il gateway a ogni richiesta. */
export const teamUses = (team, name) => agents({ team }).some((a) => a.servers[name]?.auth === "oauth");

export function removeServer({ team, role, name }, home = HOME) {
  const key = agentKey(team, role);
  const overlay = loadOverlay(home);
  const agent = (overlay.agents[key] ??= {});
  const builtIn = Boolean(loadTeam(team).agents[role].mcp?.[name]);
  if (!builtIn && !agent.servers?.[name]) throw new Error(`${key} has no MCP server "${name}"`);
  agent.servers ??= {};
  if (builtIn) agent.servers[name] = null;
  else delete agent.servers[name];
  saveOverlay(overlay, home);
}

export function setMode({ mode, team, role }, home = HOME) {
  if (!MODES.includes(mode)) throw new Error(`unknown MCP mode: ${mode} (${MODES.join(", ")})`);
  const overlay = loadOverlay(home);
  if (!team) {
    overlay.mode = mode;
    for (const a of Object.values(overlay.agents)) delete a.mode;
  } else {
    for (const a of agents({ team, role }, home)) (overlay.agents[`${a.team}/${a.role}`] ??= {}).mode = mode;
    if (!agents({ team, role }, home).length) throw new Error(`unknown agent: ${team}${role ? `/${role}` : ""}`);
  }
  saveOverlay(overlay, home);
}

export function setApiMode(mode, home = HOME) {
  if (!API_MODES.includes(mode)) throw new Error(`unknown API mode: ${mode} (${API_MODES.join(", ")})`);
  saveOverlay({ ...loadOverlay(home), apiMode: mode }, home);
}

export const defaultMode = (home = HOME) => loadOverlay(home).mode ?? DEFAULT_MODE;

// ---- prova di un server: initialize + tools/list, come farebbe l'agente ----
const INIT = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "yano-mcp-test", version: "1" } };
const fill = (value, values) => String(value).replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, k) => values[k] ?? "");

function probeStdio(config, values, timeoutMs) {
  return new Promise((resolve, reject) => {
    const command = config.command === "yano" ? process.execPath : config.command;
    const args = [...(config.command === "yano" ? [path.join(ROOT, "bin", "yano.mjs")] : []), ...(config.args ?? []).map((a) => fill(a, values))];
    const env = { PATH: process.env.PATH, HOME: os.homedir(), ...Object.fromEntries(Object.entries(config.env ?? {}).map(([k, v]) => [k, fill(v, values)])) };
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    let errors = "";
    const done = (fn, value) => { clearTimeout(timer); child.kill(); fn(value); };
    const timer = setTimeout(() => done(reject, new Error(`no answer in ${timeoutMs / 1000}s${errors ? `: ${errors.slice(-200)}` : ""}`)), timeoutMs);
    const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
    child.stdin.on("error", () => {});
    child.on("error", (err) => done(reject, err));
    child.on("exit", (code) => done(reject, new Error(`exited with code ${code}${errors ? `: ${errors.slice(-200).trim()}` : ""}`)));
    child.stderr.on("data", (d) => { errors = (errors + d).slice(-1000); });
    child.stdout.on("data", (d) => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) { if (m.error) return done(reject, new Error(m.error.message)); send({ method: "notifications/initialized" }); send({ id: 2, method: "tools/list" }); }
        if (m.id === 2) return m.error ? done(reject, new Error(m.error.message)) : done(resolve, m.result.tools ?? []);
      }
    });
    send({ id: 1, method: "initialize", params: INIT });
  });
}

async function probeHttp(config, values, timeoutMs) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...Object.fromEntries(Object.entries(config.headers ?? {}).map(([k, v]) => [k, fill(v, values)])) };
  const url = fill(config.url, values);
  const rpc = async (body) => {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...body }), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const session = res.headers.get("mcp-session-id");
    if (session) headers["mcp-session-id"] = session;
    if (body.id === undefined) return null;
    const raw = await res.text();
    const json = raw.trimStart().startsWith("{") ? raw : raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).find((l) => l.includes(`"id":${body.id}`));
    const m = JSON.parse(json);
    if (m.error) throw new Error(m.error.message);
    return m.result;
  };
  await rpc({ id: 1, method: "initialize", params: INIT });
  await rpc({ method: "notifications/initialized" });
  return (await rpc({ id: 2, method: "tools/list" })).tools ?? [];
}

/** Prova i server e ricorda strumenti e peso degli schemi (serve alla stima del risparmio). */
export async function test({ name, team, role, timeoutMs = 45_000 } = {}, home = HOME) {
  const list = servers({ team, role }, home).filter((s) => !name || s.name === name);
  if (name && !list.length) throw new Error(`no MCP server named "${name}" (see: yano mcp list)`);
  const values = { ...process.env, ...envFileValues(home) };
  for (const [k, v] of Object.entries(values)) if (envFile.refOf(v)) values[k] = envFile.value(k);
  const catalog = loadCatalog(home);
  const results = [];
  for (const s of list) {
    const missing = s.keys.filter((k) => !k.set && !k.engine).map((k) => k.name);
    let result;
    if (s.keys.some((k) => k.engine && !k.set)) result = { ok: true, skipped: "needs values set by the engine at run time: not testable from the terminal", tools: [], schemaTokens: catalog[s.name]?.schemaTokens ?? 0, ms: 0 };
    else if (missing.length) result = { ok: false, error: `missing variables: ${missing.join(", ")} (yano env set <NAME>)` };
    else {
      const started = Date.now();
      try {
        let config = s.config;
        if (s.auth === "oauth") {
          const { url, token } = await oauth.access(s.name);
          config = { url, headers: { Authorization: `Bearer ${token}` } };
        }
        const tools = await (s.type === "http" ? probeHttp : probeStdio)(config, values, timeoutMs);
        result = { ok: true, tools: tools.map((t) => t.name), schemaTokens: estimateTokens(tools), ms: Date.now() - started };
      } catch (err) {
        result = { ok: false, error: String(err.message).slice(0, 300) };
      }
    }
    catalog[s.name] = { at: new Date().toISOString(), ...result };
    results.push({ name: s.name, ...result });
  }
  writeJson(catalogFile(home), catalog);
  return results;
}

/**
 * Uso e risparmio stimato del caricamento progressivo. Per ogni sessione di un agente lo schema intero
 * NON entra nel prompt: il risparmio è il suo peso (misurato da `yano mcp test`, o dalle specifiche API)
 * meno ciò che l'agente ha poi chiesto di vedere. Sono stime (caratteri/4), non token fatturati.
 */
export function stats({ days = 30 } = {}, home = HOME) {
  const rows = readUsage(USAGE_FILE(home), { since: Date.now() - days * 86_400_000 });
  const catalog = loadCatalog(home);
  const sessions = rows.filter((r) => r.via === "session");
  const calls = rows.filter((r) => r.via !== "session");
  const unmeasured = new Set();
  let notLoaded = 0;
  for (const s of sessions) {
    notLoaded += s.apiTokens ?? 0;
    for (const name of s.servers ?? []) {
      if (catalog[name]?.schemaTokens) notLoaded += catalog[name].schemaTokens;
      else unmeasured.add(name);
    }
  }
  const loaded = calls.filter((r) => r.via === "api" && r.tool !== "call").reduce((n, r) => n + r.tokensEst, 0)
    // Uno strumento MCP usato per la prima volta in un giorno da un agente ha richiesto il suo schema.
    + [...new Set(calls.filter((r) => r.server && r.via !== "api").map((r) => `${r.agent}|${new Date(r.at).toDateString()}|${r.server}|${r.tool}`))]
      .reduce((n, key) => { const c = catalog[key.split("|")[2]]; return n + (c?.ok ? Math.round(c.schemaTokens / Math.max(c.tools.length, 1)) : 0); }, 0);
  const count = (key) => Object.entries(calls.reduce((m, r) => ({ ...m, [key(r)]: (m[key(r)] ?? 0) + 1 }), {})).sort((a, b) => b[1] - a[1]);
  return {
    days,
    sessions: sessions.length,
    calls: calls.length,
    errors: calls.filter((r) => r.isError).length,
    denied: calls.filter((r) => r.decision === "deny").length,
    resultTokens: calls.reduce((n, r) => n + r.tokensEst, 0),
    catalogTokensNotLoaded: notLoaded,
    catalogTokensLoadedOnDemand: loaded,
    savedTokensEstimate: Math.max(0, notLoaded - loaded),
    topTools: count((r) => `${r.server ?? "?"}.${r.tool}`).slice(0, 10),
    byAgent: count((r) => r.agent ?? "?"),
    unmeasuredServers: [...unmeasured],
  };
}

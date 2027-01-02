// Un solo file con variabili e segreti: ~/.yano/.env (leggibile solo da te, mai nel repository).
// A ogni team arrivano solo le variabili che dichiara; l'orchestratore le vede tutte.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOME, listTeams, readJson, writeJson } from "./config.mjs";

export const file = path.join(HOME, ".env");

// Variabili di yano stesso: le usa il motore, non arrivano ai team.
export const CORE = [
  { name: "YANO_OWNER", description: "Your name: it is how the agents address you" },
  { name: "LLMPROXY_BASE_URL", description: "Indirizzo di llmProxy, es. http://100.x.y.z:7045" },
  { name: "LLMPROXY_API_KEY", description: "llmProxy key", secret: true },
  { name: "TELEGRAM_BOT_TOKEN", description: "Optional: bot token for notifications when you are away from the Mac", secret: true },
  { name: "CELERIS_API_KEY", description: "Celeris key (fast decisions of the engine), engine only", secret: true },
  { name: "CELERIS_BASE_URL", description: "Facoltativo: indirizzo di Celeris (default https://inference.celeris.ai/celeris-1-decision)" },
];
// Le chiavi dei provider di modelli restano al gateway.
const isEngineOnly = (name) => ENGINE_ONLY.has(name) || /^LLM_[A-Z0-9_]+_API_KEY$/.test(name);
const ENGINE_ONLY = new Set(["LLMPROXY_API_KEY", "LLMPROXY_BASE_URL", "TELEGRAM_BOT_TOKEN", "CELERIS_API_KEY", "CELERIS_BASE_URL", "OMNI_CODE_KEY", "OMNI_CODE_URL"]);

// Nomi che cambierebbero il comportamento dei processi.
const RESERVED = /^(YANO_(?!OWNER$)|PI_|LD_|DYLD_)|^(PATH|HOME|SHELL|USER|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV)$/;
export function checkName(name) {
  if (!/^[A-Z][A-Z0-9_]{1,80}$/.test(name ?? "")) throw new Error("variable name: CAPITALS, digits and _ (e.g. GITHUB_TOKEN)");
  if (RESERVED.test(name)) throw new Error(`${name} is a reserved name`);
  return name;
}

const unquote = (v) => (/^(["']).*\1$/s.test(v) ? v.slice(1, -1) : v);

// Un nome che sembra un segreto: lo si ricorda all'utente, senza toccare nulla.
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|AUTH|CREDENTIAL|PRIVATE|DSN|URI|URL/;
export function looksSecret(name) {
  return CORE.some((v) => v.name === name && v.secret) || SECRET_NAME.test(String(name ?? ""));
}
export function parse(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m && !RESERVED.test(m[1])) out[m[1]] = unquote(m[2].trim());
  }
  return out;
}
export const read = () => (fs.existsSync(file) ? parse(fs.readFileSync(file, "utf8")) : {});
export const get = (name) => read()[name] || process.env[name] || "";

// Una variabile può rimandare a un segreto della cassaforte (`vault:<nome>`): il valore resta cifrato lì
// e si legge solo quando serve.
const REF = /^vault:([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
export const refOf = (value) => REF.exec(value ?? "")?.[1] ?? null;
// Chi legge la cassaforte lo dice src/vault.mjs: questo file gira anche nei container, che non la hanno.
let reader = () => "";
export const readVaultWith = (fn) => { reader = fn; };
const resolve = (value) => (refOf(value) ? reader(refOf(value)) : value);
/** Il valore vero di una variabile, anche se sta in cassaforte. */
export const value = (name) => resolve(get(name));
export const owner = () => read().YANO_OWNER || "l'utente";

function save(text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  fs.chmodSync(`${file}.tmp`, 0o600);
  fs.renameSync(`${file}.tmp`, file);
}
// Le virgolette servono solo se il valore ne ha già agli estremi o spazi ai bordi.
const format = (v) => (v !== v.trim() || unquote(v) !== v ? (v.includes('"') ? `'${v}'` : `"${v}"`) : v);

export function set(name, value) {
  checkName(name);
  if (!value) throw new Error("empty value");
  if (/[\r\n\0]/.test(value)) throw new Error("the value must be on a single line");
  const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/\n$/, "").split("\n") : [];
  const at = lines.findIndex((l) => new RegExp(`^\\s*(export\\s+)?${name}\\s*=`).test(l));
  if (at >= 0) lines[at] = `${name}=${format(value)}`;
  else lines.push(`${name}=${format(value)}`);
  save(lines.join("\n") + "\n");
}

export function remove(name) {
  if (!read()[name]) throw new Error(`${name} is not set`);
  save(fs.readFileSync(file, "utf8").split("\n").filter((l) => !new RegExp(`^\\s*(export\\s+)?${name}\\s*=`).test(l)).join("\n"));
}

// Variabili che un team usa: quelle dichiarate in team.json e quelle citate dai suoi MCP.
export function teamVariables(team) {
  const found = new Map((team.variables ?? []).map((v) => [v.name, { ...v }]));
  const add = (name) => found.has(name) || found.set(name, { name });
  for (const agent of Object.values(team.agents ?? {})) {
    for (const [, name] of JSON.stringify(agent.mcp ?? {}).matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)) add(name);
  }
  for (const entry of Object.values(team.mcpAvailable ?? {})) for (const name of entry.needs ?? []) add(name);
  return [...found.values()].filter((v) => !RESERVED.test(v.name));
}

// Tutte le variabili note: yano, team installati e quelli di altre sorgenti (non ancora installati).
export function catalog(extra = []) {
  const all = new Map(CORE.map((v) => [v.name, { ...v, teams: ["yano"] }]));
  for (const team of [...listTeams(), ...extra]) {
    for (const v of teamVariables(team)) {
      const known = all.get(v.name) ?? { name: v.name, teams: [] };
      known.description ||= v.description;
      known.secret ||= v.secret;
      if (!known.teams.includes(team.name)) known.teams.push(team.name);
      all.set(v.name, known);
    }
  }
  return [...all.values()];
}

// Riscrive il file con un commento per ogni variabile nota, senza perdere i valori.
export function writeTemplate(extra = []) {
  const values = read();
  const known = catalog(extra);
  const lines = [
    "# Variabili e segreti di yano. Questo file è solo tuo: non copiarlo in un repository.",
    "# Compila ciò che ti serve; le righe vuote vengono ignorate. Dopo le modifiche: yano env apply",
    "",
  ];
  for (const v of known) {
    lines.push(`# ${v.description ?? "used by the MCP servers"} [${v.teams.slice(0, 6).join(", ")}${v.teams.length > 6 ? ", …" : ""}]`, `${v.name}=${format(values[v.name] ?? "")}`, "");
  }
  const others = Object.keys(values).filter((k) => !known.some((v) => v.name === k));
  if (others.length) lines.push("# Added by you", ...others.map((k) => `${k}=${format(values[k])}`), "");
  save(lines.join("\n"));
  return known;
}

// Variabili concesse a mano a un team che non le dichiara (yano env set NOME --team x).
const grantsFile = path.join(HOME, "grants.json");
export const grants = () => (fs.existsSync(grantsFile) ? readJson(grantsFile) : {});
export function grant(team, name) {
  const all = grants();
  all[team] = [...new Set([...(all[team] ?? []), checkName(name)])];
  fs.mkdirSync(HOME, { recursive: true });
  writeJson(grantsFile, all);
}

// Chiavi degli MCP che l'utente ha acceso o aggiunto agli agenti di un team (~/.yano/mcp-servers.json).
const addedKeys = (team) => {
  const file = path.join(HOME, "mcp-servers.json");
  if (!fs.existsSync(file)) return [];
  const servers = Object.entries(readJson(file).agents ?? {}).filter(([k]) => k.startsWith(`${team}/`)).flatMap(([, a]) => Object.values(a.servers ?? {})).filter(Boolean);
  return [...new Set(servers.flatMap((s) => s.requires ?? []))].filter((n) => !RESERVED.test(n));
};

// Ciò che riceve un agente: l'orchestratore tutto tranne i segreti del motore, un team solo il suo.
export function envFor(scope, team, protectedNames = []) {
  const values = Object.fromEntries(Object.entries(read()).filter(([k, v]) => v && !isEngineOnly(k) && !k.startsWith("YANO_")));
  if (scope === "orchestrator") return {}; // nessun valore di .env: le credenziali passano dal broker
  const spec = team ?? listTeams().find((t) => t.name === scope);
  const names = [...(spec ? teamVariables(spec).map((v) => v.name) : []), ...addedKeys(scope), ...(grants()[scope] ?? [])];
  // Fail-closed al punto d'uso (contratto t67, G1): un nome di production non entra mai.
  return Object.fromEntries(names.filter((n) => values[n] && !protectedNames.includes(n)).map((n) => [n, resolve(values[n])]).filter(([, v]) => v));
}

// Segreti salvati con la versione precedente (vault.json): passano nel .env una volta sola.
export function migrateVault() {
  const old = path.join(HOME, "vault.json");
  if (!fs.existsSync(old)) return 0;
  const items = readJson(old);
  for (const s of items) {
    if (!read()[s.name]) set(s.name, s.value);
    if (s.scope !== "*" && s.scope !== "orchestrator") grant(s.scope, s.name);
  }
  fs.renameSync(old, `${old}.migrato`);
  return items.length;
}

// --- La chiave di llmProxy vive anche nei file di chi la usa (pi) ---
const modelsFile = (home) => path.join(home, ".pi", "agent", "models.json");

function rewrite(target, content) {
  const real = fs.realpathSync(target);
  const mode = fs.statSync(real).mode & 0o777;
  fs.writeFileSync(`${real}.tmp`, content, { mode });
  fs.chmodSync(`${real}.tmp`, mode);
  fs.renameSync(`${real}.tmp`, real);
}

const bare = (url) => url.replace(/\/$/, "").replace(/\/v1$/, "");

async function probe(base, key, fetcher) {
  let r;
  try {
    r = await fetcher(`${base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": key, authorization: `Bearer ${key}` }, body: JSON.stringify({ model: "llmproxy", max_tokens: 1, messages: [{ role: "user", content: "ok" }] }), signal: AbortSignal.timeout(60_000) });
  } catch {
    throw new Error("llmProxy not reachable: configuration not saved");
  }
  if (!r.ok) throw new Error(`llmProxy rejects the test (HTTP ${r.status}): configuration not saved`);
}

// Scrive (o crea) il provider llmproxy di pi. Prima si prova: una chiave sbagliata fermerebbe tutti.
export async function applyLlmProxy({ url, key, home = os.homedir(), fetcher = fetch } = {}) {
  if (key && /\s/.test(key)) throw new Error("invalid key");
  const target = modelsFile(home);
  const config = fs.existsSync(target) ? readJson(target) : { providers: {} };
  config.providers ??= {};
  const provider = config.providers.llmproxy ?? { api: "anthropic-messages", models: [{ id: "llmproxy", name: "llmProxy", contextWindow: 1000000, input: ["text", "image"] }] };
  const base = bare(url || provider.baseUrl || "");
  const secret = key || provider.apiKey;
  if (!base || !secret) throw new Error("LLMPROXY_BASE_URL and LLMPROXY_API_KEY are required");
  if (base === bare(provider.baseUrl || "") && secret === provider.apiKey) return [];
  if (!/^https?:\/\//.test(base)) throw new Error("LLMPROXY_BASE_URL must start with http:// or https://");
  await probe(base, secret, fetcher);
  provider.baseUrl = base;
  provider.apiKey = secret;
  config.providers.llmproxy = provider;
  const content = JSON.stringify(config, null, 2) + "\n";
  if (fs.existsSync(target)) rewrite(target, content);
  else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { mode: 0o600 });
  }
  const changed = ["pi (~/.pi/agent/models.json)"];
  return changed;
}

// Controlli deterministici dei servizi: nessun LLM per decidere se qualcosa funziona.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { AUTO_MODEL, BROKER, HOME, bareModel, isRouterModel, ROOT, loadTeam, listTeams, teamRuleErrors, loadLevels, levelsErrors, resolveTeam, teamPlaybooks, readJson, teamDir, agentDirOf } from "./config.mjs";
import { AGENT_DIR, EXTENSIONS, ORCHESTRATOR, usableMcp } from "./herdr.mjs";
import * as providers from "./providers.mjs";
import * as box from "./box.mjs";
import * as env from "./env.mjs";
import * as memory from "./memory.mjs";
import { BROKER_DIR, writeBrokerConfig } from "./broker.mjs";
import { PORT } from "./gateway.mjs";
import { REV, sameRev, shortRev } from "./rev.mjs";
import { check as checkRequirements, detectSystem } from "./requirements.mjs";
import * as vault from "./vault.mjs";
import { formatTokens } from "./usage.mjs";

const result = (name, ok, detail = "") => ({ name, ok, detail });

const exec = (cmd, args, options = {}) =>
  new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: 20_000, ...options }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout).trim(), err: String(stderr || err?.message || "").trim() }));
    child.stdin?.end();
  });

export async function checkCli(cmd, team) {
  // ssh non conosce --version e scrive la versione su stderr.
  const flag = cmd === "ssh" ? "-V" : "--version";
  const r = team ? await exec("docker", ["exec", box.boxName(team), cmd, flag]) : await exec(cmd, [flag]);
  return result(`cli ${cmd}`, r.ok, (r.ok ? r.out || r.err || "" : r.err).split("\n")[0]);
}

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "yano", version: "0.1" } } };
const expand = (v, secrets = {}) => String(v).replace(/\$\{(\w+)\}/g, (_m, k) => secrets[k] ?? process.env[k] ?? "");

// Avvia davvero il server e chiede l'elenco degli strumenti.
export async function checkMcp(name, config, timeoutMs = 60_000, secrets = {}) {
  const label = `mcp ${name}`;
  if (config.url) {
    try {
      const headers = Object.fromEntries(Object.entries(config.headers ?? {}).map(([k, v]) => [k, expand(v, secrets)]));
      const res = await fetch(config.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(INIT), signal: AbortSignal.timeout(timeoutMs) });
      return result(label, res.ok, `HTTP ${res.status}`);
    } catch (e) {
      return result(label, false, e.message);
    }
  }
  return new Promise((resolve) => {
    const env = { ...process.env, ...secrets, ...Object.fromEntries(Object.entries(config.env ?? {}).map(([k, v]) => [k, expand(v, secrets)])) };
    const child = spawn(config.command, config.args ?? [], { env, stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    let errors = "";
    const done = (ok, detail) => {
      clearTimeout(timer);
      child.kill();
      resolve(result(label, ok, detail));
    };
    const timer = setTimeout(() => done(false, `no answer in ${timeoutMs / 1000}s ${errors.slice(-200)}`), timeoutMs);
    const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
    child.on("error", (e) => done(false, e.message));
    child.on("exit", (code) => done(false, `terminato con codice ${code} ${errors.slice(-200)}`));
    child.stdin.on("error", () => {});
    child.stderr.on("data", (d) => (errors += d));
    child.stdout.on("data", (d) => {
      buffer += d;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.error) return done(false, m.error.message);
        if (m.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        }
        if (m.id === 2) done(true, `${m.result?.tools?.length ?? 0} strumenti`);
      }
    });
    send(INIT);
  });
}

export async function checkBroker() {
  const url = new URL(BROKER);
  return new Promise((resolve) => {
    const socket = net.connect({ host: url.hostname, port: Number(url.port || 1883) });
    const done = (ok, detail) => (socket.destroy(), resolve(result("mqtt", ok, detail)));
    socket.setTimeout(3000, () => done(false, "timeout"));
    socket.once("connect", () => done(true, BROKER));
    socket.once("error", (e) => done(false, e.message));
  });
}

export async function startBroker() {
  if (new URL(BROKER).port !== "1883") return;
  const teams = box.boxTeams();
  // Con team in container il broker chiede la password; senza, resta com'era.
  const config = teams.length ? writeBrokerConfig(teams) : "aperto";
  const state = await exec("docker", ["ps", "-a", "--filter", "name=^yano-mqtt$", "--format", '{{.State}} {{.Label "yano.config"}}']);
  if (!state.ok) {
    if ((await checkBroker()).ok && !teams.length) return;
    throw new Error(`docker does not answer: ${state.err}`);
  }
  const [running, label = ""] = state.out.split(" ");
  const stale = running && (label || "aperto") !== config;
  if (!stale && running === "running") return;
  // Un broker non nostro già in ascolto va bene solo se non servono permessi.
  if (!running && !teams.length && (await checkBroker()).ok) return;
  if (stale) await exec("docker", ["rm", "-f", "yano-mqtt"]);
  const volume = teams.length ? `${BROKER_DIR}:/mosquitto/config` : `${path.join(ROOT, "mqtt", "mosquitto.conf")}:/mosquitto/config/mosquitto.conf:ro`;
  const r = running && !stale
    ? await exec("docker", ["start", "yano-mqtt"])
    : await exec("docker", ["run", "-d", "--name", "yano-mqtt", "--restart", "unless-stopped", "--label", `yano.config=${config}`, "-p", "127.0.0.1:1883:1883", "-v", volume, "eclipse-mosquitto:2"]);
  if (!r.ok) throw new Error(`broker not started: ${r.err}`);
  for (let i = 0; i < 20 && !(await checkBroker()).ok; i++) await new Promise((res) => setTimeout(res, 250));
}

// Il commit che un servizio dichiara di eseguire: null se non lo dice (versione vecchia o spento).
async function servedRev(base) {
  try {
    const res = await fetch(`${base}/version`, { signal: AbortSignal.timeout(2000) });
    return res.ok ? ((await res.json()).rev ?? null) : null;
  } catch {
    return null;
  }
}

// Servizio che risponde ma con un commit diverso dal nostro: è vecchio, e va detto (contratto v24, F).
const withRev = (check, rev) => {
  if (sameRev(rev, REV)) return { ...check, rev: rev ?? null };
  return { ...check, ok: false, stale: true, rev: rev ?? null, detail: `running ${shortRev(rev)}, expected ${shortRev(REV)}` };
};

export async function checkGateway() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/ping`, { signal: AbortSignal.timeout(5000) });
    const ok = (await res.text()) === "yano-gateway";
    const rev = ok ? await servedRev(`http://127.0.0.1:${PORT}`) : null;
    return withRev(result("gateway", ok, `127.0.0.1:${PORT} · ${shortRev(rev)}`), rev);
  } catch (e) {
    return result("gateway", false, e.cause?.message ?? e.message);
  }
}

// Il gestore segreti risponde davvero? Si chiede /v1/health col token del Mac.
export async function checkVault() {
  const { ok, detail, rev } = await vault.check();
  return withRev(result("segreti", ok, detail), rev);
}

// gateway, gestore segreti, broker: i servizi che l'aggiornamento deve portare sul codice nuovo.
export const checkServices = () => Promise.all([checkGateway(), checkVault(), checkBroker()]);

export const restartVault = () => vault.restart();

// La memoria degli agenti non è vitale: se è ferma yano parte lo stesso e i task proseguono.
// Un ricordo che non arriva a monte, però, si deve vedere: il conteggio è nel dettaglio (v26, E).
export async function checkMemory() {
  if (!memory.enabled()) return result("memoria", true, "off (YANO_MEMORY=off): memory belongs to omni-memory");
  const { ok, detail } = await memory.ping();
  const { count } = memory.unsaved();
  return result("memoria", ok && count === 0, `omni-memory · ${detail}${count > 0 ? ` · ${count} non salvati` : ""}`);
}

export const startVault = () => vault.start();
export const stopVault = () => vault.stop();

export async function checkLlm() {
  try {
    const models = readJson(path.join(os.homedir(), ".pi", "agent", "models.json"));
    const base = models.providers.llmproxy.baseUrl.replace(/\/$/, "");
    // Il proxy sotto carico può rispondere tardi: un limite stretto dava falsi guasti.
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(20_000) });
    return result("llmproxy", res.ok, `HTTP ${res.status}`);
  } catch (e) {
    return result("llmproxy", false, e.message);
  }
}

// Il nome con cui il modello si presenta nella risposta: senza il prefisso del provider.
const bare = bareModel;
// Il proxy risponde col nome corto ("deepseek-v4.1-flash") anche a "deepseek/deepseek-v4.1-flash" e a "provider:nome".
const leaf = (id) => String(id ?? "").replace(/^[^:\/]+:/, "").split("/").pop();

export function servedModels(jsonl) {
  const found = new Set();
  for (const line of jsonl.split("\n")) {
    try {
      const e = JSON.parse(line);
      if (e.type !== "message_end" || e.message?.role !== "assistant") continue;
      // Un errore del provider non è una risposta: non si conta, qualunque nome porti.
      if (e.message.stopReason === "error" || e.message.errorMessage) continue;
      // pi scrive responseModel solo quando il provider ne dichiara uno; con un modello che non conosce
      // (--model deepseek/…) manca, e allora ha risposto quello richiesto (`model`).
      const m = e.message.responseModel ?? e.message.model;
      if (m) found.add(m);
    } catch { /* righe non JSON */ }
  }
  return [...found];
}

// Una richiesta vera (costa pochi token): il modello deve rispondere ed essere proprio quello chiesto.
export async function probeModel(model = AUTO_MODEL, team) {
  if (providers.isDirect(model)) return providers.probe(model);
  const args = ["-p", "--mode", "json", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "--no-mcp", "--no-approve"];
  if (model !== AUTO_MODEL) args.push("--provider", "llmproxy", "--model", model);
  // Per un team in container la prova passa da dentro: così copre anche il gateway.
  const r = team
    ? await exec("docker", ["exec", "-e", `PI_CODING_AGENT_DIR=${box.AGENT_DIR}`, box.boxName(team), "pi-bolt", ...args, "Rispondi solo: ok"], { timeout: 90_000 })
    : await exec("pi-bolt", [...args, "Rispondi solo: ok"], { timeout: 90_000, env: { ...process.env, PI_CODING_AGENT_DIR: AGENT_DIR } });
  const served = servedModels(r.out);
  const ok = r.ok && served.length > 0 && (model === AUTO_MODEL || isRouterModel(model) || served.every((m) => leaf(m) === leaf(model)));
  return result(`model ${model}`, ok, served.length ? `answered by ${served.join(", ")}` : providerError(r.out) || r.err.slice(-200) || "no answer");
}

// Il motivo vero sta nel JSON della risposta: su stderr c'è solo l'avviso innocuo sul nome del modello.
export const providerError = (out) => {
  const m = /"errorMessage":"((?:[^"\\]|\\.)*)"/.exec(String(out ?? ""));
  return m ? m[1].replace(/\\(.)/g, "$1").slice(0, 200) : "";
};

// Un container fermo da giorni può avere ancora la password vecchia del gateway: si riscrive e si riprova una volta.
// Prima restava rosso finché il team non riceveva un task, pur funzionando.
async function probeTeamModel(model, team) {
  const r = await probeModel(model, team);
  if (r.ok || !team || !/^401\b/.test(r.detail ?? "")) return r;
  try { await box.refreshModels(team); } catch { return r; }
  return probeModel(model, team);
}

export async function listModels() {
  const base = readJson(path.join(os.homedir(), ".pi", "agent", "models.json")).providers.llmproxy.baseUrl.replace(/\/$/, "");
  const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(60_000) });
  return (await res.json()).data.map((m) => m.id);
}

export function checkModelRule(name) {
  const team = loadTeam(name);
  const errors = teamRuleErrors(team);
  return result(`controllo incrociato ${name}`, errors.length === 0, errors.join("; "));
}

// I ruoli con il modello risolto (v32, B-bis): con i livelli il team.json non scrive i modelli.
const resolvedAgents = (team) => {
  const agents = {};
  for (const p of teamPlaybooks(team)) {
    try {
      Object.assign(agents, resolveTeam(team, p).agents);
    } catch {
      // la risoluzione rotta (pochi lavoratori) la dice checkModelRule
    }
  }
  return agents;
};
const teamModels = (name) => [...new Set(Object.values(resolvedAgents(loadTeam(name))).map((a) => a.model).filter(Boolean))];

// Un ruolo che punta a un modello non più servito: ruolo e modello per nome (contratto v27, F).
// Un modello automatico non si controlla: non si sa chi risponde, quindi non si accusa nessuno.
export const teamModelIssues = (agents, served) => Object.entries(agents)
  .filter(([, a]) => a.model && a.model !== AUTO_MODEL && !providers.isDirect(a.model) && !served.includes(bare(a.model)))
  .map(([role, a]) => `role ${role}: model ${a.model} no longer exists (served: ${served.join(", ")})`);

// La lista dei modelli si legge da llmProxy (o si inietta nei test) e si tiene 30 minuti sul solo successo.
// Se non si legge non si accusa nessuno: llmproxy giù lo dice già `checkLlm`, e un falso «non esiste»
// farebbe cambiare configurazione per niente.
export async function checkTeamModels(name, { models } = {}) {
  const label = `models of team ${name}`;
  try {
    // `models` (lista o funzione) è iniettabile nei test: la rete non deve mai decidere un test.
    const read = models ?? (() => cached("llmproxy:modelli", 30 * 60_000, async () => ({ ok: true, models: await listModels() })).then((v) => v.models));
    const served = await (typeof read === "function" ? read() : read);
    const issues = teamModelIssues(resolvedAgents(loadTeam(name)), served.map(bare));
    return result(label, issues.length === 0, issues.join("\n"));
  } catch (e) {
    return result(label, true, `model list not readable (llmproxy says): ${e.message}`);
  }
}

// I livelli: id validi, niente gratuiti per orchestrazione e consulenza, file leggibile (v32, C/F).
export function checkLevels() {
  const name = "model levels";
  try {
    const levels = loadLevels();
    const errors = levelsErrors(levels);
    if (errors.length) return result(name, false, errors.join("; "));
    const line = `${levels.orchestrator} · ${levels.manager} · reviewers ${levels.workers[0] ?? "-"} · authors ${levels.workers.slice(1).join(", ") || levels.workers[0] || "-"} · advisor ${levels.advisor}`;
    return result(name, true, line);
  } catch (err) {
    return result(name, false, err.message);
  }
}

// L'orchestratore è globale e viene dai livelli (v32, B): un file rotto non deve far esplodere la health.
const orchestratorModel = () => {
  try {
    return loadLevels().orchestrator;
  } catch {
    return AUTO_MODEL;
  }
};

export async function checkHerdr() {
  const r = await exec("herdr", ["status", "server"]);
  return result("herdr", r.ok && /status: running/.test(r.out), r.out.split("\n")[0] || r.err);
}

const cache = new Map();
const cached = async (key, maxAgeMs, run) => {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < maxAgeMs && hit.value.ok) return hit.value;
  const value = await run();
  cache.set(key, { at: Date.now(), value });
  return value;
};

// CLI, MCP, skill ed estensioni assegnate agli agenti di un team.
export async function checkTeam(name, maxAgeMs = 0, { probe = false } = {}) {
  const team = loadTeam(name);
  const clis = new Set(["git"]);
  const mcps = new Map();
  const missing = [];
  const extensions = new Set([...(team.extensions ?? []), ...(ORCHESTRATOR.extensions ?? [])]);
  for (const e of extensions) if (!fs.existsSync(EXTENSIONS[e] ?? "")) missing.push(result(`extension ${e}`, false, "not installed: npm install"));
  for (const [role, agent] of Object.entries(team.agents)) {
    Object.keys(agent.cli ?? {}).forEach((c) => clis.add(c));
    for (const [n, c] of Object.entries(usableMcp(agent.mcp, env.envFor(name, team)))) mcps.set(JSON.stringify([n, c]), [n, c]);
    for (const s of agent.skills ?? []) if (!fs.existsSync(path.join(agentDirOf(name, role), "skills", s, "SKILL.md"))) missing.push(result(`skill ${s}`, false, `mancante (${role})`));
  }
  const inBox = team.container ? name : undefined;
  if (inBox && !(await box.wake(name))) return [result(`container ${name}`, false, "not running (yano up)"), checkModelRule(name), ...missing, await checkTeamModels(name)];
  // In un container i controlli si fanno dentro e il nome dice di chi sono.
  const at = (r) => (inBox ? { ...r, name: `${name}: ${r.name}` } : r);
  const key = (k) => (inBox ? `${name}: ${k}` : k);
  const secrets = env.envFor(name, team);
  // "-e NOME" senza valore: docker lo prende dall'ambiente, così non si legge nei processi.
  const pass = (config) => Object.keys({ ...secrets, ...config.env }).flatMap((k) => ["-e", k]);
  const run = (config) => (inBox ? { command: "docker", args: ["exec", "-i", ...pass(config), box.boxName(name), config.command, ...(config.args ?? [])], env: config.env } : config);
  const checks = await Promise.all([
    ...[...clis].map((c) => cached(key(`cli ${c}`), maxAgeMs, async () => at(await checkCli(c, inBox)))),
    ...[...mcps].map(([k, [n, c]]) => cached(key(k), maxAgeMs, async () => at(await checkMcp(n, c.url ? c : run(c), 60_000, secrets)))),
  ]);
  const models = probe ? await Promise.all(teamModels(name).map((m) => cached(key(`modello ${m}`), 30 * 60_000, async () => at(await probeTeamModel(m, inBox))))) : [];
  const gateway = inBox ? [await checkGateway()] : [];
  return [...(inBox ? [result(`container ${name}`, true, box.boxName(name))] : []), ...gateway, ...checks, ...models, checkModelRule(name), ...missing, await checkTeamModels(name)];
}

// Informativo: un requisito mancante si vede, ma non entra in vitalNames().
export function requirementChecks({ system = detectSystem(), run } = {}) {
  const out = checkRequirements(system, run ? { run } : {});
  return out.requirements.map((r) => result(`requirement ${r.id}`, r.ok || !r.required, [r.version, r.detail].filter(Boolean).join(" ")));
}

export async function checkAll({ probe = false, boxes = true } = {}) {
  const orchestrator = orchestratorModel();
  const base = await Promise.all([checkHerdr(), ...(await checkServices()), checkLlm(), checkCli("pi-bolt"), checkMemory(), checkLevels(), ...requirementChecks(), ...(probe ? [probeModel(orchestrator)] : [])]);
  // boxes: false prima che il motore (e quindi il gateway) sia partito.
  // I team "su richiesta" si controllano quando si crea un loro task.
  const always = listTeams().filter((t) => !t.onDemand);
  const teams = (await Promise.all(always.filter((t) => boxes || !t.container).map((t) => checkTeam(t.name, 0, { probe })))).flat();
  // L'advisor non blocca i task: se è guasto si lavora senza, ma va saputo.
  // L'advisor viene dal livello, salvo eccezione dichiarata nel team (v32, B).
  const levelAdvisor = (() => {
    try {
      return loadLevels().advisor;
    } catch {
      return null;
    }
  })();
  const advisorModels = [...new Set([levelAdvisor, ...always.map((t) => t.advisor?.model)].filter(Boolean))];
  const advisors = probe ? await Promise.all(advisorModels.map(async (m) => ({ ...(await probeModel(m)), name: `advisor ${m}` }))) : [];
  return [...new Map([...base, ...teams, ...advisors].map((c) => [c.name, c])).values()];
}

// I controlli senza i quali yano non deve girare: gli stessi di `yano up` e del riavvio (v14, C).
export const vitalNames = () => ["herdr", "mqtt", "cli pi-bolt", "llmproxy", `modello ${orchestratorModel()}`, "estensione caveman"];
export const vitalFails = (checks = []) => {
  const vital = new Set(vitalNames());
  return checks.filter((c) => !c.ok && vital.has(c.name)).map((c) => `${c.name}${c.detail ? `: ${c.detail}` : ""}`);
};
// Per l'aggiornamento: un servizio rimasto sul codice vecchio vale come health rosso, e porta al rollback.
export const staleFails = (checks = []) => {
  const vital = new Set(vitalNames());
  return checks.filter((c) => !c.ok && (c.stale || vital.has(c.name))).map((c) => `${c.name}${c.detail ? `: ${c.detail}` : ""}`);
};

export const report = (checks) => checks.map((c) => `${c.ok ? "ok    " : "FAILED"} ${c.name}${c.detail ? `  (${c.detail})` : ""}`).join("\n");

// --- Cache dei prompt: due richieste vere, e solo numeri in risposta ---
// Anthropic/llmProxy in forma "messages", OpenAI in forma "chat/completions": si leggono entrambe.
export function parseCacheUsage(json) {
  const u = json?.usage ?? {};
  return {
    input: u.input_tokens ?? u.prompt_tokens ?? 0,
    output: u.output_tokens ?? u.completion_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
  };
}

export function summarizeProbe(requests = []) {
  const last = requests.at(-1) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const numbers = requests.map((r) => `${formatTokens(r.input)}/${formatTokens(r.cacheRead)}`).join(", ");
  const cached = last.cacheRead > 0;
  return {
    cached,
    line: cached
      ? `the second request read ${formatTokens(last.cacheRead)} tokens back from the cache (input/cache read: ${numbers})`
      : `the provider does not report the cache, or does not use it (input/cache read: ${numbers || "no answer"})`,
  };
}

// Prefisso lungo abbastanza da poter essere messo in cache (sotto i ~1024 token i provider non la usano).
const CACHE_PREFIX = Array.from({ length: 180 }, (_v, i) => `Regola ${i}: rispondi nel modo più breve possibile.`).join("\n");
// Valore costante: le due richieste della prova sono la stessa sessione (punto C del contratto v5).
const CACHE_SESSION = "yano-probe";

export async function checkCache({ file = path.join(os.homedir(), ".pi", "agent", "models.json"), model } = {}) {
  const name = "cache dei prompt";
  let cfg;
  try { cfg = readJson(file).providers.llmproxy; } catch { return result(name, false, `not measurable: missing ${path.basename(file)}`); }
  const chosen = model ?? cfg?.models?.[0]?.id;
  if (!cfg?.baseUrl || !chosen) return result(name, false, "not measurable: no model configured");
  const send = async () => {
    const res = await fetch(`${cfg.baseUrl.replace(/\/$/, "")}/v1/messages`, {
      method: "POST",
      // La stessa sessione per le due richieste, come fanno gli agenti: senza, la cache non ritrova il prefisso.
      headers: { "content-type": "application/json", "x-api-key": cfg.apiKey, authorization: `Bearer ${cfg.apiKey}`, "x-opencode-session": CACHE_SESSION },
      body: JSON.stringify({ model: chosen, max_tokens: 8, system: [{ type: "text", text: CACHE_PREFIX, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "Rispondi solo: ok" }] }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseCacheUsage(await res.json());
  };
  try {
    const requests = [await send(), await send()];
    const probe = summarizeProbe(requests);
    return { ...result(name, true, probe.line), cache: { model: chosen, at: new Date().toISOString(), requests, ...probe } };
  } catch (err) {
    // L'errore del provider non contiene mai la chiave: si riporta solo il motivo.
    return result(name, false, `not measurable: ${String(err.message).slice(0, 160)}`);
  }
}

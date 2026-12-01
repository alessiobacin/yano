import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOME, ROOT, BROKER, teamDir, readJson, writeJson } from "./config.mjs";
import { agentSettings, readModels } from "./context.mjs";
import { toolTimeoutMs, testTimeoutMs } from "./procs.mjs";

const herdr = (...args) => {
  const out = execFileSync("herdr", args, { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  try { return JSON.parse(out).result; } catch { return out; }
};
const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

// Sessione pi per passo: nuovo passo, sessione nuova; giri di correzione e riavvii dello stesso
// passo riaprono la stessa. I caratteri ammessi da pi sono lettere, numeri, '.', '_' e '-'.
export const sessionId = (id, step) =>
  `yano-${String(id).replaceAll(".", "-")}-${String(step ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "") || "idle"}`;

// Configurazione pi isolata: stessi modelli e login, nessuna estensione o MCP globale.
export const AGENT_DIR = path.join(HOME, "agent");
export const ORCHESTRATOR_DIR = path.join(HOME, "agent-orchestrator");
export const ORCHESTRATOR = { workspace: "yano", extensions: ["caveman"] };
export const EXTENSIONS = {
  ponytail: path.join(ROOT, "node_modules", "@dietrichgebert", "ponytail", "pi-extension", "index.js"),
  caveman: path.join(ROOT, "node_modules", "pi-caveman", "extensions", "caveman.ts"),
};

export function prepareAgentDirs({ source = path.join(os.homedir(), ".pi", "agent"), orchestrator = null } = {}) {
  const mine = fs.existsSync(path.join(source, "settings.json")) ? readJson(path.join(source, "settings.json")) : {};
  const models = readModels(path.join(source, "models.json"));
  const prep = (dir, level, { link = true, modelsJson = null } = {}) => {
    fs.mkdirSync(dir, { recursive: true });
    // La configurazione di pi contiene la chiave del gateway: leggibile solo dall'utente.
    fs.chmodSync(dir, 0o700);
    if (link) for (const f of ["auth.json", "models.json"]) {
      const target = path.join(dir, f);
      if (fs.existsSync(path.join(source, f)) && !fs.existsSync(target)) fs.symlinkSync(path.join(source, f), target);
    }
    const settings = path.join(dir, "settings.json");
    // La soglia di compattazione è di yano: si riapplica a ogni avvio, il resto del file resta com'è.
    const base = fs.existsSync(settings) ? readJson(settings) : { defaultProvider: mine.defaultProvider ?? "llmproxy", defaultModel: mine.defaultModel ?? "llmproxy", quietStartup: true };
    writeJson(settings, agentSettings(base, models));
    fs.chmodSync(settings, 0o600);
    const caveman = path.join(dir, "caveman.json");
    if (!fs.existsSync(caveman)) writeJson(caveman, { defaultLevel: level, showStatus: true });
    fs.chmodSync(caveman, 0o600);
    // Modelli generati (non un symlink a ~/.pi/agent): puntano al gateway con la password propria.
    if (modelsJson) {
      writeJson(path.join(dir, "models.json"), modelsJson);
      fs.chmodSync(path.join(dir, "models.json"), 0o600);
    }
  };
  // All'orchestratore parla l'utente: caveman leggero. Al team: pieno.
  prep(AGENT_DIR, "full");
  prep(ORCHESTRATOR_DIR, "lite");
  if (orchestrator) {
    const provider = { api: "anthropic-messages", baseUrl: orchestrator.baseUrl, apiKey: orchestrator.apiKey, models: models.length ? models : [{ id: "llmproxy", name: "llmProxy", contextWindow: 1000000, input: ["text", "image"] }] };
    // La sandbox nega ~/.pi/agent: niente symlink, e auth.json non si copia.
    prep(orchestrator.dir, "lite", { link: false, modelsJson: { providers: { llmproxy: provider } } });
  }
}

// Gli MCP che richiedono variabili non impostate si lasciano spenti; negli indirizzi le ${VAR} si
// sostituiscono qui, perché pi le espande solo in env e headers. Se la variabile è in cassaforte,
// l'MCP passa dal broker: il programma lo avvia lui col segreto nel suo ambiente.
export function usableMcp(mcp = {}, values = {}, { vault } = {}) {
  const routed = new Map();
  for (const s of vault?.secrets ?? []) if (s.use?.mode === "mcp" && s.use.env) routed.set(s.use.env, s);
  // MCP remoto via HTTP con bearer: un segreto api custodito, instradato al ponte del broker.
  const remote = new Map();
  for (const s of vault?.secrets ?? []) if (s.kind === "api") remote.set(s.name, s);
  const out = {};
  for (const [name, { requires, ...config }] of Object.entries(mcp)) {
    const needed = requires ?? [];
    if (needed.some((k) => !values[k] && !routed.has(k) && !remote.has(k))) continue;
    // Il programma del broker riceve solo PATH e la variabile del suo segreto: un MCP che vuole
    // anche variabili di .env, o due segreti diversi, non può funzionare in nessuno dei due modi.
    const fromEnv = needed.filter((k) => values[k]);
    const fromVault = needed.filter((k) => !values[k] && routed.has(k)).map((k) => routed.get(k));
    const fromRemote = needed.filter((k) => !values[k] && !routed.has(k) && remote.has(k));
    if ((fromEnv.length && (fromVault.length || fromRemote.length)) || new Set(fromVault.map((s) => s.name)).size > 1 || fromRemote.length > 1) continue;
    const secret = fromVault[0];
    if (secret) {
      out[name] = { url: `${vault.url}/v1/mcp/${encodeURIComponent(secret.name)}`, headers: { authorization: `Bearer ${vault.token}` }, exposure: "deferred" };
      continue;
    }
    if (config.url && fromRemote.length === 1) {
      out[name] = { url: `${vault.url}/v1/mcp-http/${encodeURIComponent(fromRemote[0])}`, headers: { authorization: `Bearer ${vault.token}` }, exposure: "deferred" };
      continue;
    }
    if (config.url) config.url = config.url.replace(/\$\{(\w+)\}/g, (m, k) => values[k] ?? m);
    out[name] = config;
  }
  return out;
}

// box: l'agente gira nel container del team; percorsi e collegamenti sono quelli di dentro.
export function agentCommand({ id, role, cwd, team, spec, promptFile, step, extensions = [], agentDir = AGENT_DIR, box }) {
  const root = box?.root ?? ROOT;
  const inside = (p) => (box ? path.posix.join(root, path.relative(ROOT, p)) : p);
  // --session-id: la sessione è del passo; un agente riavviato riprende la sua conversazione.
  const args = ["--extension", inside(path.join(ROOT, "extension", "yano.ts")), "--no-approve", "--no-skills", "--name", id, "--session-id", sessionId(id, step)];
  for (const e of extensions) args.push("--extension", inside(EXTENSIONS[e]));
  args.push("--append-system-prompt", promptFile);
  for (const s of spec.skills ?? []) args.push("--skill", inside(path.join(teamDir(team), "skills", s)));
  if (spec.excludeTools?.length) args.push("--exclude-tools", spec.excludeTools.join(","));
  if (spec.model && spec.model !== "llmproxy") args.push("--provider", "llmproxy", "--model", spec.model);
  const env = { PI_CODING_AGENT_DIR: box?.agentDir ?? agentDir, PONYTAIL_DEFAULT_MODE: "full", YANO_AGENT: id, YANO_ROLE: role, YANO_ROOT: root, YANO_MCP: JSON.stringify(spec.mcp ?? {}), YANO_BASH_TIMEOUT_MS: String(toolTimeoutMs()), YANO_TEST_TIMEOUT_MS: String(testTimeoutMs()) };
  // git non esegue hook: un hook scritto da un altro agente del container girerebbe con l'ambiente
  // della vittima (quindi col suo token). GIT_CONFIG_* vale più di qualsiasi config di repo.
  Object.assign(env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null" });
  // Nel container ogni agente ha il suo utente: HOME e sessione di pi sono sue (0700).
  if (box?.home) Object.assign(env, { HOME: box.home, GIT_CONFIG_GLOBAL: box.gitConfig });
  // Nel container broker e password sono già impostati all'avvio.
  if (!box) Object.assign(env, { YANO_BROKER: BROKER, YANO_HOME: HOME });
  return { id, env, cwd, args, container: box?.name, user: box?.user ?? null };
}

// Scrive uno script di lancio: evita limiti di lunghezza del terminale.
export function launchScript({ id, env, cwd, args, container, secrets = {}, runDir = path.join(HOME, "run"), sandbox, user = null }) {
  const file = path.join(runDir, `${id}.sh`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const exports = Object.entries(env).map(([k, v]) => `export ${k}=${q(v)}`);
  // I segreti stanno in un file a parte (solo tuo): non compaiono nei comandi né nell'elenco dei processi.
  const secretFile = path.join(path.dirname(file), `${id}.secrets`);
  fs.rmSync(secretFile, { force: true });
  const entries = Object.entries(secrets);
  if (entries.length) fs.writeFileSync(secretFile, entries.map(([k, v]) => (container ? `${k}=${v}` : `export ${k}=${q(v)}`)).join("\n") + "\n", { mode: 0o600 });
  const fromFile = entries.length ? (container ? `--env-file ${q(secretFile)} ` : "") : "";
  // --user: nel container l'agente ha il suo uid, quindi /proc dei fratelli e le loro home sono chiusi.
  const asUser = container && user ? `--user ${Number(user)} ` : "";
  // Con la sandbox il binario si esegue dentro sandbox-exec: vale per pi e per ogni figlio.
  const bin = sandbox ? `sandbox-exec -f ${q(sandbox)} pi-bolt` : "pi-bolt";
  const lines = container
    ? [`exec docker exec -it ${fromFile}${asUser}${Object.entries({ TERM: "xterm-256color", COLORTERM: "truecolor", ...env }).map(([k, v]) => `-e ${q(`${k}=${v}`)}`).join(" ")} -w ${q(cwd)} ${q(container)} ${user ? `sh -c ${q('umask 0002; exec pi-bolt "$@"')} pi-bolt` : "pi-bolt"} ${args.map(q).join(" ")}`]
    : ["unset NODE_ENV", ...(entries.length ? [`. ${q(secretFile)}`] : []), ...exports, `cd ${q(cwd)} || exit 1`, `exec ${bin} ${args.map(q).join(" ")}`];
  fs.writeFileSync(file, ["#!/bin/bash", ...lines].join("\n") + "\n", { mode: 0o700 });
  return file;
}

// Registro delle etichette nostre: `etichetta -> { id, idle }`. Il formato vecchio era solo l'id.
const registryFile = () => path.join(HOME, "workspaces.json");
const readRegistry = () => {
  if (!fs.existsSync(registryFile())) return {};
  return Object.fromEntries(Object.entries(readJson(registryFile())).map(([label, v]) => [label, typeof v === "string" ? { id: v } : v]));
};

// La tab che tiene aperto il workspace quando gli agenti chiudono le loro.
export const IDLE_TAB = "in attesa";

// Un workspace per team residente, sempre aperto: ritrova il nostro dal registro, adotta quello con la
// nostra etichetta se Herdr è ripartito (id cambiato), altrimenti lo crea. Un workspace con etichetta
// non registrata è dell'utente: non si tocca, e si restituisce null.
export function ensureWorkspace(label, { call = herdr, cwd = os.homedir() } = {}) {
  const registry = readRegistry();
  const known = registry[label];
  const found = (call("workspace", "list").workspaces ?? []).find((w) => w.label === label);
  if (found && !known) return null;
  const created = found ? null : call("workspace", "create", "--label", label, "--cwd", cwd, "--no-focus");
  const workspace = found ?? created.workspace;
  let idle = known?.idle;
  if (idle) {
    try { if (call("tab", "get", idle).tab.label !== IDLE_TAB) idle = null; } catch { idle = null; }
  }
  if (!idle && created) {
    call("tab", "rename", created.tab.tab_id, IDLE_TAB);
    idle = created.tab.tab_id;
  } else if (!idle) idle = call("tab", "create", "--workspace", workspace.workspace_id, "--label", IDLE_TAB, "--cwd", cwd, "--no-focus").tab.tab_id;
  writeJson(registryFile(), { ...registry, [label]: { id: workspace.workspace_id, idle } });
  return { id: workspace.workspace_id, idle };
}

// Una label che Herdr rifiuta non ferma le altre: l'errore si consegna a onError e si prosegue.
export const ensureWorkspaces = (labels, { onError, ...opts } = {}) => labels.map((label) => {
  try { return ensureWorkspace(label, opts); } catch (err) { onError?.(label, err); return null; }
});

// Un workspace per nome (yano, sviluppo, ...), una tab per agente. Con keep (team residente) il
// workspace resta aperto con la sua tab "in attesa" e l'agente prende una tab in più.
export function openTab({ workspace: label, tab: tabLabel, cwd, script, keep = false, call = herdr }) {
  const registry = readRegistry();
  let created;
  if (keep) {
    // Il workspace e la tab "in attesa" stanno nella home: il cwd del task è solo della tab dell'agente.
    const workspace = ensureWorkspace(label, { call });
    if (!workspace) return null;
    created = call("tab", "create", "--workspace", workspace.id, "--label", tabLabel, "--cwd", cwd, "--no-focus");
  } else {
    const alive = (call("workspace", "list").workspaces ?? []).some((w) => w.workspace_id === registry[label]?.id && w.label === label);
    if (alive) created = call("tab", "create", "--workspace", registry[label].id, "--label", tabLabel, "--cwd", cwd, "--no-focus");
    else {
      created = call("workspace", "create", "--label", label, "--cwd", cwd, "--no-focus");
      writeJson(registryFile(), { ...registry, [label]: { id: created.workspace.workspace_id } });
      call("tab", "rename", created.tab.tab_id, tabLabel);
    }
  }
  call("pane", "run", created.root_pane.pane_id, `bash ${q(script)}`);
  return { tab: created.tab.tab_id, label: tabLabel };
}

// Chiudendo l'ultima tab Herdr chiude anche il workspace.
export function closeTab(ref, { call = herdr } = {}) {
  try {
    // Dopo un riavvio di Herdr un id potrebbe indicare altro: si chiude solo la nostra tab.
    if (ref.label && call("tab", "get", ref.tab).tab.label !== ref.label) return;
    call("tab", "close", ref.tab);
  } catch { /* già chiusa */ }
}

export function alert(title, body) {
  try { herdr("notification", "show", title, "--body", body); } catch { /* solo un avviso */ }
}

export const panes = () => herdr("pane", "list").panes;
// Dentro docker exec Herdr non vede lo stato dell'agente: glielo dice il motore dai battiti.
export function reportAgent(ref, role, status) {
  try {
    const pane = panes().find((p) => p.tab_id === ref.tab);
    if (pane) herdr("pane", "report-agent", "--source", "yano", "--agent", role, "--state", status, pane.pane_id);
  } catch { /* solo estetica */ }
}
export function paneTail(paneId) {
  try { return String(herdr("pane", "read", paneId, "--source", "recent", "--lines", "20")); } catch { return ""; }
}

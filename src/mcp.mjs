// Server MCP di yano: solo sulla rete Tailscale e solo con chiave.
// /mcp parla con l'orchestratore, /mcp/team/<nome> crea task direttamente in un team.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { HOME, listTeams, readJson, writeJson } from "./config.mjs";

export const PORT = Number(process.env.YANO_MCP_PORT || 7047);
export const configFile = path.join(HOME, "mcp.json");
export const readConfig = () => (fs.existsSync(configFile) ? readJson(configFile) : { keys: [] });
const writeConfig = (config) => {
  writeJson(configFile, config);
  fs.chmodSync(configFile, 0o600);
};
const hash = (key) => createHash("sha256").update(key).digest("hex");

// Si conserva solo l'impronta: la chiave si vede una volta, quando la crei.
export function addKey(name, team) {
  if (!/^[a-z0-9-]{1,40}$/.test(name ?? "")) throw new Error("key name: lowercase letters, digits and dashes");
  if (team && !listTeams().some((t) => t.name === team)) throw new Error(`unknown team: ${team}`);
  const config = readConfig();
  if (config.keys.some((k) => k.name === name)) throw new Error(`a key "${name}" already exists`);
  const key = `yano_${randomBytes(32).toString("base64url")}`;
  config.keys.push({ name, scope: team ? `team:${team}` : "orchestrator", hash: hash(key), createdAt: new Date().toISOString() });
  writeConfig(config);
  return key;
}

export function removeKey(name) {
  const config = readConfig();
  if (!config.keys.some((k) => k.name === name)) throw new Error(`no key "${name}"`);
  writeConfig({ ...config, keys: config.keys.filter((k) => k.name !== name) });
}

// Indirizzo Tailscale di questa macchina (100.64.0.0/10).
export function tailscaleAddress(interfaces = os.networkInterfaces()) {
  for (const list of Object.values(interfaces)) {
    for (const i of list ?? []) {
      const [a, b] = i.address.split(".").map(Number);
      if (i.family === "IPv4" && a === 100 && b >= 64 && b <= 127) return i.address;
    }
  }
}

const findKey = (header) => {
  const token = /^Bearer (\S+)$/.exec(header ?? "")?.[1];
  if (!token) return;
  const h = Buffer.from(hash(token));
  return readConfig().keys.find((k) => timingSafeEqual(Buffer.from(k.hash), h));
};

const str = (description) => ({ type: "string", description });
const arr = (description) => ({ type: "array", items: { type: "string" }, description });
const tool = (name, description, properties = {}, required = []) => ({ name, description, inputSchema: { type: "object", properties, required } });
const COMMON = [
  tool("status", "Stato dei task, o dettaglio di uno", { taskId: str("es. t3") }),
  tool("cancel", "Annulla un task e chiude i suoi agenti", { taskId: str("es. t3") }, ["taskId"]),
];
const APPROVE = tool("approve", "Autorizza o nega il comando in attesa (campo pending di status). Solo tu che hai chiesto il lavoro puoi decidere", { taskId: str("es. t3"), request: str("numero della richiesta, es. r2 (campo request di status): serve se sono più di una"), ok: { type: "boolean", description: "true autorizza, false nega" } }, ["taskId", "ok"]);
export const TOOLS = {
  orchestrator: [
    tool("send_request", "Invia un messaggio all'orchestratore (una richiesta o la risposta a una sua domanda). Le risposte si leggono con read_replies", { text: str("messaggio") }, ["text"]),
    tool("read_replies", "Messaggi dell'orchestratore successivi a `after`. Con waitSeconds aspetta la risposta", { after: { type: "number", description: "number of the last message already read" }, waitSeconds: { type: "number", description: "massimo 60" } }),
    ...COMMON,
  ],
  team: [
    tool("create_task", "Affida un lavoro direttamente al team, senza intervista: il brief deve essere completo", { project: str("percorso assoluto del repository git sul Mac (facoltativo per i team che producono documenti)"), title: str("titolo"), description: str("brief completo: obiettivo, incluso/escluso, criteri di fine"), playbook: str("flusso di lavoro del team, se ne ha più di uno"), development: { type: "string", enum: ["veloce", "medio", "approfondito"], description: "tipo di sviluppo: veloce (2 agenti), medio (3), approfondito (4). Assente = medio" }, credentials: arr("nomi delle credenziali richieste (mai valori): se manca qualcosa il task non nasce") }, ["title", "description"]),
    APPROVE,
    ...COMMON,
  ],
};

// I progetti raggiungibili da fuori stanno sotto una sola cartella.
export function checkProject(project, root = readConfig().root ?? path.join(os.homedir(), "Development")) {
  if (!project || !path.isAbsolute(project)) throw new Error("the absolute path of the project is required");
  const real = fs.realpathSync(project);
  const base = fs.realpathSync(root);
  if (!real.startsWith(base + path.sep)) throw new Error(`the project must be under ${base}`);
  return real;
}

export async function callTool(api, key, team, name, args) {
  const own = async (taskId) => {
    const task = await api.status(taskId);
    if (team && task.team !== team) throw new Error(`unknown task: ${taskId}`);
    return task;
  };
  if (name === "status") {
    if (args.taskId) return own(args.taskId);
    const all = await api.status();
    return team ? all.filter((t) => t.team === team) : all;
  }
  if (team && name === "approve") {
    // Solo sui task chiesti da questo stesso canale.
    const task = await own(args.taskId);
    if (task.requestedBy && task.requestedBy !== `MCP ${key.name}`) throw new Error("this task was not requested by you");
    return api.approve({ taskId: args.taskId, ...(args.request ? { request: String(args.request) } : {}), ok: args.ok === true, by: `MCP ${key.name}` });
  }
  if (name === "cancel") {
    await own(args.taskId);
    return api.cancel(args.taskId);
  }
  if (!team && name === "send_request") return api.request(key.name, String(args.text ?? ""));
  if (!team && name === "read_replies") return api.replies(Number(args.after) || 0, Math.min(Number(args.waitSeconds) || 0, 60));
  if (team && name === "create_task") return api.create({ project: args.project ? checkProject(args.project) : undefined, title: args.title, description: args.description, playbook: args.playbook, ...(args.development ? { development: args.development } : {}), credentials: args.credentials, team, requestedBy: `MCP ${key.name}` });
  throw new Error(`unknown tool: ${name}`);
}

export function handler(api, log = console.log) {
  return async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, body ? { "content-type": "application/json" } : {});
      res.end(body ? JSON.stringify(body) : undefined);
    };
    const route = /^\/mcp(?:\/team\/([a-z0-9-]+))?\/?$/.exec(req.url.split("?")[0]);
    // Un browser manda sempre Origin: qui non deve entrare.
    if (req.headers.origin) return reply(403, { error: "origin not allowed" });
    const key = findKey(req.headers.authorization);
    if (!key) return reply(401, { error: "missing or invalid key" });
    if (!route) return reply(404, { error: "not found" });
    const team = route[1];
    if (key.scope !== (team ? `team:${team}` : "orchestrator")) return reply(403, { error: "key not valid for this address" });
    if (req.method !== "POST") return reply(405, { error: "POST only" });
    let message;
    try {
      let size = 0;
      const chunks = [];
      for await (const c of req) {
        if ((size += c.length) > 1_000_000) return reply(413, { error: "richiesta troppo grande" });
        chunks.push(c);
      }
      message = JSON.parse(Buffer.concat(chunks));
    } catch {
      return reply(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "invalid JSON" } });
    }
    const { id, method, params = {} } = message ?? {};
    if (id === undefined) return reply(202);
    const ok = (result) => reply(200, { jsonrpc: "2.0", id, result });
    if (method === "initialize") return ok({ protocolVersion: params.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: team ? `yano-${team}` : "yano", version: "0.1.0" } });
    if (method === "ping") return ok({});
    if (method === "tools/list") return ok({ tools: TOOLS[team ? "team" : "orchestrator"] });
    if (method !== "tools/call") return reply(200, { jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method" } });
    // Le letture a ciclo (ogni 20 secondi) erano due terzi del log: si scrive solo ciò che cambia qualcosa.
    if (!["status", "read_replies", "pending"].includes(params.name)) log(`mcp ${key.name}: ${params.name}${team ? ` (team ${team})` : ""}`);
    try {
      const result = await callTool(api, key, team, params.name, params.arguments ?? {});
      ok({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
    } catch (err) {
      ok({ content: [{ type: "text", text: err.message }], isError: true });
    }
  };
}

// Si apre la porta solo se esiste almeno una chiave e Tailscale è attivo.
export function startMcp(api, { log = console.log, port = PORT, address = tailscaleAddress, everyMs = 15_000 } = {}) {
  let server = null;
  let bound = "";
  const check = () => {
    const host = readConfig().keys.length ? address() : undefined;
    if (host === bound || (!host && !server)) return;
    server?.close();
    server = null;
    bound = "";
    if (!host) return log("mcp: closed");
    const s = createServer(handler(api, log));
    s.on("error", (err) => {
      log(`mcp: ${err.message}`);
      if (server === s) (server = null), (bound = "");
    });
    s.listen(port, host, () => log(`mcp: in ascolto su http://${host}:${port}/mcp`));
    server = s;
    bound = host;
  };
  check();
  const timer = setInterval(check, everyMs);
  return { stop: () => (clearInterval(timer), server?.close()) };
}

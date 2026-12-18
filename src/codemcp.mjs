// Server MCP stdio (sola lettura) che inoltra gli strumenti code_* a omni-memory.
import readline from "node:readline";
import { codeOverview, codeFind, codeCallers, codeImpact } from "./omcode.mjs";

const TOOLS = {
  code_overview: { fn: codeOverview, description: "Panoramica del grafo del codice: simboli, file e moduli del progetto (sola lettura).", properties: { query: { type: "string", description: "cosa cercare nel progetto" }, file: { type: "string", description: "file o cartella di partenza" }, limit: { type: "number" } } },
  code_find: { fn: codeFind, description: "Cerca definizioni di simboli nel grafo del codice (sola lettura).", properties: { name: { type: "string", description: "nome del simbolo" }, kind: { type: "string" }, limit: { type: "number" } }, required: ["name"] },
  code_callers: { fn: codeCallers, description: "Chi chiama un simbolo, secondo il grafo delle chiamate (sola lettura).", properties: { symbol: { type: "string", description: "nome del simbolo" }, limit: { type: "number" } }, required: ["symbol"] },
  code_impact: { fn: codeImpact, description: "Impatto di una modifica a un simbolo: chiamanti e dipendenze nel grafo (sola lettura).", properties: { symbol: { type: "string", description: "nome del simbolo" }, limit: { type: "number" } }, required: ["symbol"] },
};

const listTools = () => Object.entries(TOOLS).map(([name, t]) => ({
  name,
  description: t.description,
  inputSchema: { type: "object", properties: t.properties, ...(t.required ? { required: t.required } : {}), additionalProperties: true },
}));

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const replyError = (id, code, message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");

async function handle(msg) {
  if (msg.id === undefined || msg.id === null) return; // notifica
  if (msg.method === "initialize") {
    return reply(msg.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "yano-code", version: "1.0.0" } });
  }
  if (msg.method === "ping") return reply(msg.id, {});
  if (msg.method === "tools/list") return reply(msg.id, { tools: listTools() });
  if (msg.method === "tools/call") {
    const tool = TOOLS[msg.params?.name];
    if (!tool) return reply(msg.id, { content: [{ type: "text", text: `strumento sconosciuto: ${msg.params?.name}` }], isError: true });
    try {
      const data = await tool.fn(msg.params?.arguments ?? {});
      return reply(msg.id, { content: [{ type: "text", text: JSON.stringify(data) }] });
    } catch (err) {
      return reply(msg.id, { content: [{ type: "text", text: err.message }], isError: true });
    }
  }
  return replyError(msg.id, -32601, `metodo sconosciuto: ${msg.method}`);
}

export function startCodeMcp(input = process.stdin) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return replyError(null, -32700, "JSON non valido"); }
    handle(msg).catch((err) => { if (msg?.id !== undefined) replyError(msg.id, -32603, err.message); });
  });
}

if (process.argv[1] && process.argv[1].endsWith("codemcp.mjs")) startCodeMcp();

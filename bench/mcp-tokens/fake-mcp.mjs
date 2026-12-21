// Server MCP finto (stdio, senza dipendenze): N strumenti con schemi realistici, tools/list paginato.
// Uso: node fake-mcp.mjs <N> [pagina]
import readline from "node:readline";
const N = Number(process.argv[2] || 50);
const PAGE = Number(process.argv[3] || 100);
const AREAS = ["docker", "github", "database", "logs", "files", "kubernetes", "metrics", "email", "calendar", "search"];
const VERBS = ["list", "get", "create", "update", "delete", "search", "restart", "export"];
const tool = (i) => {
  const area = AREAS[i % AREAS.length];
  const verb = VERBS[Math.floor(i / AREAS.length) % VERBS.length];
  return {
    name: `${area}_${verb}_${i}`,
    description: `${verb} su ${area} (variante ${i}): ${verb === "list" || verb === "get" || verb === "search" ? "legge" : "modifica"} risorse di ${area} e restituisce un risultato strutturato con identificativo, stato e metadati.`,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: `Identificativo della risorsa ${area}` },
        filter: { type: "string", description: "Filtro testuale facoltativo sui nomi" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Numero massimo di elementi" },
        tail: { type: "integer", description: "Ultime righe da restituire" },
        options: { type: "object", properties: { verbose: { type: "boolean" }, format: { type: "string", enum: ["json", "text"] } } },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: verb === "list" || verb === "get" || verb === "search", destructiveHint: verb === "delete" },
  };
};
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
rl.on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = m;
  if (id === undefined) return;
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" }, instructions: "Server di prova con strumenti sintetici." } });
  if (method === "tools/list") {
    const start = Number(params.cursor || 0);
    const tools = Array.from({ length: Math.min(PAGE, N - start) }, (_, k) => tool(start + k));
    return send({ jsonrpc: "2.0", id, result: { tools, ...(start + PAGE < N ? { nextCursor: String(start + PAGE) } : {}) } });
  }
  if (method === "tools/call") return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: params.name, args: params.arguments }) }] } });
  send({ jsonrpc: "2.0", id, result: {} });
});

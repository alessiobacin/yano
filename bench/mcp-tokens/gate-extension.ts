// Estensione di prova: applica mcptools.gate come fa l'estensione di yano, e registra ogni decisione.
// Serve a verificare con pi-bolt vero che il gate vale anche per le chiamate fatte da uno script codemode.
import fs from "node:fs";

export default async function (pi: any) {
  const { gate } = await import(process.env.GATE_MCPTOOLS!);
  const policy = process.env.GATE_POLICY ? JSON.parse(process.env.GATE_POLICY) : null;
  pi.on("tool_call", async (event: any) => {
    if (!String(event.toolName).startsWith("mcp__")) return;
    const g = gate(policy, event);
    fs.appendFileSync(process.env.GATE_LOG!, `${JSON.stringify({ tool: event.toolName, nested: Boolean(event.parentToolCallId), blocked: Boolean(g?.block) })}\n`);
    if (g?.block) return { block: true, reason: g.reason };
  });
}

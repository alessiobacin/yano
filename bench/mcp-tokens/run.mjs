// Misura quanto pesa, nella PRIMA richiesta al modello, il catalogo MCP di un agente pi-bolt, per modalità e per numero di strumenti.
// I token sono una STIMA LOCALE (caratteri/4), non token fatturati da un provider. Non misura la qualità delle risposte né
// il numero di giri col modello: servono un provider vero (vedi docs/mcp-tools.md, "Cosa il benchmark non misura").
// Uso: node bench/mcp-tokens/run.mjs [--sizes 50,500,2500,5000] [--out report.json]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { capture, fakeServer, systemText } from "./harness.mjs";
import { estimateTokens, EXPOSURE, shape } from "../../src/mcptools.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const SIZES = arg("--sizes", "50,500,2500,5000").split(",").map(Number);
// Come yano lancia gli agenti dei team: nessun --tools, l'esposizione la decide la modalità.
const MODES = { classic: null, progressive: null, code: null };

async function once(mode, n) {
  const t0 = Date.now();
  const mcp = shape({ fake: fakeServer(n) }, { mode });
  const { first, exitCode, stderr } = await capture({ mcp, tools: MODES[mode] });
  if (!first) return { mode, tools: n, error: `nessuna richiesta (uscita ${exitCode}): ${stderr}` };
  const declared = first.tools ?? [];
  // Con molti strumenti pi-bolt aspetta il server solo 10 s al primo prompt: se non ha finito, la misura non vale.
  const complete = mode !== "classic" || declared.filter((t) => t.name.startsWith("mcp__")).length >= n;
  const systemTokens = estimateTokens(systemText(first));
  const toolDefsTokens = estimateTokens(JSON.stringify(declared));
  return { mode, exposure: EXPOSURE[mode], tools: n, complete, declaredCount: declared.length, systemTokens, toolDefsTokens, totalTokens: systemTokens + toolDefsTokens, ms: Date.now() - t0 };
}

const rows = [];
for (const n of SIZES) for (const mode of Object.keys(MODES)) {
  const r = await once(mode, n);
  rows.push(r);
  console.log(r.error ? `${mode} ${n}: ERRORE ${r.error}` : !r.complete ? `${String(n).padStart(5)} strumenti  ${mode.padEnd(12)} NON MISURATO: il server non era connesso entro i 10 s del primo prompt` : `${String(n).padStart(5)} strumenti  ${mode.padEnd(12)} dichiarati ${String(r.declaredCount).padStart(5)}  system ${String(r.systemTokens).padStart(7)}  tools ${String(r.toolDefsTokens).padStart(8)}  totale ~${r.totalTokens} token (stima)`);
}
const base = rows.filter((r) => r.mode === "classic" && r.complete && r.tools >= 50);
const perTool = base.length >= 2 ? (base.at(-1).totalTokens - base[0].totalTokens) / (base.at(-1).tools - base[0].tools) : null;
const summary = perTool ? { classicTokensPerTool: Math.round(perTool), note: "stima lineare dai punti misurati; i punti non misurati NON sono dati" } : null;
if (summary) console.log(`classic: ~${summary.classicTokensPerTool} token per strumento (lineare tra i punti misurati)`);
const out = arg("--out", path.join(here, "report.json"));
fs.writeFileSync(out, JSON.stringify({ note: "token = caratteri/4, stima locale della prima richiesta; non sono token fatturati", at: new Date().toISOString(), summary, rows }, null, 2));
console.log(`report: ${out}`);

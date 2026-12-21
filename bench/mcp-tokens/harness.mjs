// Lancia pi-bolt vero con un server MCP finto e un LLM finto, e restituisce la prima richiesta inviata al modello.
// Serve al benchmark e al test di compatibilità: niente rete, niente chiavi, niente credenziali.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeLlm } from "./fake-llm.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
// PI_BIN, poi pi-bolt nel PATH, poi la cartella standard dell'installazione. (La suite di yano dà ai test una HOME finta.)
const onPath = () => (process.env.PATH ?? "").split(path.delimiter).map((d) => path.join(d, "pi-bolt")).find((f) => fs.existsSync(f));
export const PI = process.env.PI_BIN || onPath() || path.join(os.homedir(), ".local/bin/pi-bolt");
export const piAvailable = () => fs.existsSync(PI);

/** tools: null = nessun --tools, come yano lancia gli agenti dei team (strumenti di base + attivazione automatica di tool_search/codemode).
 *  mcp: configurazione `mcpServers` completa (di solito prodotta da mcptools.shape). */
export async function capture({ mcp, tools = null, prompt = "ciao", timeoutMs = 90_000, script = [], extensions = [], env = {} }) {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-bench-"));
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-bench-wd-"));
  const log = path.join(agentDir, "requests.jsonl");
  const { server, port } = await startFakeLlm(log, { script });
  try {
    fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { api: "anthropic-messages", baseUrl: `http://127.0.0.1:${port}`, apiKey: "x", models: [{ id: "fake", name: "fake", contextWindow: 200000, input: ["text"] }] } } }));
    fs.writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: mcp }));
    const child = spawn(PI, ["-p", prompt, "--no-session", "--no-approve", "--no-skills", "--no-context-files", "--provider", "fake", "--model", "fake", ...extensions.flatMap((e) => ["--extension", e]), ...(tools ? ["--tools", tools] : [])], { cwd: workdir, env: { ...process.env, ...env, PI_CODING_AGENT_DIR: agentDir }, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const code = await new Promise((r) => { const t = setTimeout(() => (child.kill("SIGKILL"), r("timeout")), timeoutMs); child.on("exit", (c) => (clearTimeout(t), r(c))); });
    const reqs = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).body) : [];
    return { requests: reqs, first: reqs[0] ?? null, exitCode: code, stderr: err.slice(-400) };
  } finally {
    server.close();
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }
}

export const fakeServer = (n, extra = {}) => ({ command: process.execPath, args: [path.join(here, "fake-mcp.mjs"), String(n)], description: "Strumenti di prova", ...extra });
export const systemText = (req) => (typeof req?.system === "string" ? req.system : JSON.stringify(req?.system ?? ""));

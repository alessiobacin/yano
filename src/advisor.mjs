// Consulenza: un modello più capace legge la situazione e spiega; non ha strumenti e non tocca i file.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, bareModel } from "./config.mjs";

const cut = (s, n) => (s.length > n ? `${s.slice(0, Math.floor(n * 0.6))}\n[... tagliato ...]\n${s.slice(-Math.floor(n * 0.4))}` : s);
const blocks = (c) => (typeof c === "string" ? [{ type: "text", text: c }] : (c ?? []));

// La trascrizione recente, accorciata: contano le ultime mosse.
export function transcript(entries, max = 100_000) {
  const lines = [];
  const images = [];
  for (const e of entries) {
    const m = e.type === "message" ? e.message : null;
    if (!m) continue;
    for (const b of blocks(m.content)) {
      if (b.type === "image") images.push(b);
      else if (b.type === "toolCall") lines.push(`[agente chiama ${b.name}] ${cut(JSON.stringify(b.arguments ?? {}), 800)}`);
      else if (b.type === "text" && b.text.trim()) {
        if (m.role === "toolResult") lines.push(`[risultato ${m.toolName}${m.isError ? " ERRORE" : ""}] ${cut(b.text, 1500)}`);
        else lines.push(`[${m.role === "assistant" ? "agente" : "ricevuto"}] ${cut(b.text, 3000)}`);
      }
    }
    if (m.errorMessage) lines.push(`[errore del modello] ${m.errorMessage}`);
  }
  let size = 0;
  let from = lines.length;
  while (from > 0 && size + lines[from - 1].length <= max) size += lines[--from].length;
  return { text: lines.slice(from).join("\n\n"), omitted: from, images: images.slice(-3) };
}

function diffOf(cwd) {
  const git = (...a) => { try { return execFileSync("git", a, { cwd, encoding: "utf8", maxBuffer: 10e6, stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };
  return cut(`${git("status", "--short")}\n${git("diff", "HEAD")}`.trim(), 30_000);
}

export function dossier({ brief, reason, entries, cwd, question = "" }) {
  const t = transcript(entries);
  const text = [
    `# Perché sei stato chiamato\n${reason}${question ? `\nDomanda dell'agente: ${question}` : ""}`,
    `# Incarico dell'agente\n${brief}`,
    `# Ultime mosse dell'agente${t.omitted ? ` (omesse ${t.omitted} voci più vecchie)` : ""}\n${t.text || "(nessuna)"}`,
    `# Modifiche non ancora committate\n${diffOf(cwd) || "(nessuna)"}`,
  ].join("\n\n");
  return { text, images: t.images };
}

export function parseReply(jsonl) {
  let reply;
  for (const line of jsonl.split("\n")) {
    try {
      const e = JSON.parse(line);
      if (e.type === "message_end" && e.message?.role === "assistant") reply = e.message;
    } catch { /* righe non JSON */ }
  }
  return reply;
}

const exec = (cmd, args, options) => new Promise((resolve) => {
  const child = execFile(cmd, args, { ...options, encoding: "utf8", maxBuffer: 20e6 }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  child.stdin?.end();
});

export async function askAdvisor({ model, text, images = [], agentDir, command = "pi-bolt", timeoutMs = 300_000 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-advisor-"));
  try {
    const files = [path.join(dir, "situazione.md")];
    fs.writeFileSync(files[0], text);
    images.forEach((img, i) => {
      const file = path.join(dir, `immagine-${i + 1}.${(img.mimeType ?? "image/png").split("/")[1]}`);
      fs.writeFileSync(file, Buffer.from(img.data, "base64"));
      files.push(file);
    });
    // L'advisor non ha sessione: la cache dei prompt vuole comunque un id stabile (contratto v5).
    const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, YANO_CACHE_SESSION: "yano-advisor" };
    delete env.YANO_AGENT;
    const args = ["-p", "--mode", "json", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "--no-mcp", "--no-approve", "--no-tools",
      // "-e" carica anche con --no-extensions: una sola estensione, quella che manda l'header.
      "-e", path.join(ROOT, "extension", "cache-session.ts"),
      "--system-prompt", fs.readFileSync(path.join(ROOT, "teams", "advisor.md"), "utf8"), "--provider", "llmproxy", "--model", model, ...files.map((f) => `@${f}`), "Dai ora la tua consulenza."];
    const r = await exec(command, args, { cwd: dir, env, timeout: timeoutMs });
    const reply = parseReply(r.stdout ?? "");
    const advice = (reply?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n").replace(/^\s*\[llmp\] provider:[^\n]*\n/, "").trim();
    if (!advice) throw new Error(reply?.errorMessage || r.stderr?.slice(-300) || r.error?.message || "nessuna risposta");
    // llmProxy può rispondere con un altro modello a un nome che non conosce: non è una consulenza.
    const served = reply.responseModel || reply.model;
    if (bareModel(served) !== bareModel(model)) throw new Error(`chiesto ${model} ma ha risposto ${served}`);
    return { advice: cut(advice, 8000), served, usage: { input: reply.usage?.input ?? 0, output: reply.usage?.output ?? 0 } };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export const adviceText = (advice) =>
  `[Consulenza dell'advisor. Non ha toccato i file: applica tu le correzioni. Dalle molto peso; se un passo fallisce alla prova o i fatti lo contraddicono, adattati e dichiaralo in summary.]\n\n${advice}`;

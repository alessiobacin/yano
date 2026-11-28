// Riepilogo di compattazione guidato da yano: brief, passo, difetti e file del worktree, presi dallo
// stato del motore e da git. Costruito in codice (nessuna inferenza), sempre redatto.
import { execFileSync } from "node:child_process";
import { redact } from "./diary.mjs";

const cut = (text, max) => {
  const s = String(text ?? "").trim();
  return s.length <= max ? s : `${s.slice(0, Math.floor(max * 0.7))}\n[... tagliato ${s.length - max} caratteri ...]\n${s.slice(-Math.floor(max * 0.3))}`;
};

// Cosa l'agente ha toccato davvero: git è l'unica fonte che non passa dalla sua memoria.
export function worktreeFiles(cwd, max = 40) {
  try {
    const out = execFileSync("git", ["status", "--short"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1e6 });
    const lines = out.split("\n").filter(Boolean);
    const shown = lines.slice(0, max);
    if (lines.length > shown.length) shown.push(`[... altri ${lines.length - shown.length} file]`);
    return shown.join("\n");
  } catch {
    return "";
  }
}

export function compactionSummary({ title = "", brief = "", context = {}, dirtyFiles = "", actions = [], previous = "" } = {}) {
  const c = context ?? {};
  const where = `passo ${c.step ?? "sconosciuto"}${c.kind ? ` (${c.kind})` : ""}${Number.isInteger(c.round) ? ` · giro ${c.round}` : ""}`;
  const lines = ["# Stato del task (deterministico, da yano)", `Task: ${title || "(senza titolo)"} · ${where}`];
  if (brief) lines.push("", "## Brief corrente", cut(brief, 3500));
  const feedback = (c.feedback ?? []).filter(Boolean).slice(-3);
  if (feedback.length) lines.push("", "## Difetti aperti", ...feedback.map((f) => `- ${cut(f, 400)}`));
  if (c.delivered?.length) lines.push("", "## File già consegnati", ...c.delivered.slice(-20).map((f) => `- ${cut(f, 200)}`));
  if (dirtyFiles) lines.push("", "## File toccati nel worktree", cut(dirtyFiles, 2000));
  if (actions.length) lines.push("", "## Ultime azioni dell'agente", ...actions.slice(-20).map((a) => `- ${cut(a, 160)}`));
  if (previous) lines.push("", "## Riepilogo precedente", cut(previous, 1500));
  lines.push("", "## Nota", "La conversazione precedente è stata sostituita da questo riepilogo: per i dettagli rileggi i file dal worktree.");
  return redact(lines.join("\n") + "\n");
}

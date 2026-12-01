// Risultati dei comandi lunghi: al modello arriva un testo corto, l'integrale resta in un file del
// worktree. Solo logica e file; l'estensione è un adattatore (contratto v5, punto D).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as celeris from "./celeris.mjs";
import { makeRedactor } from "../broker/lib/redact.mjs";

export const LIMIT_CHARS = 6000;
export const LIMIT_LINES = 150;
const HEAD = 5;
const TAIL = 40;
const MAX_ERRORS = 200;
// In ombra: le righe candidate, per misurare la precisione del regex quando ci saranno etichette
// vere e indipendenti. Nessun esito automatico: l'etichetta non può venire dal regex che misuriamo.
const MAX_CANDIDATES = 5;

function shadowCandidates(kept) {
  const lines = kept.slice(0, MAX_CANDIDATES).map((l) => String(l).slice(0, 800));
  if (lines.length) celeris.shadow("toolout", `Comando fallito. Righe candidate:\n${lines.join("\n")}`, { project: process.cwd() });
}
// Una riga che sembra un errore si tiene anche se sta in mezzo all'output.
const ERROR_LINE = /error|errore|fail|fatal|exception|traceback|assert|\bnot ok\b|✗|✖|\bpanic\b|\bdenied\b|\bTS\d{4}\b|\bE[A-Z]{4,}\b/i;

// Un comando è fallito solo se lo dice pi o se il codice di uscita non è zero: nessun'altra euristica.
export const failedOf = (isError, exitCode) => Boolean(isError) || (typeof exitCode === "number" && exitCode !== 0);

// Testo ridotto, o null se è già sotto la soglia (nessuna modifica).
export function shorten(text, { failed = false, file } = {}) {
  const lines = String(text).split("\n");
  if (String(text).length <= LIMIT_CHARS && lines.length <= LIMIT_LINES) return null;
  const tail = lines.slice(-TAIL);
  const body = lines.slice(0, -TAIL);
  const kept = failed ? body.filter((l) => ERROR_LINE.test(l)).slice(0, MAX_ERRORS) : body.slice(0, HEAD);
  // In ombra e solo sugli output falliti: le righe candidate, per misurare la precisione del regex.
  if (failed) shadowCandidates(kept);
  const omitted = body.length - kept.length;
  const summary = `[output ridotto: ${lines.length} righe, ${Buffer.byteLength(String(text))} byte, esito ${failed ? "errore" : "ok"}; tenute ${failed ? `le righe d'errore (max ${MAX_ERRORS})` : `la testa (${HEAD} righe)`} e la coda (${tail.length}); ${file ? `integrale in ${file}` : "integrale non salvato (cartella fuori da git)"}]`;
  return [summary, ...kept, ...(omitted > 0 ? [`[… ${omitted} righe omesse …]`] : []), ...tail].join("\n");
}

// Un comando lungo può stampare i segreti che l'agente ha in ambiente (un `env`, un dump di
// configurazione) e l'integrale finisce su file: i valori delle variabili che *sembrano* segreti non
// si scrivono mai, al loro posto resta il nome. Non segreti (id, percorsi, porte) restano leggibili.
const SECRET_NAME = /PASSWORD|PASSWD|TOKEN|SECRET|API_?KEY|CREDENTIAL|PRIVATE_KEY/i;
// Un valore con nome sospetto non finisce in chiaro su disco: si redige il valore, il nome resta.
// shortcut: sotto 8 caratteri il valore non si tocca, sostituirlo ovunque renderebbe il log illeggibile
// (un segreto vero è più lungo); alzare se servono password corte.
export function scrubSecrets(text, vars = process.env) {
  const pairs = Object.entries(vars).filter(([k, v]) => SECRET_NAME.test(k) && typeof v === "string" && v.length >= 8);
  return pairs.length ? makeRedactor(pairs)(String(text)) : String(text);
}

// Scrive l'output integrale in <cwd>/.yano/tool-output/, fuori dai commit. null se non si può.
export function saveFull(text, { cwd = process.cwd(), toolCallId, at = new Date(), env = process.env } = {}) {
  // toolCallId viene dal client/agente: non si usa mai com'è. Niente separatori, niente "..".
  const call = String(toolCallId ?? "").replace(/[^A-Za-z0-9._-]/g, "").replace(/\.{2,}/g, ".").slice(0, 60) || "call";
  const name = `${at.toISOString().replace(/[:.]/g, "-")}-${call}.log`;
  const dir = path.join(cwd, ".yano", "tool-output");
  try {
    // In un worktree .git è un file: il percorso vero dell'exclude lo dice git.
    const exclude = path.resolve(cwd, execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    const before = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
    if (!before.split("\n").includes(".yano/")) {
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.writeFileSync(exclude, `${before}${before && !before.endsWith("\n") ? "\n" : ""}.yano/\n`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const full = path.join(dir, name);
    fs.writeFileSync(full, scrubSecrets(text, env), { mode: 0o600 });
    // L'output può contenere dati del progetto: permessi espliciti, non quelli dell'umask.
    fs.chmodSync(full, 0o600);
    return { file: path.join(".yano", "tool-output", name) };
  } catch {
    return null;
  }
}

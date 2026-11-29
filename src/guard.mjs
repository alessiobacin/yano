// Rete di sicurezza per chi lavora su server veri: la classificazione dei comandi sta in
// src/classify.mjs (la applica il broker, che è l'unico che esegue sui server) e qui vale per il
// bash degli agenti sul Mac. Codice deterministico: non è una sandbox.
import { classify } from "./classify.mjs";

/** Motivo per cui il comando va fermato, oppure null se è manutenzione ordinaria. */
export function dataLoss(command) {
  const { level, why } = classify(command);
  return level === "safe" ? null : why;
}

// Nel terminale locale: i server si raggiungono solo con yano_ssh (via broker), e l'agente non si autorizza da solo.
export function localBlock(command) {
  const text = String(command);
  if (/(^|[;&|(]\s*|\bsudo\s+)(ssh|scp|sftp)\b|\brsync\b[^;&|]*\s[\w.@-]+:/.test(text)) return "per i server remoti usa lo strumento yano_ssh";
  if (/(^|[\s"'=~\/])\.ssh(\/|\b)|\bssh-add\b/.test(text)) return "chiavi e configurazione ssh non si leggono né si toccano";
  // La chiave di supermemory è la master key: gli agenti leggono la memoria dal gateway.
  if (/(^|[\s"'=~\/])\.supermemory(\/|\b)/.test(text)) return "la chiave di supermemory non si legge: la memoria passa dal gateway";
  if (text.includes(".yano-scan-ignore.json")) return "le eccezioni alla scansione le approva l'utente: proponile in yano_submit";
  if (/yano(\.mjs)?\s+(vault|server|approve|env|secrets?)\b|\.yano\/(\.env|secrets\/|secrets\.json|broker\/|tasks\/)/.test(text)) return "autorizzazioni, segreti e stato di yano non si toccano";
  return null;
}

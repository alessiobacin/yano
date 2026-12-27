// Decisioni dell'utente sui comandi fermati dal broker. Scritte solo dai processi yano sul Mac
// (motore), lette e consumate dal broker. Il container non vede questo file: l'agente non si approva.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from '../../../src/classify.mjs';

const MAX_REQUESTS = 200;
export const approvalsFile = (home) => join(home, 'approvals.json');

function read(home) {
  const file = approvalsFile(home);
  if (!existsSync(file)) return [];
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(data.requests) ? data.requests : [];
  } catch {
    return []; // file illeggibile: si riparte da zero, mai da un'approvazione implicita
  }
}

function write(home, requests) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = approvalsFile(home);
  writeFileSync(`${file}.tmp`, JSON.stringify({ version: 2, requests }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(`${file}.tmp`, 0o600);
  renameSync(`${file}.tmp`, file);
}

// v29: l'approvazione è dell'agente — `digest(agente, segreto, comando)`. Una decisione data ad A
// non sblocca B, nemmeno se B è dello stesso team.
const keyOf = (agent, secret, command) => digest(String(agent ?? ''), digest(secret, command));

/** Registra la decisione dell'utente (ok: true|false) per quel comando di quell'agente. */
export function recordApproval({ home, secret, command, ok, by = 'utente', taskId, agent = null }) {
  const requests = read(home);
  const wanted = keyOf(agent, secret, command);
  const entry = { digest: wanted, agent: agent ?? undefined, secret, command, ok: !!ok, by, taskId, at: new Date().toISOString(), usedAt: null };
  const at = requests.findIndex((r) => r.digest === wanted);
  if (at >= 0) requests[at] = entry;
  else requests.push(entry);
  write(home, requests.slice(-MAX_REQUESTS));
  return entry;
}

/** Come `consumeApproval`, senza consumare: serve a decidere cosa preparare prima di eseguire. */
export function peekApproval({ home, secret, command, agent = null }) {
  const entry = read(home).findLast((r) => r.digest === keyOf(agent, secret, command));
  if (!entry) return 'none';
  if (!entry.ok) return 'denied';
  return entry.usedAt ? 'none' : 'ok';
}

/** 'ok' se approvato (e lo consuma), 'denied' se negato, 'none' se non c'è nulla per quell'agente. */
export function consumeApproval({ home, secret, command, agent = null }) {
  const wanted = keyOf(agent, secret, command);
  const requests = read(home);
  const entry = requests.findLast((r) => r.digest === wanted);
  if (!entry) return 'none';
  // Un "no" resta valido: chi ha negato non deve essere interrogato a ogni tentativo.
  if (!entry.ok) return 'denied';
  if (entry.usedAt) return 'none';
  entry.usedAt = new Date().toISOString();
  write(home, requests);
  return 'ok';
}

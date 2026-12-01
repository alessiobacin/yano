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
  writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, requests }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(`${file}.tmp`, 0o600);
  renameSync(`${file}.tmp`, file);
}

/** Registra la decisione dell'utente (ok: true|false) per quel comando su quel segreto. */
export function recordApproval({ home, secret, command, ok, by = 'utente', taskId }) {
  const requests = read(home);
  const wanted = digest(secret, command);
  const entry = { digest: wanted, secret, command, ok: !!ok, by, taskId, at: new Date().toISOString(), usedAt: null };
  const at = requests.findIndex((r) => r.digest === wanted);
  if (at >= 0) requests[at] = entry;
  else requests.push(entry);
  write(home, requests.slice(-MAX_REQUESTS));
  return entry;
}

/** 'ok' se approvato (e lo consuma), 'denied' se negato, 'none' se non c'è nulla. */
export function consumeApproval({ home, secret, command }) {
  const wanted = digest(secret, command);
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

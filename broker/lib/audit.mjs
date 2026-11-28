import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { home } from './vault.mjs';

export const MAX_AUDIT_BYTES = 5 * 1024 * 1024;
const KEEP_LINES = 200;

/** Registro append-only: chi, quale segreto, dove, quando, esito. Mai valori. */
export function appendAudit(entry, h = home()) {
  mkdirSync(h, { recursive: true, mode: 0o700 });
  const file = join(h, 'audit.log');
  if (existsSync(file) && statSync(file).size > MAX_AUDIT_BYTES) {
    // rotazione a troncamento: riscrivo la coda una sola volta (apertura in append duplicherebbe)
    const tail = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-KEEP_LINES);
    writeFileSync(file, tail.length ? tail.join('\n') + '\n' : '', { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
}

export function readAudit(h = home(), limit = 50) {
  const file = join(h, 'audit.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .slice(-limit)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

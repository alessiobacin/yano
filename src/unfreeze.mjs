/**
 * Sblocco automatico del motore: nessuna condizione di stallo resta ad aspettare una persona.
 * Funzione pura: dato lo stato dell'aggiornamento e del codice, dice cosa fare ora. Il daemon esegue.
 *
 * Stalli noti e uscita (sempre con una scadenza e un'azione di default):
 *  - codice su disco diverso da quello che gira (commit a mano, merge fuori dal flusso) e nessun aggiornamento
 *    in corso → si marca l'aggiornamento dopo DRIFT_MS ("mark");
 *  - aggiornamento fermo per suite rossa/dipendenze → si riprova da soli, RETRY_AFTER_MS dopo il guasto, fino a MAX_RETRIES ("retry");
 *  - ancora fermo dopo i tentativi e FORCE_AFTER_MS → si riavvia sul codice nuovo con la verifica di salute
 *    (che fa il rollback se il codice è davvero rotto) invece di lasciare la coda ferma ("force").
 */
export const DRIFT_MS = 2 * 60_000;
export const RETRY_AFTER_MS = 5 * 60_000;
export const FORCE_AFTER_MS = 20 * 60_000;
export const MAX_RETRIES = 2;

export function decide({ phase = "idle", phaseAtMs = 0, retries = 0, driftMs = 0, now = Date.now() } = {}) {
  if (phase === "idle") return driftMs >= DRIFT_MS ? [{ type: "mark", why: `codice su disco diverso dal motore da ${Math.round(driftMs / 60000)} min` }] : [];
  if (phase === "tests_failed") {
    const age = now - phaseAtMs;
    if (retries < MAX_RETRIES && age >= RETRY_AFTER_MS * (retries + 1)) return [{ type: "retry", why: `aggiornamento fermo da ${Math.round(age / 60000)} min (tentativo ${retries + 1} di ${MAX_RETRIES})` }];
    if (retries >= MAX_RETRIES && age >= FORCE_AFTER_MS) return [{ type: "force", why: `aggiornamento fermo da ${Math.round(age / 60000)} min dopo ${retries} tentativi` }];
  }
  return [];
}

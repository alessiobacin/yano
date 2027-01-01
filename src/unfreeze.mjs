/**
 * Sblocco automatico del motore: nessuna condizione di stallo resta ad aspettare una persona.
 * Funzione pura: dato lo stato dell'aggiornamento e del codice, dice cosa fare ora. Il daemon esegue.
 *
 * Stalli noti e uscita (sempre con una scadenza e un'azione di default):
 *  - codice su disco diverso da quello che gira (commit a mano, merge fuori dal flusso) e nessun aggiornamento
 *    in corso → si marca l'aggiornamento dopo DRIFT_MS ("mark");
 *  - aggiornamento "pending" che non parte perché il lavoro non si ferma mai → parte dopo APPLY_AFTER_MS ("apply");
 *  - aggiornamento fermo per suite rossa/dipendenze → si riprova da soli, RETRY_AFTER_MS dopo il guasto, fino a MAX_RETRIES ("retry");
 *  - ancora fermo dopo i tentativi e FORCE_AFTER_MS → si riavvia sul codice nuovo con la verifica di salute
 *    (che fa il rollback se il codice è davvero rotto) invece di lasciare la coda ferma ("force").
 */
export const DRIFT_MS = 2 * 60_000;
export const RETRY_AFTER_MS = 5 * 60_000;
export const FORCE_AFTER_MS = 20 * 60_000;
export const MAX_RETRIES = 2;
// Aggiornamento "pending" che aspetta una pausa del lavoro che non arriva mai (task sempre attivi): dopo questo tempo parte lo stesso.
export const APPLY_AFTER_MS = 10 * 60_000;

export function decide({ phase = "idle", phaseAtMs = 0, retries = 0, driftMs = 0, now = Date.now() } = {}) {
  if (phase === "idle") return driftMs >= DRIFT_MS ? [{ type: "mark", why: `code on disk differs from the engine for ${Math.round(driftMs / 60000)} min` }] : [];
  if (phase === "pending") {
    const age = now - phaseAtMs;
    return age >= APPLY_AFTER_MS ? [{ type: "apply", why: `update waiting for ${Math.round(age / 60000)} min without a pause in the work` }] : [];
  }
  if (phase === "tests_failed") {
    const age = now - phaseAtMs;
    if (retries < MAX_RETRIES && age >= RETRY_AFTER_MS * (retries + 1)) return [{ type: "retry", why: `update stuck for ${Math.round(age / 60000)} min (attempt ${retries + 1} of ${MAX_RETRIES})` }];
    if (retries >= MAX_RETRIES && age >= FORCE_AFTER_MS) return [{ type: "force", why: `update stuck for ${Math.round(age / 60000)} min after ${retries} attempts` }];
  }
  return [];
}

/**
 * Passo fermo: una sola scala, con scadenze, uguale per tutti (prima erano tre, con tempi diversi).
 * Il tempo si conta dalla prima volta di QUESTA causa sul passo: una ripresa che si ri-blocca per lo stesso motivo,
 * chiunque l'abbia fatta, non riporta la scala all'inizio (prima il gradino del proprietario non arrivava mai).
 *  10 min: l'orchestratore lo sa; 20 e 50: ripresa automatica (credito, rete, limiti passano da soli);
 *  80: decide l'orchestratore; 150: decidi tu.
 * Una domanda o un accesso mancante (`waitsUser`) non si riprova mai: dopo un'ora senza risposta ti arriva un promemoria.
 */
export const STUCK = { tell: 10 * 60_000, retry1: 20 * 60_000, retry2: 50 * 60_000, orchestrator: 80 * 60_000, owner: 150 * 60_000, question: 60 * 60_000 };

export function decideStuck({ blockedMs = 0, retries = 0, told = true, orchestratorNotified = false, ownerNotified = false, waitsUser = false } = {}) {
  const min = Math.round(blockedMs / 60000);
  if (waitsUser) return blockedMs >= STUCK.question && !ownerNotified ? { type: "owner", why: `waiting for your answer for ${min} min` } : null;
  if (blockedMs >= STUCK.owner && !ownerNotified) return { type: "owner", why: `step blocked for ${min} min` };
  if (blockedMs >= STUCK.orchestrator && !orchestratorNotified) return { type: "orchestrator", why: `step blocked for ${min} min` };
  if (retries < 1 && blockedMs >= STUCK.retry1) return { type: "retry", why: `step blocked for ${min} min: first resume` };
  if (retries < 2 && blockedMs >= STUCK.retry2) return { type: "retry", why: `step blocked for ${min} min: second resume` };
  if (!told && blockedMs >= STUCK.tell) return { type: "tell", why: `step blocked for ${min} min` };
  return null;
}

/**
 * Il conto di un passo fermo, sul task (`task.waits[passo]`). Riparte da zero solo se cambia la causa o se nel
 * frattempo il passo ha consegnato davvero qualcosa. Ritorna il conto aggiornato, o null se il passo non è fermo.
 */
export function trackWait(task, id, cause, now = Date.now()) {
  const step = task.steps?.[id];
  const waits = (task.waits ??= {});
  const w = waits[id];
  if (step?.status !== "blocked") {
    if (!w) return null;
    if (step?.status === "done" || !step) delete waits[id];
    else delete w.blockedAt;
    return null;
  }
  const delivered = step.deliveries ?? 0;
  if (!w || w.cause !== cause || w.delivered !== delivered) return (waits[id] = { cause, delivered, since: now, blockedAt: now, retries: 0 });
  // Una domanda nuova dopo una risposta: il promemoria riparte, il resto del conto no.
  if (!w.blockedAt) { w.blockedAt = now; delete w.askedAt; }
  return w;
}

// La corsia del motore: un lavoro alla volta sullo stato dei task, ma chi deve aspettare a lungo (suite, scansione,
// immagini) la lascia libera e la riprende quando ha finito. Prima un merge con la suite teneva fermi messaggi,
// autorizzazioni e sblocchi di tutti gli altri task (7 fermi oltre 20 minuti il 21/12).
import { AsyncLocalStorage } from "node:async_hooks";

export function createLane() {
  const als = new AsyncLocalStorage();
  let tail = Promise.resolve();
  // Il turno si prenota subito, in ordine di arrivo; si ottiene quando chi è davanti lo lascia.
  const acquire = () => {
    let free;
    const gone = new Promise((r) => (free = r));
    const turn = tail.then(() => free);
    tail = tail.then(() => gone);
    return turn;
  };

  /** Esegue `fn` da sola nella corsia. Risultato ed errore restano quelli di `fn`. */
  async function enter(fn) {
    const token = { free: await acquire(), out: 0, done: false };
    try {
      return await als.run(token, async () => fn());
    } finally {
      token.done = true;
      token.free();
    }
  }

  const held = () => { const t = als.getStore(); return !!t && !t.done; };

  /** Un lavoro lungo fuori dalla corsia; al ritorno chi l'ha chiamato è di nuovo solo. */
  async function aside(job) {
    const token = als.getStore();
    if (!token || token.done) return job();
    if (token.out++ === 0) token.free();
    try {
      return await job();
    } finally {
      if (--token.out === 0 && !token.done) {
        const free = await acquire();
        // Chi aveva aperto la corsia può aver finito nel frattempo: il turno non deve restare preso.
        if (token.done) free();
        else token.free = free;
      }
    }
  }

  return { enter, aside, held };
}

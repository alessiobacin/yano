// Semaforo delle prove pesanti: in tutto il daemon al massimo UNA fra suite completa,
// suite/browser di stability/parity e QA visuale è in esecuzione alla volta; il resto del
// lavoro dei task resta parallelo. Un solo semaforo, posseduto dal daemon e condiviso da task,
// aggiornamento automatico e QA visuale. Solo node:fs, node:path, node:crypto e timer asincroni.
import { promises as fsp } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

// Liveness di default: un PID vivo non viene mai scavalcato (copre la finestra vecchio/nuovo
// motore al riavvio). EPERM = processo altrui ma vivo.
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
};

export function createHeavyGate({ file, pollMs = 100, alive = pidAlive, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (!file) throw new Error("heavy: manca il file del lock");
  // La cartella nasce qui, non all'avvio del daemon: disco pieno o permessi arrivano ai gestori
  // del passo (prova non eseguita), invece di impedire l'avvio del motore.
  // Coda FIFO in memoria: l'ordine di chiamata a run è l'ordine di esecuzione.
  let chain = Promise.resolve();

  // Acquisizione atomica con apertura wx, file 0600. Ritorna il token del proprietario.
  // Un proprietario vivo non viene mai scavalcato; un lock con PID morto (o illeggibile)
  // si recupera e la coda riprende, anche all'acquisizione. Gli errori I/O non di contesa
  // risalgono: mai un percorso non serializzato. Solo I/O asincrono: l'event loop resta libero.
  const acquire = async (info, onWait) => {
    const token = randomBytes(16).toString("hex");
    const body = JSON.stringify({ version: 1, pid: process.pid, token, taskId: info?.taskId ?? null, step: info?.step ?? null, kind: info?.kind ?? null, at: new Date().toISOString() }) + "\n";
    let notified = false;
    for (;;) {
      try {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        const handle = await fsp.open(file, "wx", 0o600);
        try {
          await handle.writeFile(body);
        } finally {
          await handle.close();
        }
        try {
          await fsp.chmod(file, 0o600);
        } catch {}
        return token;
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
        let raw;
        try {
          raw = await fsp.readFile(file, "utf8");
        } catch (readErr) {
          if (readErr?.code === "ENOENT") continue; // sparito da solo: riprova
          throw readErr;
        }
        let owner = null;
        try {
          owner = JSON.parse(raw);
        } catch {
          owner = null;
        }
        if (owner && alive(owner.pid)) {
          if (!notified && onWait) {
            notified = true;
            try {
              onWait(owner);
            } catch {}
          }
          await sleep(pollMs);
          continue;
        }
        // PID morto o lock illeggibile: recupero solo se nessuno l'ha sostituito nel frattempo
        // (stessi byte letti prima), così un vecchio proprietario non cancella mai il lock altrui.
        try {
          const cur = await fsp.readFile(file, "utf8");
          if (cur !== raw) {
            await sleep(pollMs);
            continue;
          }
          await fsp.unlink(file);
        } catch (e) {
          if (e?.code !== "ENOENT") throw e;
        }
      }
    }
  };

  // Il rilascio cancella solo il proprio lock (stesso token): mai quello altrui.
  // Non lancia mai: un errore qui non deve coprire il risultato della prova.
  const release = async (token) => {
    try {
      const cur = JSON.parse(await fsp.readFile(file, "utf8"));
      if (cur?.token !== token) return;
      await fsp.unlink(file);
    } catch {}
  };

  // Esegue fn solo dopo l'acquisizione, con risultato/errore invariati; rilascio in finally
  // anche su eccezione o timeout. onWait(owner) scatta una sola volta, alla prima contesa osservata.
  // Il successore entra nel ciclo di acquisizione appena il predecessore ha il lock (non a
  // prova finita): così vede la contesa, notifica l'attesa e la coda resta FIFO.
  const run = async (info, fn) => {
    if (typeof fn !== "function") throw new Error("heavy: manca la prova da eseguire");
    const prev = chain;
    let done;
    chain = prev.then(() => new Promise((r) => {
      done = r;
    }));
    await prev;
    let token;
    try {
      token = await acquire(info, info?.onWait);
    } finally {
      done();
    }
    try {
      return await fn();
    } finally {
      await release(token);
    }
  };

  return { run, file };
}

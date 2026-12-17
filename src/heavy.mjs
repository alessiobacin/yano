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

export function createHeavyGate({ file, pollMs = 100, alive = pidAlive, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), heartbeatMs = 5_000, staleMs = 60_000, graceMs = 5_000 } = {}) {
  if (!file) throw new Error("heavy: manca il file del lock");
  const recoverFile = `${file}.recover`;
  // null = il file è sparito fra lettura e stat: il chiamante riprova, non decide nulla.
  const fileAge = async (target = file) => {
    try {
      return Date.now() - (await fsp.stat(target)).mtimeMs;
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  };
  // La cartella nasce qui, non all'avvio del daemon: disco pieno o permessi arrivano ai gestori
  // del passo (prova non eseguita), invece di impedire l'avvio del motore.
  // Coda FIFO in memoria: l'ordine di chiamata a run è l'ordine di esecuzione.
  let chain = Promise.resolve();

  // Acquisizione atomica con link di un file completo, file 0600. Ritorna il token del proprietario.
  // Un proprietario vivo non viene mai scavalcato; un lock con PID morto si recupera e la coda
  // riprende, anche all'acquisizione. Gli errori I/O non di contesa risalgono: mai un percorso non
  // serializzato. Solo I/O asincrono: l'event loop resta libero.
  // "wait" = contesa vera, "stale" = recuperabile. Il corpo si linka atomico e completo, quindi un
  // PID morto è stale subito. La grazia sull'mtime serve solo a un corpo illeggibile (0 byte di un
  // motore vecchio): senza, un lock in creazione verrebbe scambiato per stale e rubato.
  // Un proprietario che gira rinfresca l'mtime (heartbeat): oltre staleMs il suo lock è un PID
  // riusato da un altro processo, e la coda riparte invece di restare appesa per sempre.
  const classify = async (raw, target = file) => {
    const age = await fileAge(target);
    if (age === null) return null;
    let owner = null;
    try {
      owner = JSON.parse(raw);
    } catch {}
    // Corpo illeggibile (lock a 0 byte in scrittura, motore vecchio): solo oltre la grazia.
    if (!owner || !Number.isInteger(owner.pid) || typeof owner.token !== "string") return age > graceMs ? "stale" : "wait";
    // Il corpo si linka atomico e completo: un PID morto è subito recuperabile.
    if (!alive(owner.pid)) return "stale";
    return age > staleMs ? "stale" : "wait";
  };

  // Corpo completo in un file temporaneo + link atomico: mai una finestra a 0 byte in cui un
  // altro gate legga il file come stale. Stessa forma per il lock e per la sezione di recupero.
  const linkAtomic = async (target, body) => {
    const staging = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const handle = await fsp.open(staging, "wx", 0o600);
    try {
      await handle.writeFile(body);
    } finally {
      await handle.close();
    }
    try {
      await fsp.link(staging, target);
    } finally {
      await fsp.unlink(staging).catch(() => {});
    }
  };

  // Recupero in sezione critica su <file>.recover: si rilegge il lock DENTRO la sezione e si
  // cancella solo se è ancora stale. Due recuperatori non possono più entrare insieme.
  // La sezione critica ha pid/scadenza come il lock: se il processo che recuperava muore dentro
  // (crash, riavvio del container) il file resta orfano, ma oltre staleMs lo si recupera; senza
  // questo un solo crash lascerebbe la coda appesa per sempre.
  const recover = async () => {
    const token = randomBytes(16).toString("hex");
    const body = JSON.stringify({ version: 1, pid: process.pid, token, taskId: "recover", step: null, kind: "recover", at: new Date().toISOString() }) + "\n";
    for (;;) {
      try {
        await linkAtomic(recoverFile, body);
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
        let raw;
        try {
          raw = await fsp.readFile(recoverFile, "utf8");
        } catch (readErr) {
          if (readErr?.code === "ENOENT") continue; // sparito da solo: riprova
          throw readErr;
        }
        if ((await classify(raw, recoverFile)) === "stale") {
          await fsp.unlink(recoverFile).catch(() => {}); // sezione orfana di un recuperatore morto
          continue;
        }
        await sleep(pollMs);
        continue;
      }
      try {
        let cur;
        try {
          cur = await fsp.readFile(file, "utf8");
        } catch (err) {
          if (err?.code === "ENOENT") return;
          throw err;
        }
        if ((await classify(cur)) !== "stale") return;
        await fsp.unlink(file);
      } finally {
        // Solo la propria sezione: un token diverso significa che un altro recuperatore l'ha gia' presa.
        try {
          if (JSON.parse(await fsp.readFile(recoverFile, "utf8"))?.token === token) await fsp.unlink(recoverFile);
        } catch {}
      }
      return;
    }
  };

  const acquire = async (info, onWait) => {
    const token = randomBytes(16).toString("hex");
    const body = JSON.stringify({ version: 1, pid: process.pid, token, taskId: info?.taskId ?? null, step: info?.step ?? null, kind: info?.kind ?? null, at: new Date().toISOString() }) + "\n";
    let notified = false;
    for (;;) {
      // Lock creato già completo e con un solo link atomico: nessuna finestra a 0 byte in cui un
      // altro gate lo legga come stale e lo scavalchi (due prove pesanti insieme).
      try {
        await linkAtomic(file, body);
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
        const state = await classify(raw);
        if (state === null) continue;
        // Solo dentro la grazia: un lock in creazione (0 byte) di un motore vecchio. Oltre la
        // grazia il corpo non arrivera' piu': lo recupera recover(), che rilegge sotto sezione critica.
        if (state === "wait") {
          if (!notified && onWait) {
            notified = true;
            try {
              onWait(JSON.parse(raw));
            } catch {}
          }
          await sleep(pollMs);
          continue;
        }
        await recover();
      }
    }
  };

  // Heartbeat: finché la prova gira il proprietario rinfresca l'mtime del proprio lock (solo se il
  // token è ancora il suo). Senza heartbeat una suite lunga sembrerebbe un PID riusato e verrebbe
  // scavalcata dopo staleMs.
  const heartbeat = (token) => {
    const timer = setInterval(() => {
      fsp.readFile(file, "utf8")
        .then((raw) => (JSON.parse(raw)?.token === token ? fsp.utimes(file, new Date(), new Date()) : null))
        .catch(() => {});
    }, heartbeatMs);
    timer.unref?.();
    return timer;
  };

  // Il rilascio cancella solo il proprio lock (stesso token): mai quello altrui.
  // Non lancia mai: un errore qui non deve coprire il risultato della prova. Se l'unlink fallisse
  // resta il nostro PID vivo: senza heartbeat il lock supera staleMs e la coda lo recupera.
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
    const timer = heartbeat(token);
    try {
      return await fn();
    } finally {
      clearInterval(timer);
      await release(token);
    }
  };

  return { run, file };
}

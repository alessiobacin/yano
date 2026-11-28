// Il limite di tempo dei comandi appesi: decisione e timer, senza pi e senza I/O.
// L'estensione è solo un adattatore: qui c'è il cuore, così si può provare senza avviare un agente.
import { toolTimeoutMs } from "./procs.mjs";

const mins = (ms) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

export const timeoutText = (limitMs) =>
  `Comando interrotto dopo ${mins(limitMs)} (limite YANO_BASH_TIMEOUT_MS): processo e figli chiusi. Rilanciarlo in background o a pezzi; per un server usare un timeout esplicito.`;

export function createToolGuard({ limitMs = toolTimeoutMs(), now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, kill = () => {} } = {}) {
  const calls = new Map();
  let clears = 0;

  const guard = {
    limitMs,
    // Tetto di pi: più basso quel che chiede l'agente, mai oltre il limite con un minuto di rete.
    cap(asked) {
      const top = Math.round(limitMs / 1000) + 60;
      return Number.isFinite(asked) && asked > 0 ? Math.min(asked, top) : top;
    },
    start(callId, name) {
      const call = { callId, name, since: now(), killed: false, tell: false, timer: null };
      calls.set(callId, call);
      if (name === "bash") call.timer = setTimer(() => guard.killNow(callId, "limite di tempo"), limitMs);
    },
    // Chiude il conto della chiamata: il risultato del tool arriva prima di questo evento.
    end(callId) {
      const call = calls.get(callId);
      if (!call) return;
      calls.delete(callId);
      if (call.timer !== null) clearTimer(call.timer), (clears += 1);
    },
    killed: (callId) => calls.get(callId)?.killed === true,
    // Solo il timeout e l'unstick meritano un messaggio: a fine passo i processi si chiudono in silenzio.
    shouldTell: (callId) => calls.get(callId)?.tell === true,
    // Chiusura a richiesta (unstick o fine passo): solo la chiamata indicata, una volta.
    killNow(callId, reason, tell = true) {
      const call = calls.get(callId);
      if (!call || call.killed) return false;
      call.killed = true;
      call.tell = tell;
      // Niente timer appeso: un processo che esce non deve restare vivo per il limite.
      if (call.timer !== null) clearTimer(call.timer), (clears += 1), (call.timer = null);
      kill(reason);
      return true;
    },
    // Fine passo: comando in corso compreso, nessun messaggio all'agente.
    reap(reason) {
      const running = [...calls.values()].filter((c) => !c.killed);
      for (const c of running) guard.killNow(c.callId, reason, false);
      return running.length;
    },
    // Il comando più vecchio ancora in corso: è quello che il motore vede nel battito.
    current() {
      let oldest = null;
      for (const c of calls.values()) if (!c.killed && (!oldest || c.since < oldest.since)) oldest = c;
      return oldest && { callId: oldest.callId, name: oldest.name, since: oldest.since };
    },
    clears: () => clears,
  };
  return guard;
}

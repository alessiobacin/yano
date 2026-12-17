// Il limite di tempo dei comandi appesi: decisione e timer, senza pi e senza I/O.
// L'estensione è solo un adattatore: qui c'è il cuore, così si può provare senza avviare un agente.
import { toolTimeoutMs, testTimeoutMs } from "./procs.mjs";

const mins = (ms) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

// Un comando può incatenare più comandi: "sleep 1 && npm test" è ancora un comando di test.
const segments = (command) =>
  String(command ?? "")
    .split(/\s*(?:&&|\|\||;|\||\n)\s*/)
    .map((s) => s.trim().split(/\s+/).filter(Boolean));
const isAssignment = (tok) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok);
const base = (tok) => tok.replace(/^.*\//, "");
const commandTokens = (tokens) => {
  const i = tokens.findIndex((tok) => !isAssignment(tok));
  return i < 0 ? [] : tokens.slice(i);
};

// Guarda i primi token del segmento, non il testo intero: un `git log --grep="npm test"`
// non deve morire a 3 minuti.
function testTokens(tokens) {
  const t = commandTokens(tokens);
  if (!t.length) return false;
  const prog = base(t[0]);
  const rest = t.slice(1);
  switch (prog) {
    case "node": return rest.includes("--test");
    case "npm": return rest[0] === "test" || (rest[0] === "run" && /^tests?(:.*)?$/.test(rest[1] ?? ""));
    case "vitest": case "jest": case "pytest": return true;
    case "playwright": case "cargo": case "go": return rest[0] === "test";
    case "python": case "python3": return rest[0] === "-m" && rest[1] === "pytest";
    case "npx": {
      const i = rest.findIndex((tok) => !tok.startsWith("-"));
      return i < 0 ? false : testTokens(rest.slice(i));
    }
    default: return false;
  }
}

// Ricerche sul disco intero (find / , find ~ , grep -r su /): bruciano minuti e token senza dare nulla. Si rifiutano con un invito a restringere.
export function wasteReason(command) {
  for (const tokens of segments(command)) {
    const t = commandTokens(tokens);
    if (!t.length) continue;
    const prog = base(t[0]);
    const args = t.slice(1).filter((x) => !x.startsWith("-"));
    if (prog === "find" && args.length && /^(\/|~|\$HOME|\/Users|\/Users\/[^/]+|\/home|\/home\/[^/]+)\/?$/.test(args[0])) {
      return "find sul disco intero: indica la cartella del progetto (es. find . oppure find src) o usa lo strumento di ricerca.";
    }
  }
  return null;
}

export const isTestCommand = (command) => segments(command).some(testTokens);

// Solo `node --test` senza flag: è il caso in cui il runner resta in ascolto e va detto all'agente.
const needsForceExit = (command) =>
  segments(command).some((tokens) => {
    const t = commandTokens(tokens);
    return t.length > 0 && base(t[0]) === "node" && t.includes("--test") && !t.includes("--test-force-exit");
  });

export const timeoutText = (limitMs, command = "") => {
  const name = isTestCommand(command) && limitMs <= testTimeoutMs() ? "YANO_TEST_TIMEOUT_MS" : "YANO_BASH_TIMEOUT_MS";
  const said = `Comando interrotto dopo ${mins(limitMs)} (limite ${name}): processo e figli chiusi. Rilanciarlo in background o a pezzi; per un server usare un timeout esplicito.`;
  return needsForceExit(command) ? `${said}\nIl runner non chiude da solo: rilanciare con --test-force-exit (e --test-timeout=60000).` : said;
};

export function createToolGuard({ limitMs = toolTimeoutMs(), testLimitMs = testTimeoutMs(), now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, kill = () => {} } = {}) {
  const calls = new Map();
  let clears = 0;
  const limitFor = (command) => (isTestCommand(command) ? Math.min(testLimitMs, limitMs) : limitMs);

  const guard = {
    limitMs,
    // Tetto di pi: più basso quel che chiede l'agente, mai oltre il limite del comando con un minuto di rete.
    cap(asked, command) {
      const top = Math.round(limitFor(command) / 1000) + 60;
      return Number.isFinite(asked) && asked > 0 ? Math.min(asked, top) : top;
    },
    start(callId, name, command) {
      const call = { callId, name, command, limitMs: limitFor(command), since: now(), killed: false, tell: false, timer: null };
      calls.set(callId, call);
      if (name === "bash") call.timer = setTimer(() => guard.killNow(callId, "limite di tempo"), call.limitMs);
    },
    // Il limite vero della chiamata e il comando: servono al messaggio all'agente.
    detail(callId) {
      const call = calls.get(callId);
      return call && { limitMs: call.limitMs, command: call.command };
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

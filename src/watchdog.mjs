// Sorveglianza deterministica degli agenti: nessun LLM, nessun I/O.
// Riceve osservazioni (stato del pane, ultima attività) e decide: niente, richiamo, riavvio, blocco.
// Chi esegue le azioni è il motore (daemon.mjs); qui c'è solo la decisione e la diagnosi.
import { toolTimeoutMs } from "./procs.mjs";

const env = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const DEFAULTS = {
  // Agente fermo con un incarico aperto: dopo quanto si interviene.
  idleMs: env("YANO_WATCH_IDLE_MS", 90_000),
  // Distanza minima tra due richiami.
  nudgeEveryMs: env("YANO_WATCH_NUDGE_EVERY_MS", 90_000),
  maxNudges: env("YANO_WATCH_MAX_NUDGES", 3),
  // "Lavora" ma da troppo tempo non scrive né chiama strumenti: è congelato.
  frozenMs: env("YANO_WATCH_FROZEN_MS", 20 * 60_000),
  maxRestarts: env("YANO_WATCH_MAX_RESTARTS", 2),
  // Dopo un riavvio l'agente ha il tempo di ripartire e riprendere l'incarico.
  restartGraceMs: env("YANO_WATCH_RESTART_GRACE_MS", 180_000),
  // Se dopo un richiamo lavora davvero per tanto, i richiami si azzerano.
  workedResetMs: env("YANO_WATCH_WORKED_RESET_MS", 180_000),
  // Se Herdr non sa dire lo stato, conta come fermo solo con attività vecchia di questo tempo.
  unknownStaleMs: env("YANO_WATCH_UNKNOWN_STALE_MS", 300_000),
  // Passo bloccato che nessuno riprende: nuovo avviso all'orchestratore ogni tanto, poi allarme.
  blockedRenotifyMs: env("YANO_WATCH_BLOCKED_RENOTIFY_MS", 10 * 60_000),
  maxRenotify: env("YANO_WATCH_MAX_RENOTIFY", 3),
  // Incarico troppo lungo anche se l'agente lavora: prima lo si sollecita a chiudere, poi si avvisa.
  hurryMs: env("YANO_WATCH_HURRY_MS", 30 * 60_000),
  overdueMs: env("YANO_WATCH_OVERDUE_MS", 60 * 60_000),
  // Comando appeso: dopo il limite dei comandi bash più un margine non c'è più niente da aspettare.
  toolStuckMs: env("YANO_WATCH_TOOL_STUCK_MS", toolTimeoutMs() + 120_000),
  // Dopo un unstick si aspetta che l'agente riparta, poi si riavvia.
  unstickGraceMs: env("YANO_WATCH_UNSTICK_GRACE_MS", 120_000),
  maxUnsticks: env("YANO_WATCH_MAX_UNSTICKS", 1),
  // Fornitore del modello giù (429, 402, 5xx): richiamare l'agente rimanda tutto il contesto e paga
  // token per niente. Si aspetta, poi un solo tentativo; dopo troppe attese si blocca il passo.
  providerWaitMs: env("YANO_WATCH_PROVIDER_WAIT_MS", 10 * 60_000),
  maxProviderWaits: env("YANO_WATCH_MAX_PROVIDER_WAITS", 3),
};

// Errori del fornitore, non dell'agente: limiti, credito, servizio a monte giù.
const PROVIDER_ERROR = /\b(429|402|500|502|503|504|529)\b|rate.?limit|too many requests|overloaded|quota|insufficient.?(credit|balance)|servizio a monte|upstream|retry failed after/i;
export const isProviderError = (text) => typeof text === "string" && PROVIDER_ERROR.test(text);

// Lo stato dell'agente: il battito dell'estensione conta più di quello che vede Herdr.
export function agentStatus(pane, beat, panesKnown) {
  if (pane?.agent_status === "blocked") return "blocked";
  if (beat && beat.busy === false) return "idle";
  if (!pane) return panesKnown ? "missing" : beat?.busy ? "working" : "unknown";
  if (beat?.busy || pane.agent_status === "working") return "working";
  return pane.agent_status === "idle" || pane.agent_status === "done" ? "idle" : "unknown";
}

export const hurryText = (assignmentId, minutes) =>
  `Questo incarico è aperto da ${minutes} minuti. Chiudilo adesso: finisci solo l'essenziale, dichiara in summary cosa non hai verificato e chiama yano_submit con assignmentId="${assignmentId}".`;

export const nudgeText = (assignmentId) =>
  `Continua. L'incarico ${assignmentId} è ancora aperto: se hai finito chiama yano_submit con assignmentId="${assignmentId}", altrimenti prosegui il lavoro. Non fermarti a parole: usa gli strumenti.`;

const mins = (ms) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);
const SAME_EVENT_MS = 1000;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export function createWatchdog({ now = Date.now, cfg = {} } = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const agents = new Map();
  const blocked = new Map();

  const fresh = (assignmentId, t) => ({
    assignmentId,
    since: t,
    lastActivity: t,
    lastHash: null,
    idleSince: null,
    workingSince: null,
    nudges: 0,
    totalNudges: 0,
    lastNudgeAt: null,
    restarts: 0,
    graceUntil: 0,
    unstuck: null,
    provider: null,
    last: { status: "unknown", kind: "ok", idleForMs: 0, action: "none", reason: "" },
  });

  const summary = (s) => `${plural(s.totalNudges, "reminder", "reminders")} and ${plural(s.restarts, "restart", "restarts")} without result`;

  function observe(key, o) {
    const t = now();
    let s = agents.get(key);
    if (!s || s.assignmentId !== o.assignmentId) {
      s = fresh(o.assignmentId, t);
      agents.set(key, s);
    }
    const hasActivity = Number.isFinite(o.activityAt) && o.activityAt > 0;
    if (hasActivity) s.lastActivity = Math.max(s.lastActivity, o.activityAt);
    else if (o.outputHash !== undefined && o.outputHash !== s.lastHash) s.lastActivity = t;
    s.lastHash = o.outputHash ?? s.lastHash;
    const activityAge = Math.max(0, t - s.lastActivity);

    const done = (action, kind, reason, idleForMs = 0) => {
      s.last = { status: o.status, kind, idleForMs, action, reason };
      return { action, kind, reason, idleForMs, nudges: s.nudges, restarts: s.restarts };
    };

    if (t < s.graceUntil) return done("none", "restarting", "agente appena riavviato, attendo che riprenda l'incarico");

    // Il pane non esiste più: niente da richiamare, serve un nuovo agente.
    if (o.status === "missing") {
      return s.restarts < c.maxRestarts ? restart(s, t, done, "il pane dell'agente è sparito")
        : done("block", "pane_missing", `il pane dell'agente è sparito (${summary(s)})`);
    }

    // Un comando appeso si toglie di mezzo prima di riavviare o di chiedere aiuto: non è l'agente a
    // essere fermo, è il comando. Vale solo se la sessione non ha prodotto nulla da quando è partito.
    const since = Number(o.toolSince) > 0 ? Number(o.toolSince) : 0;
    const stuckFor = since > 0 ? t - since : 0;
    // Il battito che annuncia il comando è lo stesso evento che lo fa partire: qualche ms di scarto è normale.
    const quiet = hasActivity && o.activityAt <= since + SAME_EVENT_MS;
    if (o.toolName === "bash" && stuckFor >= c.toolStuckMs && quiet) {
      const why = `comando bash appeso da ${mins(stuckFor)} senza attività nella sessione`;
      const u = s.unstuck?.since === since ? s.unstuck : { since, count: 0, at: 0 };
      if (u.count < c.maxUnsticks && (!u.at || t - u.at >= c.unstickGraceMs)) {
        u.count += 1;
        u.at = t;
        s.unstuck = u;
        return done("unstick", "stuck_tool", why, stuckFor);
      }
      if (u.at && t - u.at < c.unstickGraceMs) return done("none", "stuck_tool", `${why}: attendo che riparta`, stuckFor);
      return s.restarts < c.maxRestarts ? restart(s, t, done, `${why}: non ha reagito`, stuckFor)
        : done("block", "stuck_tool", `${why} (${summary(s)})`, stuckFor);
    }

    const working = o.status === "working";
    const unknownStale = o.status === "unknown" && activityAge >= c.unknownStaleMs;
    const idle = o.status === "idle" || unknownStale;
    const waitingInput = o.status === "blocked";

    if (working) {
      s.idleSince = null;
      s.workingSince ??= t;
      if (s.nudges > 0 && t - s.workingSince >= c.workedResetMs && s.lastActivity > (s.lastNudgeAt ?? 0)) s.nudges = 0;
      if (activityAge >= c.frozenMs) {
        const why = `shown as working but no activity for ${mins(activityAge)}`;
        return s.restarts < c.maxRestarts ? restart(s, t, done, why) : done("block", "frozen", `${why} (${summary(s)})`, activityAge);
      }
      return done("none", "ok", "", 0);
    }

    s.workingSince = null;
    if (!idle && !waitingInput) return done("none", "ok", "", 0);
    s.idleSince ??= t;
    // Con la data dell'ultima attività si sa da quanto è fermo davvero; altrimenti da quando lo vediamo fermo.
    const idleFor = hasActivity ? activityAge : t - s.idleSince;
    if (idleFor < c.idleMs) return done("none", "idle_short", "", idleFor);

    // Fermo per un errore del fornitore: niente richiami né riavvii (rimandano il contesto intero).
    // Si aspetta providerWaitMs, poi un solo "riprova"; dopo maxProviderWaits attese il passo si blocca.
    if (!waitingInput && isProviderError(o.error)) {
      const p = s.provider ?? (s.provider = { since: t, waits: 0, lastTry: t });
      if (t - p.lastTry < c.providerWaitMs) return done("none", "provider", `errore del fornitore: attendo (${o.error.slice(0, 120)})`, idleFor);
      if (p.waits >= c.maxProviderWaits) return done("block", "provider", `errore del fornitore da ${mins(t - p.since)}, ${p.waits} tentativi falliti: serve un altro modello (${o.error.slice(0, 160)})`, idleFor);
      p.waits += 1;
      p.lastTry = t;
      return done("retry", "provider", `errore del fornitore: nuovo tentativo ${p.waits}/${c.maxProviderWaits} dopo ${mins(c.providerWaitMs)}`, idleFor);
    }
    s.provider = null;

    if (waitingInput) {
      return done("block", "waiting_input", `l'agente è in attesa di input da ${mins(idleFor)}: serve una decisione, non un richiamo`, idleFor);
    }
    const reason = `idle with the assignment open for ${mins(idleFor)}`;
    if (s.nudges < c.maxNudges) {
      if (s.lastNudgeAt !== null && t - s.lastNudgeAt < c.nudgeEveryMs) return done("none", "idle", reason, idleFor);
      s.nudges += 1;
      s.totalNudges += 1;
      s.lastNudgeAt = t;
      return done("nudge", "idle", `${reason}: richiamo ${s.nudges}/${c.maxNudges}`, idleFor);
    }
    if (s.lastNudgeAt !== null && t - s.lastNudgeAt < c.nudgeEveryMs) return done("none", "idle", reason, idleFor);
    return s.restarts < c.maxRestarts ? restart(s, t, done, `${reason}, i richiami non bastano`, idleFor)
      : done("block", "stuck", `${reason} (${summary(s)})`, idleFor);
  }

  function restart(s, t, done, why, idleFor = 0) {
    s.restarts += 1;
    s.graceUntil = t + c.restartGraceMs;
    s.idleSince = null;
    s.workingSince = null;
    s.lastActivity = t;
    return done("restart", "restart", `${why}: riavvio ${s.restarts}/${c.maxRestarts}`, idleFor);
  }

  // Passo bloccato in attesa di qualcuno: ogni tanto si risolleva l'orchestratore, alla fine si avvisa l'utente.
  function observeBlocked(key) {
    const t = now();
    let b = blocked.get(key);
    if (!b) {
      b = { lastAt: t, renotifies: 0, alerted: false };
      blocked.set(key, b);
      return "none";
    }
    if (b.alerted || t - b.lastAt < c.blockedRenotifyMs) return "none";
    b.lastAt = t;
    if (b.renotifies < c.maxRenotify) {
      b.renotifies += 1;
      return "renotify";
    }
    b.alerted = true;
    return "alert";
  }

  const forget = (key) => (agents.delete(key), blocked.delete(key));
  function sweep(agentKeys, blockedKeys = new Set()) {
    for (const k of [...agents.keys()]) if (!agentKeys.has(k)) agents.delete(k);
    for (const k of [...blocked.keys()]) if (!blockedKeys.has(k)) blocked.delete(k);
  }
  const snapshot = () => Object.fromEntries([...agents].map(([k, s]) => [k, { assignmentId: s.assignmentId, nudges: s.nudges, restarts: s.restarts, ...s.last }]));

  return { observe, observeBlocked, forget, sweep, snapshot, cfg: c };
}

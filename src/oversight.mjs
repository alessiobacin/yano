// Controllo per responsabilità, come in un'azienda: ogni incarico ha una stima, il manager controlla
// il proprio gruppo allo scadere della stima + un margine, l'orchestratore controlla solo i task
// (cioè i manager). Solo calcolo: nessun LLM, nessun effetto fuori dai dati che riceve.
const num = (name, def) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
};

// Quanto si aspetta oltre la stima prima di chiedere conto.
export const marginMs = () => num("YANO_OVERSIGHT_MARGIN_MS", 10 * 60_000);
// Quanto tempo ha l'agente per rispondere a "a che punto sei?".
export const answerMs = () => num("YANO_OVERSIGHT_ANSWER_MS", 5 * 60_000);
// Ogni quanto si riavvisa l'orchestratore dello stesso task in ritardo.
export const taskRenotifyMs = () => num("YANO_OVERSIGHT_TASK_RENOTIFY_MS", 60 * 60_000);

const DEFAULT_STEP_MIN = 15;

/** Stima di un passo: il limite del playbook, salvo che l'agente la corregga con yano_progress. */
export const stepEstimateMin = (playbook, stepId) => {
  const s = (playbook?.steps ?? []).find((x) => x.id === stepId);
  return Number.isFinite(s?.limitMin) && s.limitMin > 0 ? s.limitMin : DEFAULT_STEP_MIN;
};

/** Stima di un task: taskLimitMin del playbook, o metà della somma dei passi. */
export const taskEstimateMin = (playbook) => {
  const sum = (playbook?.steps ?? []).reduce((n, s) => n + (Number.isFinite(s.limitMin) ? s.limitMin : 0), 0);
  const limit = Number.isFinite(playbook?.taskLimitMin) ? playbook.taskLimitMin : 0;
  return Math.max(limit, Math.round(sum / 2)) || 60;
};

/** Quando l'incarico dovrebbe essere finito: l'ultima previsione dell'agente, altrimenti la stima. */
export const assignmentDue = (a) => {
  if (a?.progress && Number.isFinite(a.progress.at) && Number.isFinite(a.progress.remainingMin)) return a.progress.at + a.progress.remainingMin * 60_000;
  return (a?.since ?? 0) + (a?.estimateMin ?? DEFAULT_STEP_MIN) * 60_000;
};

/**
 * Il controllo del manager su un incarico. Azioni:
 * - none: niente da fare;
 * - ask: stima + margine passati senza consegna, chiedere "a che punto sei?";
 * - answered: ha risposto e ora i conti tornano;
 * - stalled: ha risposto con la stessa percentuale di prima, il lavoro non avanza;
 * - silent: non ha risposto entro `answerMs`.
 */
export function checkAssignment(a, now = Date.now(), { margin = marginMs(), answer = answerMs() } = {}) {
  if (!Number.isFinite(a?.since)) return { action: "none" };
  const limit = assignmentDue(a) + margin;
  if (a.askedAt) {
    if (a.progress && a.progress.at >= a.askedAt) {
      if (a.askedPercent != null && a.progress.percent <= a.askedPercent) return { action: "stalled", reason: `avanzamento fermo al ${a.progress.percent}% dopo due richieste` };
      return now > limit ? { action: "ask", overdueMin: Math.round((now - assignmentDue(a)) / 60_000) } : { action: "answered" };
    }
    return now - a.askedAt >= answer ? { action: "silent", reason: `nessuna risposta alla richiesta di avanzamento entro ${Math.round(answer / 60_000)} min` } : { action: "none" };
  }
  return now > limit ? { action: "ask", overdueMin: Math.round((now - assignmentDue(a)) / 60_000) } : { action: "none" };
}

/** Il controllo dell'orchestratore su un task: solo il task intero, mai i singoli agenti. */
export function checkTask(task, now = Date.now(), { margin = marginMs(), renotify = taskRenotifyMs() } = {}) {
  if (task?.status !== "running" || task.paused) return { action: "none" };
  if (Object.values(task.steps ?? {}).some((s) => s?.status === "blocked")) return { action: "none" };
  // Tempo di lavoro vero (accumulato dalla guardia), non l'età del task: un task fermo giorni non è "in ritardo".
  const active = Number(task.activeMs ?? 0);
  const est = task.estimateMin ?? taskEstimateMin(task.playbook);
  if (active <= est * 60_000 + margin) return { action: "none" };
  if (task.overdueNotifiedAt && now - task.overdueNotifiedAt < renotify) return { action: "none" };
  return { action: "overdue", overdueMin: Math.round((active - est * 60_000) / 60_000), estimateMin: est };
}

/** Riga di stato di un task per l'avviso all'orchestratore: i passi e la previsione di chi lavora. */
export function taskSummary(task) {
  const steps = Object.entries(task.steps ?? {}).map(([id, s]) => `${id}:${s.status}`).join(" ");
  const live = Object.values(task.assignments ?? {})
    .map((a) => `${a.role} sul passo ${a.step}${a.progress ? ` ${a.progress.percent}%, mancano ${a.progress.remainingMin} min` : ""}`)
    .join("; ");
  return `${steps}${live ? ` | al lavoro: ${live}` : ""}`;
}

/** Elenco compatto dei task vivi per l'orchestratore: una riga ciascuno, niente diario né consumi. */
export function liveSummary(tasks) {
  const finished = new Set(["done", "cancelled", "closed", "merged", "failed"]);
  const live = tasks.filter((t) => !finished.has(t.status));
  return {
    conclusi: tasks.length - live.length,
    vivi: live.map((t) => {
      const blocked = Object.entries(t.steps ?? {}).filter(([, s]) => s?.status === "blocked");
      return {
        id: t.id, titolo: String(t.title ?? "").slice(0, 70), stato: t.status, ...(t.paused ? { inPausa: true } : {}),
        passi: Object.entries(t.steps ?? {}).map(([id, s]) => `${id}:${s?.status}`).join(" "),
        ...(blocked.length ? { bloccato: blocked.map(([id, s]) => `${id}: ${String(s.reason ?? s.blockedReason ?? s.feedback?.at?.(-1) ?? "").replace(/\s+/g, " ").slice(0, 160)}`) } : {}),
      };
    }),
    nota: "elenco compatto: per un solo task usa yano_status con taskId",
  };
}

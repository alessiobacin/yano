// Richieste di autorizzazione di un task (comandi che possono far perdere dati). Funzioni pure sul task.
// Una richiesta ferma solo il comando che la chiede, mai il task; ha un numero (r1, r2…), più richieste possono
// stare aperte insieme, e si chiude da sola quando il passo che l'ha fatta è consegnato o il task è finito.
// `task.pending` resta la prima in attesa (CLI, pagina e Telegram la leggono lì); le altre stanno in `task.requests`.

export const MAX_REQUESTS = 5;
const FINISHED = new Set(["done", "cancelled", "review_pending", "release_pending"]);

/** Un comando da autorizzare: non ferma il task. Credenziali, proposte, rilasci e scansioni invece sì. */
export const isCommand = (p) => !!p && (!p.kind || p.kind === "command") && !!(p.label || p.command);

export const openRequests = (task) => [task.pending, ...(task.requests ?? [])].filter(isCommand);

const same = (r, server, command) => (r.server ?? null) === (server ?? null) && r.command === command;
const note = (task, entry) => (task.history ??= []).push({ at: new Date().toISOString(), ...entry });

/** Apre una richiesta, o ritrova quella identica già aperta. */
export function openRequest(task, { label, server, command, why, role }) {
  const all = openRequests(task);
  const found = all.find((r) => same(r, server, command));
  if (found) return { request: found, opened: false };
  if (all.length >= MAX_REQUESTS) return { error: `${all.length} requests are already waiting: find another way or deliver what you have` };
  task.requestSeq = (task.requestSeq ?? 0) + 1;
  const request = { kind: "command", id: `r${task.requestSeq}`, label, server, command, why, role, step: task.assignments?.[role]?.step, at: new Date().toISOString() };
  if (task.pending) (task.requests ??= []).push(request);
  else task.pending = request;
  return { request, opened: true };
}

/** Un'attesa che ferma il passo (credenziali, proposta…) prende il posto: il comando in attesa si mette in coda. */
export function parkCommand(task) {
  if (!isCommand(task.pending)) return;
  (task.requests ??= []).unshift(task.pending);
  delete task.pending;
}

/** Toglie le richieste che non servono più. Ritorna quelle tolte. */
export function expireRequests(task, match, why) {
  const gone = openRequests(task).filter(match);
  if (!gone.length) return [];
  if (gone.includes(task.pending)) delete task.pending;
  task.requests = (task.requests ?? []).filter((r) => !gone.includes(r));
  if (!task.requests.length) delete task.requests;
  // Chi sta per rispondere «sì» pensa a questa: da qui senza numero non si autorizza più niente (takeRequest).
  task.requestExpired = true;
  for (const r of gone) note(task, { type: "request_expired", step: r.step, role: r.role, text: `Request ${r.id ?? ""} closed without an answer (${why}): ${r.label}` });
  return gone;
}

/** Tiene in ordine le richieste: un task finito non ne ha, e la prima della coda sale al posto libero. */
export function settleRequests(task) {
  if (FINISHED.has(task.status)) return { expired: expireRequests(task, () => true, `task ${task.status}`), promoted: null };
  let promoted = null;
  if (!task.pending && task.requests?.length) {
    promoted = task.requests.shift();
    task.pending = promoted;
  }
  if (task.requests && !task.requests.length) delete task.requests;
  return { expired: [], promoted };
}

/**
 * La richiesta a cui si risponde. Senza numero vale solo se non c'è dubbio: con più richieste aperte, o se una si è
 * chiusa mentre la si leggeva, un «sì» potrebbe autorizzare un comando diverso da quello visto.
 */
export function takeRequest(task, id) {
  const open = openRequests(task);
  const list = open.map((r) => `${r.id ?? "-"}: ${r.label}`).join("\n");
  let request;
  if (id) {
    request = open.find((r) => r.id === id);
    if (!request) return { error: `request ${id} of ${task.id} is no longer open${list ? `. Open:\n${list}` : ""}` };
  } else {
    if (!open.length) return { error: `task ${task.id} has nothing to authorize` };
    if (open.length > 1 || (task.requestExpired && open[0].id)) return { error: `say which request: yano approve ${task.id} <number>\n${list}` };
    request = open[0];
  }
  if (task.pending === request) delete task.pending;
  else task.requests = task.requests.filter((r) => r !== request);
  if (!openRequests(task).length) delete task.requestExpired;
  return { request };
}

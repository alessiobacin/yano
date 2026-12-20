// Supervisione deterministica: cosa sta succedendo, chi è bloccato e perché, senza chiamare nessun modello.
// Tre livelli (agente → task → team) e una riga per l'orchestratore. Funzioni pure: leggono i task già in memoria
// o `~/.yano/tasks/*.json`. Le riparazioni di infrastruttura le fa il motore (daemon.mjs) con queste classificazioni.
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson } from "./config.mjs";

// Cause di blocco. `infra`: è un problema della piattaforma, non del lavoro: non è un compito per un task né per l'orchestratore.
// `repair`: l'id della riparazione automatica che il motore sa fare.
export const CAUSES = {
  permessi: { label: "permessi sui file", infra: true, repair: "permessi" },
  immagine: { label: "immagine del container mancante", infra: true, repair: "immagine" },
  duplicati: { label: "copie duplicate di un agente", infra: true, repair: "duplicati" },
  collegamento: { label: "agente non collegato", infra: false, repair: null },
  provider: { label: "fornitore del modello", infra: false, repair: null },
  test: { label: "test o consegna rifiutata", infra: false, repair: null },
  dipendenza: { label: "dipendenze (npm)", infra: false, repair: null },
  consumo: { label: "tetto di consumo", infra: false, repair: null },
  limiti: { label: "limiti configurati", infra: false, repair: null },
  indipendenza: { label: "controllo di indipendenza", infra: false, repair: null },
  sovrapposizione: { label: "sovrapposizione con un altro task", infra: false, repair: null },
  domanda: { label: "domanda all'utente", infra: false, repair: null },
  sconosciuta: { label: "causa non riconosciuta", infra: false, repair: null },
};

// L'ordine conta: la prima regola che combacia vince (i permessi prima delle dipendenze: `npm ci` fallito per EACCES è un problema di permessi).
const RULES = [
  ["immagine", /pull access denied|unable to find image|repository does not exist|immagine .{0,40}mancante/i],
  ["permessi", /\bEACCES\b|permission denied|non scrivibile|scrivibile dall'uid|COMMIT_EDITMSG|operation not permitted|gruppo (agents|2000)|gid=?0\b/i],
  ["duplicati", /copie? (vive|duplicat)|due copie|doppion|rubar\w* il collegamento|session taken over|presenza.{0,20}salta/i],
  ["collegamento", /non si collega|MCP connection closed|pane .{0,20}sparito|agente non collegato/i],
  ["provider", /\b(402|429|503)\b|quota|usage limit|rate limit|GoUsageLimit|free_quota|overloaded|api_error|fornitore/i],
  ["consumo", /tetto di consumo|compattazion/i],
  ["test", /test (falliti|failed)|prova non conforme|consegna rifiutata|suite (rossa|fallita)|\bnpm test\b/i],
  ["dipendenza", /\bnpm (ci|install|err)\b|node_modules|cannot find module|ERR_MODULE_NOT_FOUND/i],
  ["sovrapposizione", /sovrapposizione/i],
  ["indipendenza", /indipendenza|stessa famiglia|independen/i],
];

/** Classifica un blocco dal testo del motivo e dal `blockedBy` del passo. Mai un'eccezione. */
export function classify(reason, blockedBy = null) {
  const text = String(reason ?? "");
  const kind = blockedBy?.kind;
  let cause = null;
  if (kind === "limits") cause = "limiti";
  else if (kind === "cap") cause = "consumo";
  else if (kind === "independence") cause = "indipendenza";
  else for (const [id, re] of RULES) if (re.test(text)) { cause = id; break; }
  cause ??= "sconosciuta";
  return { cause, ...CAUSES[cause] };
}

const CLOSED = new Set(["done", "cancelled", "review_pending"]);
const minutesSince = (iso, now) => {
  const t = Date.parse(iso ?? "");
  return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 60_000)) : null;
};
const lastEntry = (task, id) => (task.history ?? []).findLast((h) => h.step === id);

/** Una riga per task: passi, blocchi classificati, chi ha la parola. */
export function taskRow(task, now = Date.now()) {
  const steps = Object.fromEntries(Object.entries(task.steps ?? {}).map(([id, s]) => [id, s?.status ?? "?"]));
  const blocked = Object.entries(task.steps ?? {})
    .filter(([, s]) => s?.status === "blocked")
    .map(([id, s]) => {
      const c = classify(s.blockReason, s.blockedBy);
      return { step: id, cause: c.cause, label: c.label, infra: c.infra, repair: c.repair, reason: String(s.blockReason ?? "").slice(0, 200), minutes: minutesSince(lastEntry(task, id)?.at, now) };
    });
  const working = Object.values(task.assignments ?? {}).map((a) => a.role);
  const idle = task.status === "running" && !task.paused && !task.pending && !task.engineBusy && !working.length && !blocked.length;
  return {
    id: task.id, title: task.title, team: task.team ?? "dev", status: task.status, steps, blocked, working,
    paused: task.paused ? { by: task.paused.by, reason: task.paused.reason } : null,
    waitingUser: task.pending ? { kind: task.pending.kind, minutes: minutesSince(task.pending.at, now) } : null,
    idleMinutes: idle && task.idleSince ? Math.round((now - task.idleSince) / 60_000) : null,
  };
}

/** Anomalie: ciò che richiede attenzione. Un task che lavora o è in pausa per sovrapposizione non è un'anomalia. */
export function anomaliesOf(row) {
  const out = [];
  for (const b of row.blocked) out.push({ key: `${row.id}.${b.step}.${b.cause}`, task: row.id, step: b.step, cause: b.cause, infra: b.infra, repair: b.repair, minutes: b.minutes, text: `${row.id}.${b.step}: ${b.label}${b.minutes != null ? ` da ${b.minutes} min` : ""}` });
  if (row.waitingUser && (row.waitingUser.minutes ?? 0) >= 60) out.push({ key: `${row.id}.attesa`, task: row.id, cause: "domanda", infra: false, repair: null, minutes: row.waitingUser.minutes, text: `${row.id}: aspetta l'utente da ${row.waitingUser.minutes} min` });
  if (row.idleMinutes != null && row.idleMinutes >= 10) out.push({ key: `${row.id}.fermo`, task: row.id, cause: "sconosciuta", infra: false, repair: null, minutes: row.idleMinutes, text: `${row.id}: fermo senza nessuno al lavoro da ${row.idleMinutes} min` });
  return out;
}

/** Il registro a tre livelli. `tasks`: i task (in memoria o letti da disco). */
export function digest(tasks, { now = Date.now() } = {}) {
  const rows = [...tasks].filter((t) => t && !CLOSED.has(t.status)).map((t) => taskRow(t, now));
  const teams = {};
  for (const r of rows) {
    const t = (teams[r.team] ??= { running: 0, blocked: 0, waitingUser: 0, paused: 0, tasks: [] });
    t.running += 1;
    if (r.blocked.length) t.blocked += 1;
    if (r.waitingUser) t.waitingUser += 1;
    if (r.paused) t.paused += 1;
    t.tasks.push(r);
  }
  const anomalies = rows.flatMap(anomaliesOf);
  return {
    at: new Date(now).toISOString(),
    totals: { running: rows.length, blocked: rows.filter((r) => r.blocked.length).length, waitingUser: rows.filter((r) => r.waitingUser).length, paused: rows.filter((r) => r.paused).length },
    teams, anomalies,
    quiet: anomalies.length === 0,
    line: lineOf(rows, anomalies),
  };
}

function lineOf(rows, anomalies) {
  if (!rows.length) return "nessun task aperto";
  const head = `${rows.length} task aperti, ${rows.filter((r) => r.working.length).length} al lavoro, ${rows.filter((r) => r.paused).length} in pausa`;
  if (!anomalies.length) return `${head}: nessuna anomalia`;
  return `${head}; anomalie: ${anomalies.map((a) => a.text).join("; ")}`;
}

/** Solo ciò che dura da più di un giro: le chiavi viste nel giro precedente e ancora presenti. */
export const persistent = (anomalies, previousKeys) => anomalies.filter((a) => previousKeys.has(a.key));

/** Chi deve saperlo: le anomalie di infrastruttura riparabili non salgono mai all'orchestratore. */
export const forOrchestrator = (anomalies, { repairsLeft = () => 0 } = {}) => anomalies.filter((a) => !(a.infra && a.repair && repairsLeft(a) > 0));

/** Copie duplicate: da `pid agente avvio` (una riga per processo pi-bolt) restano le più recenti, le altre sono da fermare. */
export function duplicatePids(procs) {
  const by = new Map();
  for (const p of procs) {
    if (!p.agent) continue;
    (by.get(p.agent) ?? by.set(p.agent, []).get(p.agent)).push(p);
  }
  const stop = [];
  for (const list of by.values()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => Number(b.start) - Number(a.start));
    stop.push(...sorted.slice(1));
  }
  return stop;
}

/** Guardia sulla creazione di task: l'orchestratore non apre task per una causa di infrastruttura, né doppioni. */
export function createGuard({ title = "", description = "", requestedBy = "orchestratore", replaces = null }, openTasks, anomalies = []) {
  if (requestedBy !== "orchestratore" || replaces) return null;
  const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9àèéìòù ]+/g, " ").replace(/\s+/g, " ").trim();
  const same = openTasks.find((t) => !CLOSED.has(t.status) && norm(t.title) === norm(title));
  if (same) return `esiste già ${same.id} con lo stesso titolo: non creo un doppione`;
  const c = classify(`${title} ${description}`);
  if (c.infra && anomalies.some((a) => a.infra && a.cause === c.cause)) return `causa di infrastruttura (${c.label}): la ripara il motore da solo, non serve un task`;
  return null;
}

/** Lettura da disco (CLI): i task sono file JSON. */
export function loadTasks(dir = path.join(HOME, "tasks")) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => /^t\d+\.json$/.test(f)); } catch { return out; }
  for (const f of names) { try { out.push(readJson(path.join(dir, f))); } catch { /* file in scrittura */ } }
  return out;
}

export const FILE = () => path.join(HOME, "supervision.json");

export function render(d) {
  const lines = [`Situazione al ${d.at}`, d.line, ""];
  for (const [team, t] of Object.entries(d.teams)) {
    lines.push(`${team}: ${t.running} task, ${t.blocked} bloccati, ${t.paused} in pausa, ${t.waitingUser} in attesa dell'utente`);
    for (const r of t.tasks) {
      const states = Object.entries(r.steps).map(([k, v]) => `${k}:${v}`).join(" ");
      const extra = [r.paused ? `in pausa (${r.paused.reason} con ${r.paused.by})` : null, r.blocked.length ? `bloccato: ${r.blocked.map((b) => `${b.step} (${b.label})`).join(", ")}` : null, r.working.length ? `al lavoro: ${r.working.join(", ")}` : null].filter(Boolean).join(" · ");
      lines.push(`  ${r.id} ${String(r.title ?? "").slice(0, 50)} — ${states}${extra ? ` — ${extra}` : ""}`);
    }
  }
  return lines.join("\n");
}

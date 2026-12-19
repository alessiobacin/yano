// Cosa aspetta l'utente: una sola forma per CLI, Telegram e pagina (contratto t66, B).
// Funzioni pure: leggono `~/.yano/tasks/*.json` e `queue.json`, non parlano col motore.
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson } from "./config.mjs";
import { redact as diaryRedact } from "./diary.mjs";
import { addUsage, emptyUsage, managerUse } from "./usage.mjs";

const ORDER = ["review", "approval", "overlap", "scan", "credentials", "question", "blocked", "queue"];
const CLOSED = new Set(["review_pending", "done", "cancelled"]);
export const KIND_LABEL = {
  approval: "autorizzazione",
  credentials: "credenziali",
  scan: "scansione",
  question: "domanda",
  blocked: "bloccato",
  review: "verifica",
  queue: "coda",
  overlap: "sovrapposizione",
};

/** L'ultima voce di history per un passo, di qualunque tipo: un tipo nuovo non fa sparire un'attesa. */
export const lastStepEntry = (task, id) => (task.history ?? []).findLast((h) => h.step === id);

const projectOf = (value) => (value ? path.basename(value) : null);

// Il passo indicato da `task.pending` non si elenca due volte; gli altri passi bloccati sì.
function pendingOf(task) {
  const p = task.pending;
  if (!p) return null;
  const id = task.id;
  const base = { task: id, title: task.title, project: projectOf(task.root ?? task.worktree), since: p.at ?? lastStepEntry(task, p.step)?.at ?? null };
  if (p.kind === "command") return { ...base, kind: "approval", why: p.label ?? null, commands: [`yano approve ${id}`, `yano approve ${id} --no`] };
  if (p.kind === "scan") return { ...base, kind: "scan", why: p.label ?? null, commands: [`yano approve ${id}`, `yano approve ${id} --no`] };
  if (p.kind === "credentials") return { ...base, kind: "credentials", why: p.label ?? null, commands: [...(p.commands ?? [])] };
  if (p.kind === "overlap") return { ...base, kind: "overlap", why: p.label ?? null, commands: [`yano approve ${id}`, `yano approve ${id} --no`] };
  return null;
}

/** Tutto ciò che un task chiede all'utente (contratto t66, B). */
export function waitingOf(task) {
  const out = [];
  const pending = pendingOf(task);
  if (pending) out.push(pending);
  const handled = task.pending?.step;
  // Solo un task in corso (o in pausa) ha passi bloccati da riprendere.
  if (task.status === "running" || task.status === "paused") {
    for (const d of task.playbook?.steps ?? []) {
      const step = task.steps?.[d.id];
      if (step?.status !== "blocked" || d.id === handled) continue;
      const last = lastStepEntry(task, d.id);
      const question = last?.type === "question";
      out.push({
        kind: question ? "question" : "blocked",
        task: task.id,
        title: task.title,
        project: projectOf(task.root ?? task.worktree),
        since: last?.at ?? null,
        why: step.blockReason ?? last?.text ?? null,
        commands: [question ? `yano retry ${task.id} "<risposta>"` : `yano retry ${task.id} "<indicazione>"`],
      });
    }
  }
  if (task.status === "review_pending") {
    out.push({
      kind: "review",
      task: task.id,
      title: task.title,
      project: projectOf(task.root ?? task.worktree),
      since: task.review?.since ?? null,
      why: task.review?.dueAt ?? null,
      commands: [`yano ok ${task.id}`, `yano no ${task.id} "<cosa cambiare>"`],
    });
  }
  return out;
}

/** Una voce di coda che trattiene il lavoro per l'utente. */
export function waitingOfQueue(item) {
  const mine = item.status === "waiting_user" || item.needsUser === true;
  if (!mine) return null;
  return {
    kind: "queue",
    task: item.taskId ?? null,
    queue: item.id,
    title: item.title,
    project: projectOf(item.project),
    since: item.createdAt ?? null,
    why: item.reason ?? "aspetta te",
    commands: [`yano queue start ${item.id}`],
  };
}

const sortWaiting = (list) => [...list].sort((a, b) =>
  kindRank(a.kind) - kindRank(b.kind) || String(a.since ?? "").localeCompare(String(b.since ?? "")));

// Un kind futuro sconosciuto va in fondo, non primo: -1 lo metterebbe davanti a tutto.
export const kindRank = (kind) => {
  const i = ORDER.indexOf(kind);
  return i < 0 ? ORDER.length : i;
};

const sumUsage = (task) => Object.values(task.steps ?? {}).reduce((acc, s) => addUsage(acc, s.usage), emptyUsage());

const durationOf = (task, generatedAt) => {
  const start = Date.parse(task.createdAt ?? "");
  const end = CLOSED.has(task.status) ? Date.parse((task.history ?? []).at(-1)?.at ?? "") : Date.parse(generatedAt);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
};

/** Legge i file e costruisce la forma E: è l'unico punto in cui si redige. */
export function collect({ home = HOME, redact = diaryRedact } = {}) {
  const generatedAt = new Date().toISOString();
  const clean = (value) => (value == null ? null : redact(String(value)));
  const cleanWaiting = (w) => ({ ...w, title: clean(w.title), project: clean(w.project), why: clean(w.why), commands: (w.commands ?? []).map(clean) });

  const tasksDir = path.join(home, "tasks");
  let skipped = 0;
  const tasks = [];
  const waiting = [];
  const files = fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir).filter((f) => f.endsWith(".json")) : [];
  for (const f of files) {
    let task;
    try {
      task = readJson(path.join(tasksDir, f));
    } catch {
      skipped += 1;
      continue;
    }
    const own = waitingOf(task).map(cleanWaiting);
    waiting.push(...own);
    const manager = managerUse(task);
    tasks.push({
      id: task.id,
      title: clean(task.title),
      team: task.team ?? null,
      project: clean(projectOf(task.root ?? task.worktree)),
      status: task.status,
      since: task.createdAt ?? null,
      durationMs: durationOf(task, generatedAt),
      steps: (task.playbook?.steps ?? []).map((d) => ({ id: d.id, status: task.steps?.[d.id]?.status ?? null, round: task.steps?.[d.id]?.round ?? 0 })),
      usage: sumUsage(task),
      manager: { role: manager.role, calls: manager.calls },
      waiting: own,
    });
  }

  const queueFile = path.join(home, "queue.json");
  let rawQueue = { max: null, blocked: null, items: [] };
  if (fs.existsSync(queueFile)) {
    try {
      rawQueue = readJson(queueFile);
    } catch {}
  }
  const items = (rawQueue.items ?? []).map((i) => ({
    id: i.id,
    title: clean(i.title),
    status: i.status ?? null,
    reason: clean(i.reason ?? null),
    project: clean(projectOf(i.project)),
  }));
  for (const i of rawQueue.items ?? []) {
    const w = waitingOfQueue(i);
    if (w) waiting.push(cleanWaiting(w));
  }
  const queue = {
    max: rawQueue.max ?? null,
    blocked: rawQueue.blocked ? { at: rawQueue.blocked.at ?? null, reason: clean(rawQueue.blocked.reason) } : null,
    items,
  };

  const totals = {
    tasks: tasks.length,
    running: tasks.filter((t) => t.status === "running").length,
    waiting: waiting.length,
    usage: tasks.reduce((acc, t) => addUsage(acc, t.usage), emptyUsage()),
    skipped,
  };
  return { version: 1, generatedAt, tasks, queue, waiting: sortWaiting(waiting), totals };
}

const EMPTY = "niente in attesa: tutto va avanti da solo";

/** Righe per il terminale: id, tipo, titolo · progetto · motivo, poi il comando. */
export function lines(waiting) {
  if (!waiting.length) return [EMPTY];
  return waiting.map((w) => {
    const id = String(w.task ?? w.queue ?? "-").padEnd(4);
    const mid = [w.title, w.project, w.why].filter((x) => x != null && x !== "").join(" · ");
    return `${id} ${KIND_LABEL[w.kind].padEnd(14)} ${mid}  → ${w.commands[0]}`;
  });
}

export const telegramText = (waiting) => lines(waiting).join("\n");

export const json = (waiting, generatedAt = new Date().toISOString()) => ({ version: 1, generatedAt, waiting, count: waiting.length });

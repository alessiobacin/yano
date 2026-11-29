// Coda automatica dei task: stato su file e regole pure, nessun MQTT.
// `~/.yano/queue.json` è la verità sulla coda; `task.json` la conferma (vedi contratto v12).
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson, writeJson, loadTeam } from "./config.mjs";

export const QUEUE_FILE = path.join(HOME, "queue.json");
export const DEFAULT_MAX = 2;
export const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const numId = (id) => Number(String(id).replace(/^q/, ""));
const byId = (a, b) => numId(a.id) - numId(b.id);

export const empty = () => ({ version: 1, max: DEFAULT_MAX, items: [] });

export function load() {
  if (!fs.existsSync(QUEUE_FILE)) return empty();
  const state = readJson(QUEUE_FILE);
  return { ...empty(), ...state, items: state.items ?? [] };
}

// Contiene percorsi e brief, mai segreti: comunque leggibile solo da te.
export function save(state) {
  writeJson(QUEUE_FILE, state);
  fs.chmodSync(QUEUE_FILE, 0o600);
}

export function add(state, { project, title, description, brief, team: teamName = "dev", playbook: wanted, design = null, images = [], after = [], needsUser = false, parallel = false }) {
  // Un errore qui non deve lasciare niente su file: si valida tutto prima di toccare lo stato.
  if (!project) throw new Error("serve il percorso assoluto del progetto");
  if (project === "-") throw new Error(`la coda vuole il percorso del progetto (non "-")`);
  if (!path.isAbsolute(project)) throw new Error("serve il percorso assoluto del progetto");
  if (!fs.existsSync(project)) throw new Error(`progetto non trovato: ${project}`);
  if (!title?.trim()) throw new Error("serve un titolo");
  let team;
  try {
    team = loadTeam(teamName);
  } catch {
    throw new Error(`team sconosciuto: ${teamName}`);
  }
  const available = team.playbooks ?? [team.playbook];
  if (wanted && !available.includes(wanted)) throw new Error(`il team ${teamName} non ha il playbook ${wanted} (${available.join(", ")})`);
  for (const id of after) if (!state.items.some((i) => i.id === id)) throw new Error(`dopo sconosciuto: ${id}`);
  for (const f of images) if (!IMAGE.test(f) || !fs.existsSync(f)) throw new Error(`immagine non trovata o di tipo non supportato: ${f}`);
  const id = `q${Math.max(0, ...state.items.map((i) => numId(i.id))) + 1}`;
  const item = {
    id,
    project,
    title: title.trim(),
    brief: description ?? brief ?? "",
    team: teamName,
    playbook: wanted ?? team.playbook,
    design,
    images,
    after,
    needsUser: !!needsUser,
    parallel: !!parallel,
    createdAt: new Date().toISOString(),
    status: "pending",
    taskId: null,
    reason: null,
    notified: false,
  };
  state.items.push(item);
  return item;
}

// Solo una voce senza task vivo si toglie: chiuso o unito il task, la voce non serve più.
export function remove(state, id) {
  const item = state.items.find((i) => i.id === id);
  if (!item) throw new Error(`voce sconosciuta: ${id}`);
  if (item.status === "starting" || item.status === "started") throw new Error(`la voce ${id} ha già un task (${item.taskId}): chiudilo con "yano close ${item.taskId}"`);
  state.items = state.items.filter((i) => i.id !== id);
  return id;
}

// L'utente rilascia una voce che aspetta lui (anche appena aggiunta: lo stato lo dice il flag).
export function release(state, id) {
  const item = state.items.find((i) => i.id === id);
  if (!item) throw new Error(`voce sconosciuta: ${id}`);
  if (!item.needsUser && item.status !== "waiting_user") throw new Error(`la voce ${id} non aspetta l'utente`);
  item.needsUser = false;
  refresh(state);
  return item;
}

export function setMax(state, value) {
  if (value !== undefined) {
    if (!Number.isInteger(value) || value < 1 || value > 8) throw new Error("massimo non valido: serve un intero tra 1 e 8");
    state.max = value;
  }
  return state.max ?? DEFAULT_MAX;
}

// Dipendenze e attesa dell'utente: gli stati si ricalcolano da soli a ogni giro.
// Più passate perché una voce ferma deve fermare anche chi aspettava lei.
const MOVING = new Set(["pending", "waiting_after", "waiting_user"]);
export function refresh(state) {
  let changed = false;
  for (let pass = 0; pass <= state.items.length; pass++) {
    const done = new Set(state.items.filter((i) => i.status === "done").map((i) => i.id));
    const stopped = new Set(state.items.filter((i) => i.status === "stopped").map((i) => i.id));
    const known = new Set(state.items.map((i) => i.id));
    let moved = false;
    for (const item of state.items) {
      if (!MOVING.has(item.status)) continue;
      const gone = item.after.filter((d) => !known.has(d) || stopped.has(d));
      const waiting = item.after.filter((d) => !done.has(d));
      const [status, reason] = gone.length
        ? ["stopped", `dopo fermato o rimosso: ${gone.join(", ")}`]
        : waiting.length
          ? ["waiting_after", `dopo ${waiting.join(", ")}`]
          : item.needsUser
            ? ["waiting_user", `aspetta te: yano queue start ${item.id}`]
            : ["pending", null];
      if (item.status !== status || item.reason !== reason) {
        item.status = status;
        item.reason = reason;
        changed = moved = true;
      }
    }
    if (!moved) break;
  }
  return changed;
}

// Quali voci partono adesso: ordine di id, posti liberi, un task per progetto salvo `parallel`.
export function pick(state, occupants = []) {
  const busy = [...occupants];
  const picked = [];
  for (const item of [...state.items].sort(byId)) {
    if (item.status !== "pending") continue;
    if (busy.length >= (state.max ?? DEFAULT_MAX)) break;
    if (!item.parallel && busy.some((o) => o.root === item.project)) continue;
    busy.push({ root: item.project });
    picked.push(item);
  }
  return picked;
}

// Perché un task in corso non tiene il posto: un passo bloccato o una domanda aperta.
const halted = (task) => {
  const step = Object.entries(task.steps ?? {}).find(([, s]) => s.status === "blocked");
  if (step) return `passo ${step[0]} bloccato: ${step[1].blockReason ?? "serve il tuo intervento"}`;
  if (task.pending) return `in attesa di una tua risposta: ${task.pending.label ?? "domanda aperta"}`;
};

// Riavvio del motore: nessuna voce persa, nessuna avviata due volte (contratto v12, D).
export function reconcile(state, { taskOf, branchOf }) {
  let changed = false;
  for (const item of state.items) {
    if (item.status !== "starting" && item.status !== "started") continue;
    const task = item.taskId ? taskOf(item.taskId) : undefined;
    let next = null;
    if (item.status === "starting") {
      if (task) next = ["started", null];
      else if (branchOf(item)) next = ["stopped", `avvio interrotto dal riavvio; il branch yano/${item.taskId} resta nel progetto`];
    } else if (!task) next = ["stopped", `task ${item.taskId} non trovato`];
    else if (task.status === "done") next = ["done", null];
    else if (task.status === "cancelled") next = ["stopped", `task ${item.taskId} annullato`];
    else {
      const why = halted(task);
      if (why) next = ["stopped", why];
    }
    if (!next) continue;
    const [status, reason] = next;
    if (item.status !== status || item.reason !== reason) {
      item.status = status;
      item.reason = reason;
      changed = true;
    }
  }
  return changed;
}

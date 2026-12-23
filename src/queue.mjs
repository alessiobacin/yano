// Coda automatica dei task: stato su file e regole pure, nessun MQTT.
// `~/.yano/queue.json` è la verità sulla coda; `task.json` la conferma (vedi contratto v12).
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson, writeJson, loadTeam } from "./config.mjs";
import { normalizeMany, overlap } from "./paths.mjs";
import { normalizeType } from "./development.mjs";
import * as projectsApi from "./projects.mjs";

export const QUEUE_FILE = path.join(HOME, "queue.json");
export const DEFAULT_MAX = 2;
export const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const numId = (id) => Number(String(id).replace(/^q/, ""));
const byId = (a, b) => numId(a.id) - numId(b.id);

export const empty = () => ({ version: 1, max: DEFAULT_MAX, items: [], blocked: null });

// Perché una voce aspetta, in una riga: chi la ferma e quali file (contratto v17, F).
const waitingText = (w) => {
  if (w.reason === "progetto occupato") return `waiting: project busy with ${w.by}`;
  if (w.reason === "dichiarazione mancante") return `waiting: ${w.by} has not finished its plan yet (missing declaration)`;
  if (w.reason === "sovrapposizione: serve il tuo ok") return `waiting: overlaps with ${w.by}${w.paths?.length ? ` (${w.paths.join(", ")})` : ""} — needs your ok (yano queue start <entry>)`;
  if (w.reason === "limite globale") return `waiting: global limit reached (${w.by})`;
  return `waiting: ${w.reason} with ${w.by}${w.paths?.length ? ` (${w.paths.join(", ")})` : ""}`;
};

// File attesi di una voce prima del lancio (t146): percorsi espliciti se presenti, poi i token-path
// di titolo e brief (src/a.mjs, docs/, package.json). Stima: il gate dopo il piano decide sul vero.
export function expectedPaths(item) {
  const text = `${item?.title ?? ""} ${item?.brief ?? item?.description ?? ""}`;
  const found = text.match(/[\w.-]+(?:\/[\w.-]+)+\/?|[\w-]+\.[a-z]{1,8}\b/gi) ?? [];
  const clean = found.map((p) => p.replace(/^[.,;:()\[\]<>"']+/, "").replace(/[.,;:()\[\]<>"']+$/, "")).filter((p) => p && !p.startsWith("http"));
  const safe = (list) => { try { return normalizeMany(list); } catch { return list.filter((p) => typeof p === "string" && p); } };
  return safe([...(item?.paths ?? []), ...clean]);
}

// Solo gli stati conclusi, come denylist: uno stato nuovo si vede da subito senza toccare il codice.
const CONCLUDED = new Set(["done"]);

// Righe di `yano queue list`: sola presentazione, non salva niente.
// Formato: id, stato, titolo, poi percorso, team/playbook, taskId e dettagli.
export function listing(items, { all = false } = {}) {
  const visible = all ? items : items.filter((i) => !CONCLUDED.has(i.status));
  const lines = visible.map((i) => {
    const where = `${i.team}/${i.playbook}${i.taskId ? `, ${i.taskId}` : ""}`;
    const detail = i.status === "waiting_after" ? `after ${i.after.join(", ")}` : i.status === "waiting_user" ? "waiting for you" : i.waiting ? waitingText(i.waiting) : i.reason ? i.reason : null;
    return `${i.id.padEnd(5)}${String(i.status).padEnd(15)}${i.title} — ${i.project} (${where})${detail ? ` — ${detail}` : ""}`;
  });
  return { lines, concluded: items.filter((i) => CONCLUDED.has(i.status)).length };
}

export function load() {
  if (!fs.existsSync(QUEUE_FILE)) return empty();
  const state = readJson(QUEUE_FILE);
  // `recoverable` arriva dalla v15: senza il campo una voce ferma è definitiva.
  // `notifiedIdle` (v22) assente = avviso di motore fermo non ancora dato.
  return { ...empty(), ...state, items: (state.items ?? []).map((i) => ({ recoverable: false, notifiedIdle: false, ...i })) };
}

// Un guasto d'ambiente non è un guasto della voce: la coda si ferma, le voci restano in attesa (v27).
// Il motivo si conserva intero (multi-riga): è quello che finisce in Telegram e in `queue list`.
export function block(state, reason, now = Date.now()) {
  if (state.blocked) return false;
  state.blocked = { at: new Date(now).toISOString(), reason: String(reason) };
  return true;
}

export function unblock(state) {
  if (!state.blocked) return false;
  state.blocked = null;
  return true;
}

// `retryAt` è in memoria (una sonda costa un processo): dentro la finestra non si lancia niente.
export const isBlocked = (state, now, retryAt) => !!state.blocked && now < retryAt;

// Contiene percorsi e brief, mai segreti: comunque leggibile solo da te.
export function save(state) {
  writeJson(QUEUE_FILE, state);
  fs.chmodSync(QUEUE_FILE, 0o600);
}

// Il root di un task è il percorso reale (git); quello di una voce è come l'ha scritto l'utente:
// con un link simbolico (su macOS /var -> /private/var) il confronto testuale non li riconosce.
const realOf = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
export const samePath = (a, b) => a === b || realOf(a) === realOf(b);

export function add(state, { project, title, description, brief, team: teamName = "dev", playbook: wanted, design = null, images = [], after = [], needsUser = false, parallel = false, experiment = false, development = null, replaces = null }) {
  // Un errore qui non deve lasciare niente su file: si valida tutto prima di toccare lo stato.
  if (!project) throw new Error("the absolute path of the project is required");
  if (project === "-") throw new Error(`the queue wants the project path (not "-")`);
  if (!path.isAbsolute(project)) throw new Error("the absolute path of the project is required");
  try {
    projectsApi.checkProject(project, { task: true });
  } catch (err) {
    throw new Error(/non esiste|does not exist/.test(err.message) ? `project not found: ${project}` : err.message);
  }
  if (!title?.trim()) throw new Error("a title is required");
  let team;
  try {
    team = loadTeam(teamName);
  } catch {
    throw new Error(`unknown team: ${teamName}`);
  }
  const available = team.playbooks ?? [team.playbook];
  if (wanted && !available.includes(wanted)) throw new Error(`team ${teamName} has no playbook ${wanted} (${available.join(", ")})`);
  for (const id of after) if (!state.items.some((i) => i.id === id)) throw new Error(`unknown dependency: ${id}`);
  const replaced = replaces ? state.items.find((i) => i.id === replaces) : null;
  if (replaces && !replaced) throw new Error(`replaces an unknown entry: ${replaces}`);
  // Tipo di sviluppo: si valida qui, prima di scrivere la voce (contratto v37, A).
  if (development !== null && development !== undefined) normalizeType(development);
  for (const f of images) if (!IMAGE.test(f) || !fs.existsSync(f)) throw new Error(`image not found or of unsupported type: ${f}`);
  projectsApi.checkImages(images);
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
    // Il tipo scelto viaggia con la voce e si ripassa a `create` quando parte (v37, A).
    ...(development ? { development } : {}),
    after,
    needsUser: !!needsUser,
    parallel: !!parallel,
    overlapApproved: false,
    // Esperimento dell'analista: priorità più bassa di ogni task dell'utente (contratto v20, F).
    experiment: !!experiment,
    createdAt: new Date().toISOString(),
    status: "pending",
    taskId: null,
    reason: null,
    notified: false,
    recoverable: false,
    notifiedIdle: false,
  };
  // Divisione: chi aspettava la voce sostituita aspetterà anche questa (niente fermi a cascata).
  if (replaced) replaced.replacedBy = [...new Set([...(replaced.replacedBy ?? []), id])];
  // Il registro si aggiorna solo a voce creata: un errore dopo non lascia una cartella registrata.
  projectsApi.register(project);
  state.items.push(item);
  return item;
}

// Solo una voce senza task vivo si toglie: chiuso o unito il task, la voce non serve più.
export function remove(state, id) {
  const item = state.items.find((i) => i.id === id);
  if (!item) throw new Error(`unknown entry: ${id}`);
  if (item.status === "starting" || item.status === "started") throw new Error(`entry ${id} already has a task (${item.taskId}): close it with "yano close ${item.taskId}"`);
  state.items = state.items.filter((i) => i.id !== id);
  return id;
}

// L'utente rilascia una voce che aspetta lui (anche appena aggiunta: lo stato lo dice il flag).
// t165: vale anche come ok esplicito all'overlap atteso in pick (voce senza task, pending/waiting_user).
export function release(state, id) {
  const item = state.items.find((i) => i.id === id);
  if (!item) throw new Error(`unknown entry: ${id}`);
  if (!item.needsUser && item.status !== "waiting_user" && !(item.status === "pending" && !item.taskId)) throw new Error(`entry ${id} is not waiting for the user`);
  item.needsUser = false;
  item.overlapApproved = true;
  refresh(state);
  return item;
}

export function setMax(state, value) {
  if (value !== undefined) {
    if (!Number.isInteger(value) || value < 1 || value > 32) throw new Error("invalid maximum: an integer between 1 and 32 is required");
    state.max = value;
  }
  return state.max ?? DEFAULT_MAX;
}

// Dipendenze e attesa dell'utente: gli stati si ricalcolano da soli a ogni giro.
// Più passate perché una voce ferma deve fermare anche chi aspettava lei.
// Il fermo per dipendenza è recuperabile (v15): vale con `recoverable` e senza task suo.
const MOVING = new Set(["pending", "waiting_after", "waiting_user"]);
const movable = (item) => MOVING.has(item.status) || (item.status === "stopped" && !item.taskId && (item.recoverable || /^(dopo fermato o rimosso|after a stopped or removed)/.test(item.reason ?? "")));
export function refresh(state) {
  let changed = false;
  for (let pass = 0; pass <= state.items.length; pass++) {
    const done = new Set(state.items.filter((i) => i.status === "done").map((i) => i.id));
    const known = new Map(state.items.map((i) => [i.id, i]));
    let moved = false;
    // Una voce fermata e sostituita (replacedBy) vale come le sue sostitute: chi la aspettava aspetta quelle.
    const expand = (d, seen = new Set()) => {
      const x = known.get(d);
      if (!x || x.status !== "stopped" || !(x.replacedBy ?? []).length || seen.has(d)) return [d];
      seen.add(d);
      return x.replacedBy.flatMap((r) => expand(r, seen));
    };
    for (const item of state.items) {
      if (!movable(item)) continue;
      const deps = [...new Set(item.after.flatMap((d) => expand(d)))];
      const gone = deps.filter((d) => !known.has(d) || (known.get(d).status === "stopped" && !known.get(d).recoverable));
      const soft = deps.filter((d) => known.get(d)?.status === "stopped" && known.get(d).recoverable);
      const waiting = deps.filter((d) => !done.has(d));
      const [status, reason, recoverable] = gone.length
        ? ["stopped", `after a stopped or removed entry: ${gone.join(", ")}`, false]
        : soft.length
          ? ["stopped", `after a stopped entry: ${soft.join(", ")}`, true]
          : waiting.length
            ? ["waiting_after", `after ${waiting.join(", ")}`, false]
            : item.needsUser
              ? ["waiting_user", `waiting for you: yano queue start ${item.id}`, false]
              : ["pending", null, false];
      if (item.status !== status || item.reason !== reason || item.recoverable !== recoverable) {
        item.status = status;
        item.reason = reason;
        item.recoverable = recoverable;
        changed = moved = true;
      }
    }
    if (!moved) break;
  }
  return changed;
}

// Voci che aspettano l'utente mentre non gira niente: il motore è fermo per una sua decisione.
// Voci ferme solo perché una voce che aspettavano è stata fermata o tolta: con niente in corso il motore è
// fermo senza che nessuno lo sappia. Si ricollegano con rewire (yano queue after).
export function idleStalled(state, occupants = []) {
  if (occupants.some((o) => !o.paused)) return [];
  if (state.items.some((i) => ["pending", "starting", "started"].includes(i.status))) return [];
  return state.items.filter((i) => i.status === "stopped" && !i.taskId && /^(dopo fermato o rimosso|after a stopped or removed)/.test(i.reason ?? ""));
}

// Ricollega una voce non ancora partita a nuove dipendenze (anche nessuna): riparte da sola se può.
export function rewire(state, id, after = []) {
  const item = state.items.find((i) => i.id === id);
  if (!item) throw new Error(`unknown entry: ${id}`);
  if (item.taskId || ["starting", "started", "done"].includes(item.status)) throw new Error(`entry ${id} has already started`);
  for (const d of after) {
    if (d === id) throw new Error("an entry cannot wait for itself");
    if (!state.items.some((i) => i.id === d)) throw new Error(`unknown dependency: ${d}`);
  }
  item.after = [...new Set(after)];
  if (item.status === "stopped") { item.status = "pending"; item.reason = null; item.recoverable = false; }
  refresh(state);
  return item;
}

export function idleWaiting(state, occupants = []) {
  if (occupants.some((o) => !o.paused)) return [];
  if (state.items.some((i) => i.status === "pending" || i.status === "starting")) return [];
  return state.items.filter((i) => i.status === "waiting_user");
}

// Contender overlap atteso per una voce (t165): occupanti stessa root con paths incrociati.
// Chi tiene i file conta anche se paused (paths+touched+expectedPaths già uniti in busy).
const overlapContenders = (item, busy) => {
  const mine = expectedPaths(item);
  if (!mine.length) return [];
  return busy.filter((o) => o.paths?.length && samePath(o.root, item.project)).map((o) => ({ occ: o, paths: overlap(mine, o.paths) })).filter((c) => c.paths.length);
};
const overlapBlocks = (item, busy, limits) => {
  if (item.overlapApproved) return null;
  const policy = limits?.overlapPolicy ?? "wait";
  if (policy === "start-and-review") return null;
  const cap = limits?.maxParallelOverlapping ?? 1;
  const contenders = overlapContenders(item, busy);
  return contenders.length >= cap && contenders[0] ? contenders[0] : null;
};

// Quali voci partono adesso (t146+t165): ordine di id, tetti globale / stesso progetto / overlap atteso.
// L'overlap pre-piano guarda i percorsi attesi (expectedPaths); il gate dopo il piano resta la barriera vera.
// Senza `limits` il comportamento è quello storico: `state.max` globale e un task per progetto (overlap wait cap1).
// Un task fermo per sovrapposizione conta nel progetto ma non nel tetto: tiene i file, non il posto.
// Gli esperimenti stanno in fondo e non partono finché una voce normale non è ancora `pending`.
export function pick(state, occupants = [], limits) {
  const maxGlobal = limits?.maxParallelGlobal ?? state.max ?? DEFAULT_MAX;
  const maxSame = limits?.maxParallelSameProject ?? 1;
  const safePaths = (list) => { try { return normalizeMany(list ?? []); } catch { return (list ?? []).filter((p) => typeof p === "string" && p); } };
  const busy = occupants.map((o) => ({ ...o, paths: safePaths([...(o.paths ?? []), ...(o.touched ?? []), ...(o.expectedPaths ?? [])]) }));
  const taking = () => busy.filter((o) => !o.paused).length;
  const waiting = state.items.some((i) => i.status === "pending" && !i.experiment);
  const picked = [];
  const order = (a, b) => (a.experiment ? 1 : 0) - (b.experiment ? 1 : 0) || byId(a, b);
  for (const item of [...state.items].sort(order)) {
    if (item.status !== "pending") continue;
    if (item.experiment && waiting) continue;
    if (taking() >= maxGlobal) break;
    if (!item.parallel) {
      // Come prima: anche un task fermo per sovrapposizione tiene il suo progetto, non il posto globale.
      const sameCount = busy.filter((o) => samePath(o.root, item.project)).length;
      if (sameCount >= maxSame) continue;
    }
    // parallel:true esenta solo stesso-progetto, mai l'overlap atteso (wait/ask senza ok esplicito).
    if (overlapBlocks(item, busy, limits)) continue;
    busy.push({ root: item.project, paths: expectedPaths(item) });
    picked.push(item);
  }
  return picked;
}

// Perché una voce pending non parte (t146+t165): stesso motivo con cui pick la tiene ferma.
// Ordine: overlap atteso -> (parallel) -> progetto occupato -> limite globale.
export function whyWaiting(item, occupants = [], limits) {
  if (!item || item.status !== "pending") return null;
  const maxGlobal = limits?.maxParallelGlobal ?? 2;
  const maxSame = limits?.maxParallelSameProject ?? 1;
  const safePaths = (list) => { try { return normalizeMany(list ?? []); } catch { return (list ?? []).filter((p) => typeof p === "string" && p); } };
  const busy = occupants.map((o) => ({ ...o, paths: safePaths([...(o.paths ?? []), ...(o.touched ?? []), ...(o.expectedPaths ?? [])]) }));
  const policy = limits?.overlapPolicy ?? "wait";
  const blocked = overlapBlocks(item, busy, limits);
  if (blocked) return { by: blocked.occ.taskId ?? blocked.occ.root ?? blocked.occ.id, paths: blocked.paths, reason: policy === "ask" ? "overlap: needs your ok" : "sovrapposizione" };
  if (item.parallel) return null;
  const live = occupants.filter((o) => !o.paused);
  const same = live.filter((o) => samePath(o.root, item.project));
  if (same.length >= maxSame && same[0]) return { by: same[0].taskId ?? same[0].root, paths: [], reason: "progetto occupato" };
  if (live.length >= maxGlobal && live[0]) return { by: live[0].taskId ?? live[0].root, paths: [], reason: "limite globale" };
  return null;
}

// Perché un task in corso non tiene il posto: un passo bloccato o una domanda aperta.
// Il motivo dice cosa si aspetta davvero: comando da autorizzare, credenziali, eccezioni alla scansione.
const halted = (task) => {
  const p = task.pending;
  if (p?.kind === "credentials") return `waiting for credentials: ${p.label ?? "credentials needed"}`;
  if (p?.kind === "scan") return `waiting for your decision on the scan exceptions: ${p.label ?? "scan exceptions"}`;
  if (p) return `waiting for your authorization: ${p.label ?? p.command ?? "command"}`;
  const step = Object.entries(task.steps ?? {}).find(([, s]) => s.status === "blocked");
  if (step) return `step ${step[0]} blocked: ${step[1].blockReason ?? "needs your intervention"}`;
};

// Riavvio del motore: nessuna voce persa, nessuna avviata due volte (contratto v12, D).
// Il fermo per blocco è temporaneo (v15): la voce segue il task quando lo si riprende o lo si unisce.
const FINISHED = new Set(["done", "review_pending"]);
export function followPieces(task, taskOf) {
  let t = task;
  const seen = new Set();
  while (t && t.status === "cancelled" && (t.replacedBy ?? []).length && !seen.has(t.id)) {
    seen.add(t.id);
    const pieces = t.replacedBy.map((id) => taskOf(id)).filter(Boolean);
    const live = pieces.find((p) => !FINISHED.has(p.status) && p.status !== "cancelled");
    if (live) return live;
    if (pieces.length && pieces.every((p) => FINISHED.has(p.status))) return { ...pieces.at(-1), status: "done" };
    const split = pieces.find((p) => p.status === "cancelled" && (p.replacedBy ?? []).length);
    if (!split) return null;
    t = split;
  }
  return null;
}

export function reconcile(state, { taskOf, branchOf }) {
  let changed = false;
  const visit = (item) => item.status === "starting" || item.status === "started" || (item.status === "stopped" && item.taskId && (item.recoverable || (taskOf(item.taskId)?.status === "cancelled" && (taskOf(item.taskId)?.replacedBy ?? []).length > 0)));
  for (const item of state.items) {
    if (!visit(item)) continue;
    let task = item.taskId ? taskOf(item.taskId) : undefined;
    // Task annullato perché diviso: la voce segue i pezzi (replacedBy) invece di fermarsi.
    const followed = followPieces(task, taskOf);
    if (followed && followed.id && followed.id !== item.taskId) { item.taskId = followed.id; changed = true; }
    if (followed) task = followed;
    let next = null;
    if (item.status === "starting") {
      if (task) next = ["started", null, false];
      else if (branchOf(item)) next = ["stopped", `start interrupted by the restart; branch yano/${item.taskId} stays in the project`, false];
    } else if (!task) next = ["stopped", `task ${item.taskId} not found`, false];
    // Da verificare: unito come un task finito, la voce non resta ferma (contratto v29, H).
    else if (task.status === "done" || task.status === "review_pending") next = ["done", null, false];
    else if (task.status === "cancelled") next = ["stopped", `task ${item.taskId} annullato`, false];
    else {
      const why = halted(task);
      if (why) next = ["stopped", why, true];
      else if (item.status === "stopped") next = ["started", null, false];
    }
    if (!next) continue;
    const [status, reason, recoverable] = next;
    if (item.status !== status || item.reason !== reason || item.recoverable !== recoverable) {
      item.status = status;
      item.reason = reason;
      item.recoverable = recoverable;
      changed = true;
    }
  }
  return changed;
}

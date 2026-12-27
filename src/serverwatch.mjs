// Controllo dei server in gestione completa e di Coolify: quando qualcosa si rompe nasce un task
// per il team remediation. Niente LLM qui: i controlli costano zero, il modello parte solo per un guasto.
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson, writeJson } from "./config.mjs";

export const configFile = () => path.join(HOME, "serverwatch.json");
export const stateFile = () => path.join(HOME, "serverwatch-state.json");
export const DEFAULTS = { on: true, everyMin: 5, off: [], coolify: null, team: "remediation", maxTasksPerDay: 6, cooldownHours: 6 };
export const config = () => ({ ...DEFAULTS, ...(fs.existsSync(configFile()) ? readJson(configFile()) : {}) });
export const configure = (patch) => writeJson(configFile(), { ...config(), ...patch });
export const readState = () => (fs.existsSync(stateFile()) ? readJson(stateFile()) : {});

const SEEN_TO_ACT = 2; // un guasto si conferma al secondo controllo
const MAX_ATTEMPTS = 2; // dopo due task senza risultato decide la persona
const DISK_FULL = 90;
const NETWORK_DISK_FULL = 95;

/** I guasti di un server dai fatti letti. `id` resta uguale finché il guasto è lo stesso. */
export function serverProblems(server, facts) {
  const out = [];
  const add = (key, text) => out.push({ id: `${server}|${key}`, group: server, text: `${server}: ${text}` });
  for (const d of facts.disks) if (d.used >= (d.network ? NETWORK_DISK_FULL : DISK_FULL)) add(`disk:${d.mount}`, `disk ${d.mount} is ${d.used}% full`);
  for (const unit of facts.failed) add(`unit:${unit}`, `systemd unit ${unit} has failed`);
  for (const c of facts.containers) {
    if (c.state === "restarting") add(`container:${c.name}`, `container ${c.name} keeps restarting (${c.restarts} restarts, exit ${c.exit})`);
    else if (c.health === "unhealthy") add(`container:${c.name}`, `container ${c.name} is unhealthy`);
    else if (c.state === "dead") add(`container:${c.name}`, `container ${c.name} is dead`);
    // 0, 137 e 143 sono uno stop voluto: non è un guasto
    else if (c.state === "exited" && ![0, 137, 143].includes(c.exit) && c.restart && c.restart !== "no") add(`container:${c.name}`, `container ${c.name} stopped with error ${c.exit}`);
  }
  return out;
}

/**
 * Coolify dice «exited» anche per ciò che è stato fermato apposta: conta solo per una risorsa già
 * vista funzionare. `known` è l'elenco di quelle viste funzionare, aggiornato qui.
 */
export function coolifyProblems(resources, known = []) {
  const running = new Set(known);
  const out = [];
  for (const r of resources) {
    const status = String(r.status ?? "");
    const [state, health] = status.split(":");
    const broken = state === "restarting" || state === "degraded" || health === "unhealthy" && state === "running" || state === "exited" && running.has(r.uuid);
    if (state === "running" && health !== "unhealthy") running.add(r.uuid);
    if (broken) out.push({ id: `coolify|${r.uuid}`, group: "coolify", text: `Coolify ${r.type ?? "resource"} "${r.name}" (uuid ${r.uuid}) is ${status}` });
  }
  return { problems: out, known: [...running].filter((id) => resources.some((r) => r.uuid === id)) };
}

/**
 * Cosa fare dopo un giro. `checked` sono i gruppi controllati davvero: di un server irraggiungibile
 * i guasti restano com'erano. Restituisce lo stato nuovo, i task da creare e gli avvisi.
 */
export function decide(state, problems, { checked, now = Date.now(), cfg = DEFAULTS, busy = () => false } = {}) {
  const seen = { ...(state.problems ?? {}) };
  const current = new Set(problems.map((p) => p.id));
  const notices = [];
  for (const [id, p] of Object.entries(seen)) {
    if (!checked.has(p.group) || current.has(id)) continue;
    if (p.taskId) notices.push({ key: `watch:${id}`, text: `yano: fixed — ${p.text} (${p.taskId})` });
    delete seen[id];
  }
  for (const p of problems) seen[p.id] = { ...p, count: (seen[p.id]?.count ?? 0) + 1, attempts: seen[p.id]?.attempts ?? 0, taskId: seen[p.id]?.taskId ?? null, at: seen[p.id]?.at ?? null };

  const day = new Date(now).toISOString().slice(0, 10);
  let today = state.day === day ? state.today ?? 0 : 0;
  const groups = new Map();
  for (const p of Object.values(seen)) {
    if (!current.has(p.id) || p.count < SEEN_TO_ACT) continue;
    if (p.at && now - p.at < cfg.cooldownHours * 3600_000) continue;
    if (p.attempts >= MAX_ATTEMPTS) {
      notices.push({ key: `watch:${p.id}`, text: `yano: still broken after ${p.attempts} repair tasks, it needs you — ${p.text}` });
      continue;
    }
    if (!groups.has(p.group)) groups.set(p.group, []);
    groups.get(p.group).push(p);
  }
  const create = [];
  for (const [group, items] of groups) {
    // un solo task aperto per server: il prossimo parte quando questo è chiuso
    if (Object.values(seen).some((p) => p.group === group && p.taskId && busy(p.taskId))) continue;
    if (today >= cfg.maxTasksPerDay) {
      notices.push({ key: "watch:limit", text: `yano: ${cfg.maxTasksPerDay} repair tasks already today, no more until tomorrow — ${items.map((p) => p.text).join("; ")}` });
      break;
    }
    today++;
    create.push({ group, items });
  }
  return { state: { ...state, problems: seen, day, today }, create, notices };
}

/** Il task che ripara: cosa si è visto e dove guardare. Il contenuto letto dai server resta un dato. */
export function taskFor({ group, items }, { servers = [] } = {}) {
  const where = group === "coolify" ? "Coolify" : group;
  const list = items.map((p) => `- ${p.text}`).join("\n");
  const hint = group === "coolify"
    ? `Coolify container names contain the resource uuid: find the server with \`docker ps -a\` on: ${servers.join(", ")}.`
    : `The server is "${group}" in yano_servers.`;
  return {
    title: `Repair ${where}: ${items[0].text.replace(`${group}: `, "").slice(0, 80)}${items.length > 1 ? ` (+${items.length - 1})` : ""}`,
    description: `The automatic server check found these problems (seen twice in a row):\n${list}\n\n${hint}\nFind the cause, repair it and prove with the same check that it is gone. You have full administration: deleting applications, files or data, database changes, disks, reboots, access and network changes stop for a backup and the owner's yes.`,
    credentials: group === "coolify" ? servers : [group],
  };
}

/**
 * Il task di un guasto nasce una volta sola. `create` può fallire dopo aver già creato il task
 * (avvio degli agenti rimandato mentre il motore si aggiorna): `find` lo riconosce dal titolo,
 * altrimenti a ogni giro ne nascerebbe uno uguale.
 */
export async function createOnce(job, { find, create }) {
  const where = job.title.slice(0, job.title.indexOf(":") + 1);
  const before = find(where);
  if (before) return { id: before };
  try {
    return await create(job);
  } catch (err) {
    const born = find(where);
    if (born) return { id: born };
    throw err;
  }
}

/**
 * Un giro completo. Tutto ciò che tocca l'esterno arriva da fuori: `probe(server)`,
 * `resources()` (Coolify), `create(task)`, `notify(key, text)`, `busy(taskId)`.
 */
export async function tick({ servers, probe, resources, create, notify, busy, now = Date.now(), cfg = config(), log = () => {} }) {
  const state = readState();
  const checked = new Set();
  const problems = [];
  const down = { ...(state.down ?? {}) };
  // lo stesso avviso non si ripete a ogni giro
  const told = { ...(state.told ?? {}) };
  const say = (key, text) => {
    if (told[key] === text) return;
    told[key] = text;
    notify(key, text);
  };
  const up = (name) => {
    delete down[name];
    delete told[`watch:down:${name}`];
  };
  const fail = (name, reason) => {
    down[name] = (down[name] ?? 0) + 1;
    if (down[name] >= SEEN_TO_ACT) say(`watch:down:${name}`, `yano: cannot check ${name} — ${reason}`);
  };
  const watched = servers.filter((s) => !cfg.off.includes(s));
  for (const name of watched) {
    const r = await probe(name);
    if (!r.ok) { fail(name, r.reason); continue; }
    up(name);
    checked.add(name);
    problems.push(...serverProblems(name, r.facts));
  }
  let known = state.coolify ?? [];
  if (cfg.coolify && resources) {
    const r = await resources();
    if (!r.ok) fail("coolify", r.reason);
    else {
      up("coolify");
      checked.add("coolify");
      const c = coolifyProblems(r.resources, known);
      known = c.known;
      problems.push(...c.problems);
    }
  }
  // un guasto nuovo può essere già capitato: i suoi avvisi si possono ridare
  for (const p of problems) if (!state.problems?.[p.id]) delete told[`watch:${p.id}`];
  const out = decide(state, problems, { checked, now, cfg, busy });
  const created = [];
  const reachable = watched.filter((name) => checked.has(name));
  for (const job of out.create) {
    // senza un server su cui lavorare il task spenderebbe senza poter riparare
    if (job.group === "coolify" && !reachable.length) {
      out.state.today--;
      say("watch:coolify:noserver", `yano: Coolify reports problems but no server is in full management (yano server manage <name> full) — ${job.items.map((p) => p.text).join("; ")}`);
      continue;
    }
    try {
      const r = await create(taskFor(job, { servers: reachable }));
      const id = r?.id ?? r?.taskId ?? r?.queued;
      for (const p of job.items) Object.assign(out.state.problems[p.id], { taskId: id ?? null, at: now, attempts: out.state.problems[p.id].attempts + 1 });
      created.push(id);
      say(`watch:task:${job.group}`, `yano: ${id} repairs ${job.items.map((p) => p.text).join("; ")}`);
    } catch (err) {
      out.state.today--;
      log(`server watch: task not created for ${job.group}: ${err.message}`);
      say(`watch:fail:${job.group}`, `yano: a repair task for ${job.group} could not start: ${String(err.message).split("\n")[0]}`);
    }
  }
  for (const n of out.notices) say(n.key, n.text);
  writeJson(stateFile(), { ...out.state, down, told, coolify: known, at: new Date(now).toISOString() });
  return { checked: [...checked], problems, created };
}

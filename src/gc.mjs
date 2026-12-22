// Pulizia automatica dei worktree dei task finiti: restano sul disco del team (3,7 GB per 51 task annullati)
// e rallentano git e i backup. Si tolgono solo le cartelle di task conclusi (done/cancelled) più vecchie della
// soglia; il ramo git resta, quindi il lavoro non si perde. Mai toccati: task vivi, cartelle sconosciute.
import path from "node:path";
import { run } from "./child.mjs";

export const GC_DONE_STATUSES = new Set(["done", "cancelled"]);
export const DEFAULT_KEEP_HOURS = 24;
const SAFE_NAME = /^t\d+$/;

/**
 * Decide cosa togliere. `dirs`: [{ name, mtimeMs }] delle cartelle in /work/tasks di un team.
 * Funzione pura: nessun accesso a disco o docker.
 */
export function planGc({ tasks, dirs, now = Date.now(), keepHours = DEFAULT_KEEP_HOURS }) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const keepMs = Math.max(0, Number(keepHours)) * 3_600_000;
  const remove = [];
  const keep = [];
  for (const d of dirs) {
    const task = byId.get(d.name);
    if (!SAFE_NAME.test(d.name)) keep.push({ name: d.name, reason: "nome non riconosciuto" });
    else if (!task) keep.push({ name: d.name, reason: "task sconosciuto: non si tocca" });
    else if (!GC_DONE_STATUSES.has(task.status)) keep.push({ name: d.name, reason: `task ${task.status}` });
    else if (now - d.mtimeMs < keepMs) keep.push({ name: d.name, reason: "recente" });
    else remove.push({ name: d.name, status: task.status });
  }
  return { remove, keep };
}

const docker = (args, opts) => run("docker", args, { timeout: 120_000, ...opts });

async function listDirs(container, root) {
  const r = await docker(["exec", container, "sh", "-c", `cd ${root} 2>/dev/null && for d in *; do [ -d "$d" ] && echo "$d $(stat -c %Y "$d")"; done`]);
  if (r.status !== 0) return [];
  return r.stdout.split("\n").filter(Boolean).map((l) => {
    const [name, sec] = l.split(" ");
    return { name, mtimeMs: Number(sec) * 1000 };
  });
}

/** Esegue la pulizia per un team. Restituisce il piano e quanto è stato tolto. `apply:false` = solo prova. */
export async function gcTeam({ team, tasks, apply = false, keepHours = DEFAULT_KEEP_HOURS, now = Date.now(), root = "/work/tasks", reposRoot = "/work/repos", log = () => {} }) {
  const container = `yano-${team}`;
  const mine = tasks.filter((t) => (t.team ?? team) === team);
  const dirs = await listDirs(container, root);
  const plan = planGc({ tasks: mine, dirs, now, keepHours });
  const removed = [];
  if (apply) {
    for (const { name } of plan.remove) {
      const r = await docker(["exec", container, "rm", "-rf", "--", path.posix.join(root, name)]);
      if (r.status === 0) removed.push(name);
      else log(`gc ${team}/${name}: ${String(r.stderr).trim().slice(0, 120)}`);
    }
    // i riferimenti git ai worktree spariti si scartano; i rami restano
    if (removed.length) {
      await docker(["exec", container, "sh", "-c", `for r in ${reposRoot}/*; do [ -d "$r" ] && git -C "$r" worktree prune; done; true`]);
    }
  }
  return { team, plan, removed };
}

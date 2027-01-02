// `yano live`: la diretta per Yano Studio. Una riga JSON quando cambia l'elenco dei task e una quando cambia
// lo schermo di un agente osservato. Su stdin: {"watch":["t12","orchestrator"]}.
// Si mostrano solo le schede di yano (quelle scritte nel task), mai le altre sessioni di Herdr dell'utente.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { HOME } from "./config.mjs";
import { redact, known } from "./diary.mjs";

const run = promisify(execFile);
const herdr = async (...args) => {
  const { stdout } = await run("herdr", args, { encoding: "utf8", timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
  try { return JSON.parse(stdout).result; } catch { return stdout; }
};
const load = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const cut = (text, max) => { const s = String(text ?? "").replace(/\s+/g, " ").trim(); return s.length > max ? `${s.slice(0, max)}…` : s; };
const CLOSED = new Set(["done", "cancelled"]);
const RECENT = 40;

function taskView(t) {
  const history = t.history ?? [];
  const last = history.at(-1);
  const steps = Object.entries(t.steps ?? {});
  const titles = Object.fromEntries((t.playbook?.steps ?? []).map((d) => [d.id, d.title]));
  return {
    id: t.id,
    title: t.title ?? t.id,
    team: t.team ?? null,
    status: t.status,
    paused: t.paused ? (t.paused.reason ?? "paused") : null,
    project: t.root ? path.basename(t.root) : null,
    createdAt: t.createdAt ?? null,
    updatedAt: last?.at ?? t.createdAt ?? "",
    activeMinutes: Math.round((t.activeMs ?? 0) / 60_000),
    tokens: steps.reduce((n, [, s]) => n + (s.usage?.input ?? 0) + (s.usage?.output ?? 0) + (s.usage?.cacheRead ?? 0), 0),
    steps: steps.map(([id, s]) => ({ id, title: titles[id] ?? null, status: s.status, round: s.round ?? 0, reason: s.status === "blocked" ? cut(s.blockReason ?? s.reason, 300) : null })),
    agents: CLOSED.has(t.status) ? [] : Object.entries(t.tabs ?? {}).map(([role, tab]) => {
      const a = t.assignments?.[role];
      return { role, step: a?.step ?? tab.step ?? null, kind: a?.kind ?? null, busy: !!a && a.working !== false, assigned: !!a, percent: a?.progress?.percent ?? null, note: cut(a?.progress?.note, 160) || null };
    }),
    lastEvent: last ? { at: last.at, type: last.type, role: last.role ?? null, step: last.step ?? null, text: cut(last.text ?? last.summary ?? last.verdict, 240) } : null,
  };
}

export function snapshot({ home = HOME } = {}) {
  const dir = path.join(home, "tasks");
  const all = (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : []).map((f) => load(path.join(dir, f))).filter((t) => t?.id);
  const byTime = (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || String(b.id).localeCompare(String(a.id), undefined, { numeric: true });
  const queue = load(path.join(home, "queue.json"));
  const view = {
    tasks: all.filter((t) => !CLOSED.has(t.status)).map(taskView).sort(byTime),
    recent: all.filter((t) => CLOSED.has(t.status)).map(taskView).sort(byTime).slice(0, RECENT),
    queue: (queue?.items ?? []).filter((i) => i.status === "pending").map((i) => ({ id: i.id, title: i.title, team: i.team ?? null, project: i.project ? path.basename(i.project) : null, after: i.after ?? [], needsUser: !!i.needsUser, reason: cut(i.reason, 240) || null })),
    queueBlocked: queue?.blocked ? cut(typeof queue.blocked === "string" ? queue.blocked : queue.blocked.reason ?? JSON.stringify(queue.blocked), 300) : null,
  };
  const secrets = known();
  return JSON.parse(JSON.stringify(view, (_k, v) => (typeof v === "string" ? redact(v, secrets) : v)));
}

// Le schede di un task (o dell'orchestratore): ruolo → riferimento alla scheda Herdr creata da yano.
export function tabsOf(id, { home = HOME } = {}) {
  if (id === "orchestrator") {
    const ref = load(path.join(home, "run", "orchestrator.json"));
    return ref?.tab ? { orchestrator: ref } : {};
  }
  if (!/^t[\w.-]+$/.test(id)) return {};
  return load(path.join(home, "tasks", `${id}.json`))?.tabs ?? {};
}

export async function screens(id, { home = HOME, call = herdr, lines = 120, secrets = known() } = {}) {
  const refs = Object.entries(tabsOf(id, { home }));
  if (!refs.length) return [];
  const panes = (await call("pane", "list")).panes ?? [];
  const out = [];
  for (const [role, ref] of refs) {
    const pane = panes.find((p) => p.tab_id === ref.tab);
    if (!pane) continue;
    try {
      // Dopo un riavvio di Herdr un id può indicare un'altra scheda: si legge solo se il nome è ancora il nostro.
      if (ref.label && (await call("tab", "get", ref.tab)).tab.label !== ref.label) continue;
      const text = String(await call("pane", "read", pane.pane_id, "--source", "recent", "--lines", String(lines))).replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trimEnd();
      out.push({ type: "screen", task: id, role, status: pane.agent_status ?? null, text: redact(text, secrets) });
    } catch { /* scheda appena chiusa */ }
  }
  return out;
}

export async function live({ once = false, input = process.stdin, write = (line) => process.stdout.write(`${line}\n`), tickMs = 1000, home = HOME, call = herdr } = {}) {
  const sent = new Map();
  const emit = (key, message) => {
    const body = JSON.stringify(message);
    if (sent.get(key) === body) return;
    sent.set(key, body);
    write(body);
  };
  const tasks = () => emit("tasks", { type: "tasks", ...snapshot({ home }) });
  tasks();
  if (once) return;
  let watched = [];
  let open = true;
  const reader = readline.createInterface({ input });
  reader.on("line", (line) => {
    try {
      const wanted = JSON.parse(line).watch;
      if (!Array.isArray(wanted)) return;
      watched = wanted.filter((id) => typeof id === "string").slice(0, 8);
      // Chi ricomincia a osservare deve ricevere subito lo schermo, anche se non è cambiato.
      for (const key of [...sent.keys()]) if (key.startsWith("screen:")) sent.delete(key);
    } catch { /* riga non valida */ }
  });
  reader.on("close", () => (open = false));
  for (let tick = 1; open; tick++) {
    await new Promise((resolve) => setTimeout(resolve, tickMs));
    try {
      if (tick % 2 === 0) tasks();
      if (watched.length) {
        const secrets = known();
        for (const id of watched) for (const s of await screens(id, { home, call, secrets })) emit(`screen:${id}:${s.role}`, s);
      }
    } catch (err) {
      emit("error", { type: "error", message: err.message.split("\n")[0] });
    }
  }
}

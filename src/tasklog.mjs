// Registro dettagliato di un task, per chi deve capire dove il motore perde tempo e token (anche un altro LLM):
// fatti del motore, consegne, e ogni chiamata agli strumenti presa dalle sessioni degli agenti.
import fs from "node:fs";
import path from "node:path";
import { HOME, loadTeam, readJson, writeJson } from "./config.mjs";
import { redact, known } from "./diary.mjs";
import * as realBoxes from "./box.mjs";

export const TASKLOG_DIR = path.join(HOME, "tasklogs");
export const tasklogFile = (id) => path.join(TASKLOG_DIR, `${id}.json`);

const cut = (value, max) => {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return text.length > max ? `${text.slice(0, max)}…[+${text.length - max} chars]` : text;
};
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n"));

// Una sessione di pi (jsonl) → incarichi ricevuti, risposte, chiamate agli strumenti con esito e durata.
export function parseSession(raw) {
  const session = { id: "", model: "", startedAt: null, endedAt: null, inferences: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compactions: 0, events: [] };
  const pending = new Map();
  for (const line of String(raw ?? "").split("\n")) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type === "session") session.id = row.id ?? "";
    if (row.type === "model_change") session.model = row.modelId ?? session.model;
    if (row.type === "compaction") { session.compactions++; session.events.push({ at: row.timestamp, type: "compaction", tokensBefore: row.tokensBefore }); }
    const m = row.message;
    if (row.type !== "message" || !m || m.role === "system") continue;
    session.startedAt ??= row.timestamp;
    session.endedAt = row.timestamp;
    if (m.role === "user") session.events.push({ at: row.timestamp, type: "prompt", text: cut(textOf(m.content), 4000) });
    if (m.role === "assistant") {
      session.inferences++;
      for (const key of Object.keys(session.tokens)) session.tokens[key] += m.usage?.[key] ?? 0;
      const said = textOf(m.content).trim();
      if (said) session.events.push({ at: row.timestamp, type: "reply", text: cut(said, 1500) });
      if (m.errorMessage) session.events.push({ at: row.timestamp, type: "model_error", text: cut(m.errorMessage, 800) });
      for (const c of m.content ?? []) {
        if (c.type !== "toolCall") continue;
        const call = { at: row.timestamp, type: "tool", tool: c.name, args: cut(c.arguments, 600) };
        pending.set(c.id, call);
        session.events.push(call);
      }
    }
    if (m.role === "toolResult") {
      const call = pending.get(m.toolCallId);
      if (!call) continue;
      pending.delete(m.toolCallId);
      const out = textOf(m.content);
      Object.assign(call, { durationMs: m.durationMs ?? null, resultChars: out.length, error: !!m.isError });
      if (m.isError) call.output = cut(out.slice(-1500), 1500);
    }
  }
  return session;
}

// Le sessioni di un task: nei container stanno nella home privata di ogni agente (una per utente), sul Mac in ~/.yano.
export async function sessionTexts(task, { team = loadTeam(task.team), boxes = realBoxes } = {}) {
  const marker = `_yano-${String(task.id).replaceAll(".", "-")}-`;
  const roles = Object.keys(team.agents ?? {});
  const roleOf = (name) => roles.filter((r) => name.includes(`${marker}${r}-`) || name.includes(`${marker}${r}.`)).sort((a, b) => b.length - a.length)[0];
  const found = [];
  if (team.container) {
    const script = 'for f in "$1"/sessions/*/*"$2"*.jsonl; do [ -f "$f" ] && { printf "\\036%s\\n" "${f##*/}"; cat "$f"; }; done; true';
    for (const role of roles) {
      const who = boxes.agentIdentity?.(task.team, role);
      if (!who) continue;
      // Container spento o sparito: il registro si fa lo stesso, senza quelle sessioni.
      const out = await boxes.docker(["exec", "-u", String(who.uid), boxes.boxName(task.team), "sh", "-c", script, "sh", who.agentDir, `${marker}${role}-`], { timeout: 60_000 }).catch(() => "");
      for (const chunk of String(out).split("\x1e").slice(1)) {
        const [name, ...rest] = chunk.split("\n");
        found.push({ role, file: name, text: rest.join("\n") });
      }
    }
  }
  const walk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])) : []);
  for (const agentDir of [path.join(HOME, "agent"), path.join(HOME, "sandbox")]) {
    for (const file of walk(agentDir)) {
      const name = path.basename(file);
      if (!name.endsWith(".jsonl") || !name.includes(marker)) continue;
      const role = roleOf(name);
      if (role) found.push({ role, file: name, text: fs.readFileSync(file, "utf8") });
    }
  }
  return found.sort((a, b) => a.file.localeCompare(b.file));
}

// Cose che di solito indicano uno spreco: chi analizza parte da qui.
export function signalsOf(sessions, history) {
  const calls = sessions.flatMap((s) => s.events.filter((e) => e.type === "tool").map((e) => ({ ...e, role: s.role })));
  const group = (key) => {
    const seen = new Map();
    for (const c of calls) {
      const k = key(c);
      if (!k) continue;
      seen.set(k, [...(seen.get(k) ?? []), c]);
    }
    return [...seen.values()].filter((list) => list.length > 2).sort((a, b) => b.length - a.length).slice(0, 15).map((list) => ({ times: list.length, role: list[0].role, tool: list[0].tool, args: list[0].args.slice(0, 200) }));
  };
  const tools = {};
  for (const c of calls) {
    const t = (tools[c.tool] ??= { calls: 0, errors: 0, ms: 0, resultChars: 0 });
    t.calls++;
    t.errors += c.error ? 1 : 0;
    t.ms += c.durationMs ?? 0;
    t.resultChars += c.resultChars ?? 0;
  }
  const count = (type) => history.filter((h) => h.type === type).length;
  return {
    tools,
    repeatedCalls: group((c) => `${c.role} ${c.tool} ${c.args}`),
    failedCalls: calls.filter((c) => c.error).slice(-30).map((c) => ({ at: c.at, role: c.role, tool: c.tool, args: c.args.slice(0, 200), output: (c.output ?? "").slice(-400) })),
    slowCalls: [...calls].filter((c) => (c.durationMs ?? 0) > 60_000).sort((a, b) => b.durationMs - a.durationMs).slice(0, 20).map((c) => ({ role: c.role, tool: c.tool, args: c.args.slice(0, 200), minutes: Math.round(c.durationMs / 6000) / 10 })),
    bigResults: [...calls].filter((c) => (c.resultChars ?? 0) > 20_000).sort((a, b) => b.resultChars - a.resultChars).slice(0, 10).map((c) => ({ role: c.role, tool: c.tool, args: c.args.slice(0, 200), chars: c.resultChars })),
    deliveries: count("deliver"),
    rejections: history.filter((h) => h.type === "deliver" && h.verdict === "failed").length,
    escalations: count("escalation"),
    blocked: count("blocked"),
    retries: count("retry"),
    waitingForHeavyTests: count("heavy_wait"),
  };
}

const totals = (sessions) => sessions.reduce((t, s) => {
  t.inferences += s.inferences;
  t.compactions += s.compactions;
  for (const [k, v] of Object.entries(s.tokens)) t[k] += v;
  return t;
}, { inferences: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, compactions: 0 });

const deep = (value, secrets) => (typeof value === "string" ? redact(value, secrets) : Array.isArray(value) ? value.map((v) => deep(v, secrets)) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(v, secrets)])) : value);

export async function buildTaskLog(task, { texts, team, boxes } = {}) {
  const sessions = (texts ?? (await sessionTexts(task, { team, boxes }))).map(({ role, file, text }) => ({ role, file, ...parseSession(text) }));
  const history = task.history ?? task.log ?? [];
  const steps = Object.fromEntries(Object.entries(task.steps ?? {}).map(([id, s]) => [id, { status: s.status, round: s.round, deliveries: s.deliveries, escalations: s.escalations, rejected: s.rejected, models: s.authorModels, usage: s.usage, summary: s.summary }]));
  const log = {
    format: "yano-tasklog/1",
    generatedAt: new Date().toISOString(),
    howToRead: "history = what the engine decided, in order. sessions = what each agent did (prompt received, replies, every tool call with duration and errors). signals = likely waste: repeated, failed, slow and oversized calls. Use it to find how to make the yano engine faster and cheaper.",
    task: { id: task.id, title: task.title, brief: cut(task.description ?? "", 6000), team: task.team, playbook: task.playbook?.name ?? task.playbook, status: task.status, project: task.root, createdAt: task.createdAt, lastEventAt: history.at(-1)?.at, activeMinutes: Math.round((task.activeMs ?? 0) / 60000), usage: task.usage },
    totals: totals(sessions),
    signals: signalsOf(sessions, history),
    steps,
    history,
    sessions,
  };
  return deep(log, known());
}

export async function saveTaskLog(task, options) {
  const log = await buildTaskLog(task, options);
  fs.mkdirSync(TASKLOG_DIR, { recursive: true, mode: 0o700 });
  // Non si sostituisce un registro completo con uno senza sessioni (container spento, volumi puliti).
  let before = null;
  try { before = readJson(tasklogFile(task.id)); } catch {}
  if (before?.sessions?.length > log.sessions.length) Object.assign(log, { sessions: before.sessions, totals: before.totals, signals: before.signals });
  writeJson(tasklogFile(task.id), log);
  fs.chmodSync(tasklogFile(task.id), 0o600);
  return { file: tasklogFile(task.id), log };
}

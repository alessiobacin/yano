// Richieste ricorrenti all'orchestratore. Nessun LLM: solo un calendario (cron a 5 campi, ora locale).
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson, writeJson } from "./config.mjs";

export const file = path.join(HOME, "recurring.json");
export const list = () => (fs.existsSync(file) ? readJson(file) : []);
const save = (items) => writeJson(file, items);

const FIELDS = [[0, 59, "minuti"], [0, 23, "ore"], [1, 31, "giorno del mese"], [1, 12, "mese"], [0, 7, "giorno della settimana"]];

function field(text, [min, max, name]) {
  const values = new Set();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`orario non valido (${name}): ${part}`);
    const [, all, from, to, step] = m;
    const a = all === "*" ? min : Number(from);
    const b = all === "*" ? max : to !== undefined ? Number(to) : step ? max : a;
    if (a < min || b > max || a > b || Number(step) === 0) throw new Error(`orario non valido (${name}): ${part}`);
    for (let v = a; v <= b; v += Number(step ?? 1)) values.add(v);
  }
  return values;
}

// "09:30" vale "ogni giorno alle 9:30".
export function normalize(when) {
  const daily = /^(\d{1,2}):(\d{2})$/.exec(String(when).trim());
  const expr = daily ? `${Number(daily[2])} ${Number(daily[1])} * * *` : String(when).trim().replace(/\s+/g, " ");
  if (expr.split(" ").length !== 5) throw new Error(`orario non valido: "${when}" (usa "HH:MM" oppure cron: minuti ore giorno mese giorno-settimana)`);
  parse(expr);
  return expr;
}

function parse(expr) {
  const parts = expr.split(" ");
  const [minute, hour, day, month, weekday] = parts.map((p, i) => field(p, FIELDS[i]));
  if (weekday.has(7)) weekday.add(0);
  return { minute, hour, day, month, weekday, anyDay: parts[2] === "*", anyWeekday: parts[4] === "*" };
}

// Prima occorrenza dopo `after`; null se non ne esiste (es. 30 febbraio).
export function next(expr, after) {
  const c = parse(expr);
  const hours = [...c.hour].sort((a, b) => a - b);
  const minutes = [...c.minute].sort((a, b) => a - b);
  for (let i = 0; i < 366 * 5; i++) {
    const d = new Date(after.getFullYear(), after.getMonth(), after.getDate() + i);
    if (!c.month.has(d.getMonth() + 1)) continue;
    const byDay = c.day.has(d.getDate());
    const byWeekday = c.weekday.has(d.getDay());
    // Come in cron: se sono indicati entrambi, basta uno dei due.
    const ok = c.anyDay ? byWeekday : c.anyWeekday ? byDay : byDay || byWeekday;
    if (!ok) continue;
    for (const h of hours) {
      for (const m of minutes) {
        const at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m);
        if (at > after) return at;
      }
    }
  }
  return null;
}

const find = (items, id) => {
  const item = items.find((r) => r.id === id);
  if (!item) throw new Error(`richiesta ricorrente sconosciuta: ${id}`);
  return item;
};

export function add(when, text, now = new Date()) {
  if (!text?.trim()) throw new Error("serve il testo della richiesta");
  const items = list();
  const n = Math.max(0, ...items.map((r) => Number(r.id.slice(1)))) + 1;
  const item = { id: `r${n}`, when: normalize(when), text: text.trim(), enabled: true, since: now.toISOString() };
  save([...items, item]);
  return item;
}

export function edit(id, { when, text, enabled }, now = new Date()) {
  const items = list();
  const item = find(items, id);
  if (text !== undefined) {
    if (!text.trim()) throw new Error("serve il testo della richiesta");
    item.text = text.trim();
  }
  if (when !== undefined) item.when = normalize(when);
  if (enabled !== undefined) item.enabled = !!enabled;
  // Cambiare orario o riattivare non deve far partire occorrenze passate.
  if (when !== undefined || enabled) item.since = now.toISOString();
  save(items);
  return item;
}

export function remove(id) {
  const items = list();
  find(items, id);
  save(items.filter((r) => r.id !== id));
}

export function runNow(id) {
  const items = list();
  find(items, id).now = true;
  save(items);
}

export const nextRun = (item) => (item.enabled ? next(item.when, new Date(item.since)) : null);

// Le occorrenze perse (Mac spento o in stop) si recuperano una volta sola.
export const due = (now = new Date()) => list().filter((r) => r.now || (r.enabled && (nextRun(r) ?? Infinity) <= now));

export function ran(id, now = new Date()) {
  const items = list();
  const item = items.find((r) => r.id === id);
  if (!item) return;
  delete item.now;
  item.since = item.lastRun = now.toISOString();
  save(items);
}

export const describe = (r) => {
  const at = nextRun(r);
  return `${r.id}  ${r.when.padEnd(14)} ${r.enabled ? `prossima: ${at ? at.toLocaleString("it-IT", { dateStyle: "short", timeStyle: "short" }) : "mai"}` : "sospesa"}\n    ${r.text}`;
};

// Accesso di un team a un server della cassaforte, concesso da Telegram. Il codice lo genera e lo controlla il
// motore: nessun modello lo vede, quindi nessun modello può darsi un permesso da solo (t224, 29/12: «Concedi
// accesso» scritto su Telegram e nessuno che potesse farlo). Il codice vale una volta, 24 ore, 5 tentativi in tutto.
import { randomInt, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson, writeJson } from "./config.mjs";

export const TTL_MS = 24 * 60 * 60_000;
export const MAX_TRIES = 5;
const REMIND_MS = 12 * 60 * 60_000;
const fileOf = (home) => path.join(home, "access.json");

const load = (home) => { try { return { open: [], tries: 0, ...readJson(fileOf(home)) }; } catch { return { open: [], tries: 0 }; } };
const save = (home, state) => { writeJson(fileOf(home), state); fs.chmodSync(fileOf(home), 0o600); };
const oneLine = (s, max) => String(s ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** `ACCESSO 123456` e niente altro: una frase che contiene il codice non concede nulla. */
export const parseCode = (text) => /^\s*accesso\s+(\d{6})\s*$/i.exec(String(text ?? ""))?.[1] ?? null;

/** Registra la richiesta. `fresh` è falso se è già stata mandata da poco: non si riscrive a ogni giro. */
export function ask({ team, roles, name, taskId = null, why = "" }, { home = HOME, now = Date.now() } = {}) {
  const state = load(home);
  state.open = state.open.filter((r) => now - r.at < TTL_MS);
  const found = state.open.find((r) => r.team === team && r.name === name);
  if (found) {
    found.roles = [...new Set([...found.roles, ...roles])];
    found.taskId = taskId ?? found.taskId;
    const fresh = now - found.sentAt > REMIND_MS;
    if (fresh) found.sentAt = now;
    save(home, state);
    return { request: found, fresh };
  }
  let code;
  do code = String(randomInt(0, 1_000_000)).padStart(6, "0"); while (state.open.some((r) => r.code === code));
  const request = { code, team, roles: [...new Set(roles)], name, taskId, why: oneLine(why, 200), at: now, sentAt: now };
  state.open.push(request);
  // I tentativi sbagliati si contano sulle richieste aperte: una nuova serie riparte da zero.
  if (state.open.length === 1) state.tries = 0;
  save(home, state);
  return { request, fresh: true };
}

/** Controlla un codice. Dopo troppi errori tutti i codici aperti decadono. */
export function redeem(code, { home = HOME, now = Date.now() } = {}) {
  const state = load(home);
  state.open = state.open.filter((r) => now - r.at < TTL_MS);
  if (!state.open.length) { save(home, state); return { ok: false, error: "nessuna richiesta di accesso aperta" }; }
  const given = Buffer.from(String(code));
  const hit = state.open.find((r) => { const b = Buffer.from(r.code); return b.length === given.length && timingSafeEqual(b, given); });
  if (!hit) {
    state.tries += 1;
    if (state.tries >= MAX_TRIES) { state.open = []; state.tries = 0; save(home, state); return { ok: false, error: "troppi codici sbagliati: richieste annullate" }; }
    save(home, state);
    return { ok: false, error: `codice non valido (${MAX_TRIES - state.tries} tentativi rimasti)` };
  }
  state.open = state.open.filter((r) => r !== hit);
  save(home, state);
  return { ok: true, request: hit };
}

/** L'accesso è arrivato per un'altra strada (terminale): il codice non serve più. */
export function drop(team, name, { home = HOME } = {}) {
  const state = load(home);
  const left = state.open.filter((r) => !(r.team === team && r.name === name));
  if (left.length !== state.open.length) save(home, { ...state, open: left });
}

/** Le richieste ancora valide (per rimandare il messaggio). */
export const pending = ({ home = HOME, now = Date.now() } = {}) => load(home).open.filter((r) => now - r.at < TTL_MS);

export const allowCommands = (team, roles, name) => roles.map((r) => `yano vault allow ${team}/${r} ${name}`);

/** Il messaggio: cosa chiede, quanto può fare, come dire sì. Corto e leggibile da solo. */
export function askText(r, { full = false, telegram = true } = {}) {
  return [
    `yano: ${r.team} chiede accesso a ${r.name}${r.taskId ? ` (${r.taskId})` : ""}.`,
    full ? "Permesso: gestione completa (operazioni delicate sempre con backup e tuo sì)." : "Permesso: utente deploy.",
    r.why ? `Per: ${r.why}` : "",
    telegram ? `Sì → rispondi: ACCESSO ${r.code}\nNo → ignora (scade in 24 ore).` : `Sì → dal terminale: ${allowCommands(r.team, r.roles, r.name).join("; ")}`,
  ].filter(Boolean).join("\n");
}

/** I server della cassaforte nominati in un testo (nome intero, maiuscole indifferenti). */
export function mentioned(text, names) {
  const t = String(text ?? "");
  return names.filter((n) => new RegExp(`(^|[^A-Za-z0-9_-])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_-])`, "i").test(t));
}

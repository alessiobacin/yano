// Avvisi su Telegram quando non sei al Mac: domande dell'orchestratore e problemi.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson, writeJson } from "./config.mjs";

export const configFile = path.join(HOME, "telegram.json");
export const readConfig = () => (fs.existsSync(configFile) ? readJson(configFile) : null);
export function writeConfig(config) {
  writeJson(configFile, config);
  fs.chmodSync(configFile, 0o600);
}

const DEFAULT_AWAY_MIN = 5;
const sh = (...args) => execFileSync("ioreg", args, { encoding: "utf8", timeout: 5000 });

// Assente = schermo bloccato, oppure nessun tasto o movimento del mouse da un po'.
export function parsePresence(hid, root, awayMin = DEFAULT_AWAY_MIN) {
  const idle = Number(/"HIDIdleTime"\s*=\s*(\d+)/.exec(hid)?.[1] ?? 0) / 1e9;
  const locked = /<key>(IOConsoleLocked|CGSSessionScreenIsLocked)<\/key>\s*<true\/>/.test(root);
  return { away: locked || idle >= awayMin * 60, locked, idleSeconds: Math.round(idle) };
}

export function presence(awayMin = readConfig()?.awayMin ?? DEFAULT_AWAY_MIN) {
  if (process.platform !== "darwin") return { away: false, locked: false, idleSeconds: 0 };
  return parsePresence(sh("-c", "IOHIDSystem", "-d4"), sh("-n", "Root", "-d1", "-a"), awayMin);
}

// L'indirizzo contiene il token: non deve mai finire in un errore o nei log.
const clean = (token, s) => String(s).split(token).join("***").replace(/https?:\/\/\S+/g, "***");
function telegramError(method, reason, token, extra = {}) {
  const err = new Error(clean(token, `Telegram ${method}: ${reason}`));
  return Object.assign(err, { method, reason: clean(token, reason) }, extra);
}

// Il motivo vero (timeout, rete, status) finisce nel messaggio; nessuna riprova qui: è la primitiva.
export async function telegram(token, method, body, { fetcher = fetch, timeoutMs = 20_000, baseUrl = "https://api.telegram.org" } = {}) {
  let r;
  try {
    r = await fetcher(`${baseUrl}/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    const code = err?.cause?.code ?? err?.name ?? "sconosciuto";
    throw telegramError(method, timedOut ? `timeout dopo ${Math.round(timeoutMs / 1000)}s` : `rete: ${code}`, token, { code });
  }
  const data = await r.json().catch(() => ({}));
  if (data.ok) return data.result;
  const description = data.description ? ` ${data.description}` : "";
  const retryAfter = data.parameters?.retry_after ?? data.retry_after;
  const hint = r.status === 409 ? " (un altro processo usa lo stesso bot)" : retryAfter ? ` (retry_after ${retryAfter})` : "";
  throw telegramError(method, `${r.status}${description}${hint}`, token, { status: r.status, retryAfter });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function send(text, { config = readConfig, fetcher, baseUrl, pause = sleep } = {}) {
  const current = config();
  if (!current) throw new Error("Telegram non configurato (yano telegram setup)");
  // Telegram taglia a 4096 caratteri: splitText spezza senza perdere niente e senza tetto complessivo.
  for (const block of splitText(text)) {
    for (let attempt = 1; ; attempt++) {
      try {
        await telegram(current.token, "sendMessage", { chat_id: current.chatId, text: block }, { fetcher, baseUrl });
        break;
      } catch (err) {
        // shortcut: oltre ~15 s di buio l'invio diretto si arrende; l'avviso in attesa resta al notificatore, che ritenta a ogni tick.
        if (attempt > 4) throw err;
        await pause(Math.min(err.retryAfter ? err.retryAfter * 1000 : 1000 * 2 ** (attempt - 1), 60_000));
      }
    }
  }
}

// Blocchi di al più `max` caratteri: righe intere finché ci stanno, una riga più lunga di `max`
// spezzata duramente. La concatenazione dei blocchi, senza separatori aggiunti, è il testo in ingresso.
export function splitText(text, max = 4000) {
  const blocks = [];
  let cur = "";
  const flush = () => {
    if (cur) blocks.push(cur);
    cur = "";
  };
  const lines = String(text ?? "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i] + (i < lines.length - 1 ? "\n" : "");
    if (!line) continue;
    if (line.length > max) {
      flush();
      while (line.length > max) {
        blocks.push(line.slice(0, max));
        line = line.slice(max);
      }
      cur = line;
      continue;
    }
    if (cur.length + line.length > max) flush();
    cur += line;
  }
  flush();
  return blocks;
}

// Un guasto: una riga all'inizio e una al ritorno, niente righe a ogni tentativo.
export function createOutageLog(log, now = Date.now) {
  let since = null;
  return {
    fail(where, reason, retryMs) {
      if (since !== null) return false;
      since = now();
      log(`telegram: guasto (${where}): ${reason}${retryMs ? ` — riprovo fra ${Math.round(retryMs / 1000)}s` : ""}`);
      return true;
    },
    recovered() {
      if (since === null) return;
      const ms = now() - since;
      since = null;
      log(`telegram: di nuovo raggiungibile dopo ${Math.round(ms / 1000)}s`);
    },
  };
}

// Un avviso resta in attesa finché non è risolto; parte appena risulti assente.
export function createNotifier({ configured = () => !!readConfig(), away = () => presence().away, deliver = send, now = Date.now, repeatMs = 30 * 60_000, log = console.log } = {}) {
  const pending = new Map();
  const sent = new Map();
  const outage = createOutageLog(log, now);
  let busy = false;
  const flush = async () => {
    if (busy || !pending.size || !configured()) return;
    busy = true;
    try {
      if (!away()) return;
      for (const [key, notice] of [...pending]) {
        const last = sent.get(key);
        // Stesso avviso: non si ripete prima di mezz'ora.
        if (last && last.text === notice.text && now() - last.at < repeatMs) {
          pending.delete(key);
          continue;
        }
        await deliver(notice.text);
        outage.recovered();
        sent.set(key, { text: notice.text, at: now() });
        if (pending.get(key) === notice) pending.delete(key);
        log(`telegram: avviso inviato (${key})`);
      }
    } catch (err) {
      outage.fail(err.method ?? "sendMessage", err.reason ?? err.message);
    } finally {
      busy = false;
    }
  };
  return {
    flush,
    raise(key, text) {
      pending.set(key, { text });
      return flush();
    },
    clear: (key) => void pending.delete(key),
    keepOnly(prefix, keys) {
      for (const key of pending.keys()) if (key.startsWith(prefix) && !keys.has(key.slice(prefix.length))) pending.delete(key);
    },
    pending: () => [...pending.keys()],
  };
}

// Una domanda ha un punto interrogativo vero: non quelli di codice e indirizzi.
export const isQuestion = (text) => /\?(?=[\s)"'»*_]|$)/m.test(String(text).replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+/g, " "));

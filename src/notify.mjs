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
export async function telegram(token, method, body, { fetcher = fetch, timeoutMs = 20_000 } = {}) {
  let r;
  try {
    r = await fetcher(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new Error("Telegram non raggiungibile");
  }
  const data = await r.json().catch(() => ({}));
  if (!data.ok) throw new Error(`Telegram: ${data.description ?? r.status}`);
  return data.result;
}

export async function send(text) {
  const config = readConfig();
  if (!config) throw new Error("Telegram non configurato (yano telegram setup)");
  // Telegram taglia a 4096 caratteri: i messaggi lunghi si spezzano.
  for (let i = 0; i < Math.min(text.length, 16_000); i += 4000) await telegram(config.token, "sendMessage", { chat_id: config.chatId, text: text.slice(i, i + 4000) });
}

// Un avviso resta in attesa finché non è risolto; parte appena risulti assente.
export function createNotifier({ configured = () => !!readConfig(), away = () => presence().away, deliver = send, now = Date.now, repeatMs = 30 * 60_000, log = console.log } = {}) {
  const pending = new Map();
  const sent = new Map();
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
        sent.set(key, { text: notice.text, at: now() });
        if (pending.get(key) === notice) pending.delete(key);
        log(`telegram: avviso inviato (${key})`);
      }
    } catch (err) {
      log(`telegram: ${err.message}`);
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

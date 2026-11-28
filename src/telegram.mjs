// Risposte da Telegram: ascolta solo la tua chat e passa i messaggi all'orchestratore.
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson, writeJson } from "./config.mjs";
import { readConfig, telegram } from "./notify.mjs";

const offsetFile = path.join(HOME, "telegram-offset.json");
const STALE_SECONDS = 15 * 60;

export async function handleUpdate(update, { chatId, api, reply, now = Date.now, log = console.log }) {
  const m = update.message;
  if (!m) return;
  // Chiunque può scrivere al bot: vale solo la tua chat privata.
  if (m.chat?.type !== "private" || m.chat.id !== chatId || m.from?.id !== chatId) return log("telegram: messaggio di uno sconosciuto ignorato");
  if (now() / 1000 - m.date > STALE_SECONDS) return reply("Questo messaggio è arrivato mentre ero spento: se vale ancora, rimandalo.");
  if (!m.text) return reply("Per ora leggo solo il testo.");
  if (m.text === "/start") return reply("yano: scrivimi qui e parlo con l'orchestratore.");
  try {
    await api.telegram(m.text);
  } catch (err) {
    await reply(`Non consegnato: ${err.message}`);
  }
}

export function startTelegram(api, { log = console.log, call = telegram, config = readConfig, idleMs = 10_000 } = {}) {
  let stopped = false;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms).unref());
  const loop = async () => {
    while (!stopped) {
      const current = config();
      if (!current) {
        await wait(idleMs);
        continue;
      }
      const reply = (text) => call(current.token, "sendMessage", { chat_id: current.chatId, text });
      try {
        const saved = fs.existsSync(offsetFile) ? readJson(offsetFile) : null;
        const bot = current.token.split(":")[0];
        if (saved?.bot !== bot) {
          // Prima volta con questo bot: i messaggi già in coda (quelli della configurazione) si saltano.
          const [last] = await call(current.token, "getUpdates", { offset: -1, timeout: 0 });
          writeJson(offsetFile, { bot, offset: last ? last.update_id + 1 : 0 });
          continue;
        }
        const updates = await call(current.token, "getUpdates", { offset: saved.offset, timeout: 25, allowed_updates: ["message"] }, { timeoutMs: 40_000 });
        for (const update of updates) {
          if (stopped) return;
          // Prima si segna come letto: dopo un crash non si esegue due volte.
          writeJson(offsetFile, { bot, offset: update.update_id + 1 });
          await handleUpdate(update, { chatId: current.chatId, api, reply, log });
        }
      } catch (err) {
        log(`telegram: ${err.message}`);
        await wait(idleMs);
      }
    }
  };
  loop();
  return { stop: () => void (stopped = true) };
}

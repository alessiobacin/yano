// Risposte da Telegram: ascolta solo la tua chat e passa i messaggi all'orchestratore.
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson, writeJson } from "./config.mjs";
import { collect, telegramText } from "./pending.mjs";
import { createOutageLog, readConfig, splitText, telegram } from "./notify.mjs";

const offsetFile = path.join(HOME, "telegram-offset.json");
const NOTE_MAX = 500;

/**
 * Le decisioni sul rilascio da Telegram (contratto t67, C): deterministiche, mai inoltrate
 * all'orchestratore. `null` = non è un comando di rilascio.
 */
export function parseReleaseCommand(text) {
  const line = String(text ?? "").trim();
  const m = /^\/rilascio(?:\s+(ok|no))?(?:\s+(\S+))?(?:\s+([\s\S]*))?$/i.exec(line);
  if (!m) return null;
  const [, verb, id, rest = ""] = m;
  if (!verb) return { error: "Usage: /rilascio ok <task> | /rilascio no <task> <note>" };
  const taskId = /^t\d+$/i.test(id ?? "") ? id.toLowerCase() : null;
  if (!taskId) return { error: "The task is required: /rilascio ok t42 | /rilascio no t42 <note>" };
  const note = rest.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();
  if (note.length > NOTE_MAX) return { error: `Nota troppo lunga (massimo ${NOTE_MAX} caratteri)` };
  if (verb.toLowerCase() === "ok") return { ok: true, taskId, note };
  if (!note) return { error: `The note is required: /rilascio no ${taskId} <what is wrong>` };
  return { ok: false, taskId, note };
}
const STALE_SECONDS = 15 * 60;
const RETRY_MAX = 60_000;

export async function handleUpdate(update, { chatId, api, reply, pending = () => telegramText(collect().waiting), now = Date.now, log = console.log, attempt = 1, decide }) {
  const m = update.message;
  if (!m) return;
  // Chiunque può scrivere al bot: vale solo la tua chat privata.
  if (m.chat?.type !== "private" || m.chat.id !== chatId || m.from?.id !== chatId) return log("telegram: message from a stranger ignored");
  if (now() / 1000 - m.date > STALE_SECONDS) return reply("Questo messaggio è arrivato mentre ero spento: se vale ancora, rimandalo.");
  if (!m.text) return reply("Per ora leggo solo il testo.");
  // Le decisioni sul rilascio le prende il codice: non passano dall'orchestratore.
  const release = parseReleaseCommand(m.text);
  if (release) {
    if (release.error) return reply(release.error);
    try {
      const out = await (decide ? decide(release) : api.release(release));
      return reply(typeof out === "string" ? out : `Rilascio ${release.ok ? "approvato" : "rifiutato"} per ${release.taskId}.`);
    } catch (err) {
      return reply(`Rilascio non registrato: ${err.message}`);
    }
  }
  if (m.text === "/start") return reply("yano: scrivimi qui e parlo con l'orchestratore.");
  // Lo stesso elenco della CLI, spezzato come `send`: non passa dall'orchestratore.
  if (m.text === "/pending") {
    for (const block of splitText(pending())) await reply(block);
    return;
  }
  try {
    await api.telegram(m.text);
  } catch (err) {
    // L'avviso all'utente si manda una volta sola: chi riprova è il ciclo, non lui.
    if (attempt === 1) {
      try {
        await reply(`Non consegnato: ${err.message} (riprovo)`);
      } catch {}
    }
    throw err;
  }
}

export function startTelegram(api, { log = console.log, call = telegram, config = readConfig, idleMs = 10_000, now = Date.now, sleep } = {}) {
  let stopped = false;
  let release;
  const stoppedP = new Promise((r) => (release = r));
  const timers = new Set();
  const pause = sleep ?? ((ms) => new Promise((done) => {
    const t = setTimeout(() => (timers.delete(t), done()), ms);
    timers.add(t);
  }));
  const wait = (ms) => (stopped ? Promise.resolve() : Promise.race([pause(ms), stoppedP]));
  const outage = createOutageLog(log, now);
  // Un update che fallisce sempre tiene ferma la chat: si ritenta senza perdere niente.
  const deliver = async (update, ctx) => {
    let since = 0;
    for (let attempt = 1; ; attempt++) {
      try {
        await handleUpdate(update, { ...ctx, attempt });
        if (attempt > 1) log(`telegram: answer delivered after ${attempt} attempts (${Math.round((now() - since) / 1000)}s)`);
        return true;
      } catch (err) {
        if (attempt === 1) {
          since = now();
          log(`telegram: answer not delivered: ${err.message} — retrying`);
        }
        await wait(Math.min(RETRY_MAX, 5000 * 2 ** (attempt - 1)));
        if (stopped) return false;
      }
    }
  };

  const loop = async () => {
    let failures = 0;
    while (!stopped) {
      const current = config();
      if (!current) {
        await wait(idleMs);
        continue;
      }
      const reply = (text) => call(current.token, "sendMessage", { chat_id: current.chatId, text });
      const bot = current.token.split(":")[0];
      const polledAt = now();
      let updates;
      try {
        const saved = fs.existsSync(offsetFile) ? readJson(offsetFile) : null;
        if (saved?.bot !== bot) {
          // Prima volta con questo bot: i messaggi già in coda (quelli della configurazione) si saltano.
          const [last] = await call(current.token, "getUpdates", { offset: -1, timeout: 0 });
          writeJson(offsetFile, { bot, offset: last ? last.update_id + 1 : 0 });
          continue;
        }
        updates = await call(current.token, "getUpdates", { offset: saved.offset, timeout: 25, allowed_updates: ["message"] }, { timeoutMs: 40_000 });
        outage.recovered();
        failures = 0;
      } catch (err) {
        const ms = Math.min(RETRY_MAX, 2000 * 2 ** failures++);
        outage.fail(err.method ?? "getUpdates", err.reason ?? err.message, ms);
        await wait(ms);
        continue;
      }
      // La freschezza si riferisce a quando il lotto è arrivato: una volta per lotto, i retry non la spostano.
      const pickedAt = now();
      const ctx = { chatId: current.chatId, api, reply, log, now: () => pickedAt };
      for (const update of updates) {
        if (stopped) return;
        if (!(await deliver(update, ctx))) return;
        // Si segna come letto solo dopo: dopo un crash si riesegue, non si perde.
        writeJson(offsetFile, { bot, offset: update.update_id + 1 });
      }
      // Risposte immediate non devono far girare il ciclo a vuoto.
      const elapsed = now() - polledAt;
      if (elapsed < 1000) await wait(1000 - elapsed);
    }
  };
  loop();
  return {
    stop: () => {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      release();
    },
  };
}

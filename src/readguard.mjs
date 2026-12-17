// Letture del codice: l'agente non deve rimandarsi lo stesso testo né leggere file interi enormi.
// Solo logica; l'estensione è l'adattatore. Nato da t95: 382 read (600k token) e 251 grep (370k) in un passo.
import fs from "node:fs";
import path from "node:path";

export const READ_MAX_LINES = 300; // read senza limite su un file più lungo: si leggono le prime 300 righe
export const GREP_MAX_LINES = 60;

/** Stato per incarico: si azzera a ogni incarico e a ogni compattazione (dopo il riassunto il testo non c'è più). */
export function createReadGuard({ cwd = process.cwd(), stat = (f) => fs.statSync(f), lines = (f) => fs.readFileSync(f, "utf8").split("\n").length } = {}) {
  let seen = new Map();
  const abs = (p) => path.resolve(cwd, String(p ?? ""));
  return {
    reset() { seen = new Map(); },
    /** Prima della chiamata: { block, reason } per una rilettura inutile, altrimenti eventuale nota; può impostare input.limit. */
    beforeRead(input = {}) {
      const file = abs(input.path);
      let st;
      try { st = stat(file); } catch { return {}; }
      const key = `${file}|${input.offset ?? 1}|${input.limit ?? "all"}`;
      const prev = seen.get(key);
      if (prev && prev === st.mtimeMs) {
        return { block: true, reason: `Hai già letto ${input.path} (stesso intervallo) in questo incarico e il file non è cambiato: usa quanto hai già letto. Se ti serve un'altra parte usa offset/limit.` };
      }
      seen.set(key, st.mtimeMs);
      if (input.limit == null && input.offset == null) {
        let n = 0;
        try { n = lines(file); } catch { n = 0; }
        if (n > READ_MAX_LINES) {
          input.limit = READ_MAX_LINES;
          return { note: `[file di ${n} righe: lette le prime ${READ_MAX_LINES}. Per il resto usa offset/limit sulle righe che ti servono (la mappa del codice nell'incarico dà i numeri di riga) o grep -n.]` };
        }
      }
      return {};
    },
  };
}

/** Risultato di grep troppo lungo: le prime righe e l'invito a restringere. null se va bene così. */
export function shortenGrep(text, max = GREP_MAX_LINES) {
  const lines = String(text).split("\n");
  if (lines.length <= max) return null;
  return [...lines.slice(0, max - 5), `[… ${lines.length - (max - 5)} righe omesse: restringi il pattern o il percorso, oppure aggiungi -l per avere solo i file]`].join("\n");
}

// Email: il broker legge il codice dalla casella dichiarata, solo dal mittente dichiarato
// ed entro maxAgeSec. Zero codici o codici ambigui: il login si ferma, non si sceglie.
import { YError } from '../errors.mjs';
import { extractCode, senderMatches } from './rules.mjs';
import { fetchMail } from './imap.mjs';

const defaultImap = { fetchMail };

/** `imap` è iniettabile: i test usano un server IMAP finto in locale. */
export async function fetchEmailCode({ cfg, now = Date.now(), imap = defaultImap }) {
  let messages;
  try {
    messages = await imap.fetchMail({ cfg, since: new Date(now - cfg.maxAgeSec * 1000) });
  } catch (e) {
    // il messaggio dell'upstream può contenere la password: non si propaga mai
    throw e instanceof YError ? e : new YError('MFA_RESOLVER_FAILED', 'lettura IMAP non riuscita');
  }
  const codes = new Set();
  for (const msg of messages) {
    if (!senderMatches(cfg.from, msg?.from)) continue;
    const at = msg?.date instanceof Date ? msg.date.getTime() : Number.NaN;
    // email più vecchia di maxAgeSec: ignorata (data illeggibile: si scarta per prudenza)
    if (!Number.isFinite(at) || now - at > cfg.maxAgeSec * 1000 || at - now > 60_000) continue;
    const found = extractCode(msg.text, cfg.codePattern);
    if (found.ambiguous) throw new YError('MFA_CODE_AMBIGUOUS', 'più codici distinti nella posta: non scelgo a caso');
    if (found.code) codes.add(found.code);
  }
  if (codes.size > 1) throw new YError('MFA_CODE_AMBIGUOUS', 'più codici distinti nella posta: non scelgo a caso');
  if (!codes.size) throw new YError('MFA_CODE_NOT_FOUND', 'nessun codice trovato nella posta entro il tempo previsto');
  return { code: [...codes][0] };
}

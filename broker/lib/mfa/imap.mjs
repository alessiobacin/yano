// Client IMAP minimo (sola lettura): TLS obbligatorio, si cerca e si scarica solo la posta
// del mittente dichiarato. Nessuna scrittura, nessuna cartella diversa da quella scelta.
import tls from 'node:tls';
import { YError } from '../errors.mjs';

const TIMEOUT_MS = 20000;

function quote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function imapDate(date) {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${String(date.getUTCDate()).padStart(2, '0')}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()}`;
}

/** Corpo codificato (base64/quoted-printable) o testo semplice: basta per i codici via email. */
function bodyText(raw) {
  const split = raw.indexOf('\r\n\r\n');
  const head = split < 0 ? '' : raw.slice(0, split);
  const body = split < 0 ? raw : raw.slice(split + 4);
  const enc = /content-transfer-encoding:\s*([\w-]+)/i.exec(head)?.[1]?.toLowerCase();
  if (enc === 'base64') {
    try {
      return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
    } catch {
      return body;
    }
  }
  if (enc === 'quoted-printable') {
    return body
      .replace(/=\r?\n/g, '')
      .replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
  return body;
}

function headerValue(head, name) {
  const re = new RegExp(`^${name}:\\s*(.*(?:\\r?\\n[ \\t].*)*)`, 'im');
  const m = re.exec(head);
  return m ? m[1].replace(/\r?\n[ \t]+/g, ' ').trim() : null;
}

/** Interpreta la risposta dell'upstream fino alla riga del tag: gestisce i literal `{n}`. */
function makeReader(socket) {
  let buf = Buffer.alloc(0);
  let done = false;
  let waiters = [];
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (const w of waiters.splice(0)) w();
  });
  socket.on('close', () => {
    done = true;
    for (const w of waiters.splice(0)) w();
  });
  socket.on('error', () => {
    done = true;
    for (const w of waiters.splice(0)) w();
  });
  const tick = () => new Promise((r) => setImmediate(r));
  return async function readUntilTag(tag) {
    for (;;) {
      const parts = [];
      let at = 0;
      for (;;) {
        const lineEnd = buf.indexOf('\r\n', at);
        if (lineEnd < 0) break;
        const line = buf.slice(at, lineEnd).toString('utf8');
        const lit = /^.*\{(\d+)\}$/.exec(line);
        if (lit) {
          const size = Number(lit[1]);
          const start = lineEnd + 2;
          if (buf.length < start + size) break;
          parts.push({ line, literal: buf.slice(start, start + size).toString('utf8') });
          at = start + size;
          continue;
        }
        parts.push({ line });
        at = lineEnd + 2;
        if (line.startsWith(`${tag} `)) {
          buf = buf.slice(at);
          return parts;
        }
      }
      if (done) throw new YError('MFA_RESOLVER_FAILED', 'connessione IMAP chiusa');
      await new Promise((r) => {
        waiters.push(r);
        setTimeout(r, 50);
      });
      await tick();
    }
  };
}

function messageFrom(parts) {
  let uid = null;
  const raws = [];
  for (const p of parts) {
    const uidMatch = /UID (\d+)/.exec(p.line);
    if (uidMatch) uid = uidMatch[1];
    if (p.literal !== undefined) raws.push(p.literal);
  }
  return raws.map((raw) => {
    const head = raw.slice(0, Math.max(raw.indexOf('\r\n\r\n'), 0));
    return { uid, from: headerValue(head, 'from') ?? '', date: new Date(headerValue(head, 'date') ?? 0), text: bodyText(raw) };
  });
}

/** Connessione TLS verificata: IMAP in chiaro non è ammesso dal contratto. */
const defaultConnect = (port, host) => tls.connect({ host, port, servername: host, rejectUnauthorized: true });

/**
 * Scarica i messaggi del mittente dalla cartella dichiarata, dal giorno indicato.
 * `connect` è iniettabile solo per i test (che usano un server IMAP finto in locale).
 */
export async function fetchMail({ cfg, since, connect = defaultConnect, limit = 20 }) {
  const socket = connect(cfg.port, cfg.host);
  socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new YError('MFA_RESOLVER_FAILED', 'IMAP non risponde')));
  const read = makeReader(socket);
  const send = (line) => socket.write(`${line}\r\n`);
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    await read('*'); // saluto del server: nessun tag, si attende la prima riga
    const steps = [
      ['A1', `LOGIN ${quote(cfg.user)} ${quote(cfg.password)}`],
      ['A2', `SELECT ${quote(cfg.mailbox)}`],
      ['A3', `UID SEARCH SINCE ${imapDate(since)}`],
    ];
    let uids = [];
    for (const [tag, cmd] of steps) {
      send(`${tag} ${cmd}`);
      const parts = await read(tag);
      const last = parts[parts.length - 1].line;
      if (/^A\d+ (NO|BAD)/.test(last)) throw new YError('MFA_RESOLVER_FAILED', `IMAP: comando ${tag} rifiutato`);
      if (tag === 'A3') {
        const found = parts.find((p) => p.line.startsWith('* SEARCH'));
        uids = found ? found.line.replace('* SEARCH', '').trim().split(/\s+/).filter(Boolean) : [];
      }
    }
    if (!uids.length) return [];
    const wanted = uids.slice(-limit);
    send(`A4 UID FETCH ${wanted.join(',')} (BODY.PEEK[])`);
    const parts = await read('A4');
    if (/^A4 (NO|BAD)/.test(parts[parts.length - 1].line)) throw new YError('MFA_RESOLVER_FAILED', 'IMAP: FETCH rifiutato');
    send('A5 LOGOUT');
    return messageFrom(parts).sort((a, b) => a.date - b.date);
  } catch (e) {
    if (e instanceof YError) throw e;
    throw new YError('MFA_RESOLVER_FAILED', 'lettura IMAP non riuscita');
  } finally {
    socket.destroy();
  }
}

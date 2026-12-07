// Webhook del gateway SMS (adattatore per capcom6/android-sms-gateway, Apache-2.0):
// HMAC-SHA256 in esadecimale su corpo grezzo + X-Timestamp, dedup per messageId, codice monouso
// solo in memoria. Nessun valore esce da qui: né in risposta, né in un log.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { YError } from '../errors.mjs';
import { extractCode, senderMatches } from './rules.mjs';

const MAX_BODY = 64 * 1024;
// un codice in cache vive solo in memoria: chi ha il processo ha già la cassaforte
export function createSmsStore() {
  const codes = new Map(); // servizio → { code, expiresAt, used }
  const seen = new Map(); // servizio → Map(messageId → scadenza)
  return {
    put(service, code, ttlSec, now) {
      codes.set(service, { code, expiresAt: now + ttlSec * 1000, used: false });
    },
    take(service, now = Date.now()) {
      const entry = codes.get(service);
      if (!entry || entry.used) return null;
      if (entry.expiresAt <= now) {
        codes.delete(service);
        return null;
      }
      entry.used = true; // monouso: il primo che lo chiede lo consuma
      codes.delete(service);
      return entry.code;
    },
    // true se il messageId era già stato visto (replay della stessa consegna)
    alreadySeen(service, messageId, ttlSec, now) {
      let ids = seen.get(service);
      if (!ids) seen.set(service, (ids = new Map()));
      for (const [id, exp] of ids) if (exp <= now) ids.delete(id);
      if (ids.has(messageId)) return true;
      ids.set(messageId, now + ttlSec * 1000);
      return false;
    },
  };
}

function signatureOk(signingKey, raw, timestamp, signature) {
  if (typeof signature !== 'string' || !signature) return false;
  const expected = createHmac('sha256', signingKey).update(raw + timestamp).digest('hex');
  const got = signature.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(got) || got.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(expected, 'hex'));
}

function messagesOf(event) {
  const payload = event?.payload ?? {};
  if (Array.isArray(payload.messages)) return payload.messages;
  return [payload];
}

/**
 * Elabora un webhook. Restituisce sempre `{ ok: true }` a parte gli errori del contratto D.2.
 */
export function handleSmsHook({ service, raw, headers = {}, secrets = {}, store, now = Date.now() }) {
  const secret = secrets[service];
  // servizio non registrato o senza metodo sms: 404, senza rivelare quale delle due cose
  if (!secret?.mfa || secret.mfa.method !== 'sms') throw new YError('NOT_FOUND', 'servizio sconosciuto');
  const cfg = secret.mfa.sms;
  const timestamp = String(headers['x-timestamp'] ?? '');
  const signature = String(headers['x-signature'] ?? '');
  // firma assente/errata e timestamp fuori tolleranza hanno la stessa risposta, senza dettagli
  if (!signatureOk(cfg.signingKey, raw, timestamp, signature)) throw new YError('UNAUTHORIZED', 'firma non valida');
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts * 1000) > cfg.maxSkewSec * 1000) throw new YError('UNAUTHORIZED', 'timestamp fuori tolleranza');

  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY) throw new YError('BAD_REQUEST', 'body troppo grande');
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    throw new YError('BAD_REQUEST', 'JSON non valido');
  }
  // i codici del batch si valutano insieme: due codici distinti sono ambigui, non si sceglie l'ultimo
  const codes = new Set();
  for (const msg of messagesOf(event)) {
    const messageId = String(msg?.messageId ?? '');
    // replay della stessa consegna: idempotente, il codice già consumato non torna disponibile
    if (messageId && store.alreadySeen(service, messageId, cfg.codeTtlSec, now)) continue;
    // mittente non conforme: si ignora, non si rivela nulla
    if (!senderMatches(cfg.sender, msg?.sender)) continue;
    const found = extractCode(msg?.message, cfg.codePattern);
    // zero match o più codici nello stesso messaggio: nessun codice
    if (found.code) codes.add(found.code);
  }
  if (codes.size === 1) store.put(service, [...codes][0], cfg.codeTtlSec, now);
  return { ok: true };
}

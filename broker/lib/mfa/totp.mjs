// TOTP (RFC 6238) sopra HOTP (RFC 4226). Il seed vive solo nel vault cifrato e non esce mai.
import { createHmac } from 'node:crypto';
import { YError } from '../errors.mjs';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ALGORITHMS = new Set(['SHA1', 'SHA256', 'SHA512']);
const MIN_SEED_BYTES = 10; // sotto questa soglia il secondo fattore è indovinabile
const MAX_SEED_BYTES = 128;

/** Base32 (RFC 4648) rigoroso: solo l'alfabeto, senza spazi né padding misto. */
export function decodeBase32(value) {
  if (typeof value !== 'string') throw new YError('BAD_REQUEST', 'seed base32 non valido');
  const raw = value.trim().replace(/=+$/, '').toUpperCase();
  if (!raw) throw new YError('BAD_REQUEST', 'seed base32 non valido: vuoto');
  if (!/^[A-Z2-7]+$/.test(raw)) throw new YError('BAD_REQUEST', 'seed base32 non valido: caratteri fuori alfabeto');
  let bits = 0;
  let acc = 0;
  const out = [];
  for (const ch of raw) {
    acc = (acc << 5) | ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((acc >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const buf = Buffer.from(out);
  // il resto non allineato deve essere zero, altrimenti il seed non è canonico
  if (bits > 0 && (acc & ((1 << bits) - 1)) !== 0) throw new YError('BAD_REQUEST', 'seed base32 non valido: coda non canonica');
  return buf;
}

export function seedBytes(seed) {
  const buf = decodeBase32(seed);
  if (buf.length < MIN_SEED_BYTES) throw new YError('BAD_REQUEST', `seed troppo corto: almeno ${MIN_SEED_BYTES} byte`);
  if (buf.length > MAX_SEED_BYTES) throw new YError('BAD_REQUEST', `seed troppo lungo: massimo ${MAX_SEED_BYTES} byte`);
  return buf;
}

function hotp(key, counter, digits, algorithm) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algorithm.toLowerCase(), key).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const code = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(code % 10 ** digits).padStart(digits, '0');
}

/**
 * Codice TOTP per l'istante `at` (ms). T0=0, passo `period`, tolleranza ±1 passo solo in verifica.
 * `skewSteps` serve al login: si prova il passo corrente e i vicini, come fanno gli autenticatori.
 */
export function generateTotp({ seed, digits = 6, period = 30, algorithm = 'SHA1', at = Date.now(), stepOffset = 0 } = {}) {
  const alg = String(algorithm ?? 'SHA1').toUpperCase();
  if (!ALGORITHMS.has(alg)) throw new YError('BAD_REQUEST', `algoritmo non supportato: ${algorithm}`);
  if (!Number.isInteger(digits) || digits < 6 || digits > 10) throw new YError('BAD_REQUEST', 'digits deve essere tra 6 e 10');
  if (!Number.isInteger(period) || period < 1 || period > 3600) throw new YError('BAD_REQUEST', 'period non valido');
  const key = seedBytes(seed);
  const counter = Math.floor(at / 1000 / period) + stepOffset;
  if (counter < 0) throw new YError('BAD_REQUEST', 'istante non valido');
  return hotp(key, counter, digits, alg);
}

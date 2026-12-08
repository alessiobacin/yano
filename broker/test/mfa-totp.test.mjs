import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBase32, generateTotp } from '../lib/mfa/totp.mjs';

// RFC 4648 base32, per costruire i seed ASCII dell'Appendice B di RFC 6238
function b32(buf) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const byte of buf) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += A[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += A[(acc << (5 - bits)) & 31];
  return out;
}

const SEED1 = b32(Buffer.from('12345678901234567890', 'ascii')); // 20 byte
const SEED256 = b32(Buffer.from('12345678901234567890123456789012', 'ascii')); // 32 byte
const SEED512 = b32(Buffer.from('1234567890123456789012345678901234567890123456789012345678901234', 'ascii')); // 64 byte

// Vettori ufficiali RFC 6238, Appendice B (digits=8, period=30, T0=0)
const VECTORS = [
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];

test('totp: sei istanti RFC 6238 per SHA1, SHA256 e SHA512', () => {
  for (const [t, sha1, sha256, sha512] of VECTORS) {
    const at = t * 1000;
    assert.equal(generateTotp({ seed: SEED1, digits: 8, algorithm: 'SHA1', at }), sha1, `SHA1 T=${t}`);
    assert.equal(generateTotp({ seed: SEED256, digits: 8, algorithm: 'SHA256', at }), sha256, `SHA256 T=${t}`);
    assert.equal(generateTotp({ seed: SEED512, digits: 8, algorithm: 'SHA512', at }), sha512, `SHA512 T=${t}`);
  }
});

test('totp: default del contratto (6 cifre, 30 s) e codice sempre numerico', () => {
  const at = 1234567890 * 1000;
  const code = generateTotp({ seed: SEED1, at });
  assert.equal(code, '005924');
  assert.match(code, /^\d{6}$/);
});

test('totp: period diverso da 30 cambia il passo', () => {
  const a = generateTotp({ seed: SEED1, digits: 8, period: 60, at: 60 * 1000 });
  const b = generateTotp({ seed: SEED1, digits: 8, period: 30, at: 60 * 1000 });
  assert.notEqual(a, b);
});

test('totp: base32 malformato rifiutato (non solo la lunghezza)', () => {
  for (const bad of ['', 'ABC', 'AAAAAAAA1AAAAAAA', 'A AAAAAAAAAAAAAAA', '====', 42]) {
    assert.throws(() => decodeBase32(bad), /base32/, `seed rifiutato: ${String(bad)}`);
  }
  assert.equal(decodeBase32('MZXW6YTBOI').toString('ascii'), 'foobar');
});

test('totp: seed troppo corto rifiutato', () => {
  assert.throws(() => generateTotp({ seed: b32(Buffer.from('123456789', 'ascii')) }), /10 byte/);
});

test('totp: algoritmo sconosciuto rifiutato', () => {
  assert.throws(() => generateTotp({ seed: SEED1, algorithm: 'MD5' }), /algoritmo/);
});

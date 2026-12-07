import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchEmailCode } from '../lib/mfa/email.mjs';

const CFG = {
  host: 'imap.test',
  port: 993,
  tls: true,
  user: 'me@test',
  password: ['pw', 'imap', 'finto'].join('-'),
  mailbox: 'INBOX',
  from: 'no-reply@banca.test',
  codePattern: '\\b(\\d{6})\\b',
  maxAgeSec: 300,
};

// IMAP finto: stessa piccola interfaccia del client vero, senza rete
function fakeImap(messages, { fail = null } = {}) {
  const calls = [];
  return {
    calls,
    async fetchMail({ cfg, since }) {
      calls.push({ cfg, since });
      if (fail) throw fail;
      return messages;
    },
  };
}

const now = Date.parse('2026-12-02T10:00:00.000Z');
const recent = (over = {}) => ({ from: CFG.from, date: new Date(now - 30_000), text: 'Il tuo codice: 123456', ...over });

test('email: un solo codice dal mittente conforme entro maxAgeSec', async () => {
  const imap = fakeImap([recent()]);
  assert.deepEqual(await fetchEmailCode({ cfg: CFG, now, imap }), { code: '123456' });
  assert.equal(imap.calls.length, 1);
  assert.equal(imap.calls[0].cfg.mailbox, 'INBOX');
});

test('email: nessun codice → 503 MFA_CODE_NOT_FOUND', async () => {
  const none = fakeImap([recent({ text: 'nessun codice qui' })]);
  await assert.rejects(fetchEmailCode({ cfg: CFG, now, imap: none }), (e) => e.code === 'MFA_CODE_NOT_FOUND' && e.status === 503);
  const empty = fakeImap([]);
  await assert.rejects(fetchEmailCode({ cfg: CFG, now, imap: empty }), (e) => e.code === 'MFA_CODE_NOT_FOUND');
});

test('email: due codici distinti → 409 MFA_CODE_AMBIGUOUS', async () => {
  const many = fakeImap([recent(), recent({ text: 'Il tuo codice: 654321' })]);
  await assert.rejects(fetchEmailCode({ cfg: CFG, now, imap: many }), (e) => e.code === 'MFA_CODE_AMBIGUOUS' && e.status === 409);
});

test('email: mittente diverso o email più vecchia di maxAgeSec vengono ignorate', async () => {
  const other = fakeImap([recent({ from: 'attacker@test' })]);
  await assert.rejects(fetchEmailCode({ cfg: CFG, now, imap: other }), (e) => e.code === 'MFA_CODE_NOT_FOUND');
  const old = fakeImap([recent({ date: new Date(now - 301_000) })]);
  await assert.rejects(fetchEmailCode({ cfg: CFG, now, imap: old }), (e) => e.code === 'MFA_CODE_NOT_FOUND');
});

test('email: errore IMAP → 502 MFA_RESOLVER_FAILED senza valori nel messaggio', async () => {
  const broken = fakeImap([], { fail: new Error(`login rifiutato per ${CFG.password}`) });
  await assert.rejects(fetchEmailCode({ cfg: CFG, now, imap: broken }), (e) => e.code === 'MFA_RESOLVER_FAILED' && e.status === 502 && !e.message.includes(CFG.password));
});

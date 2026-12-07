import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8');

test('README in italiano con installazione, esempi, limiti', () => {
  for (const needle of ['## Installazione', '## Esempi', '## LIMITI']) {
    assert.ok(readme.includes(needle), `manca la sezione ${needle}`);
  }
});

test('README dichiara i tre limiti richiesti', () => {
  assert.match(readme, /stesso utente/i, 'chi gira con lo stesso utente del broker');
  assert.match(readme, /container|utente Unix separato/i, 'container o utente Unix separato');
  assert.match(readme, /credenziale temporanea/i, 'la sessione web è una credenziale temporanea');
  assert.match(readme, /host key/i);
  assert.match(readme, /CAPTCHA/i);
  assert.match(readme, /stealth/i);
  assert.ok(!/ysecret add .*--password /.test(readme), 'la password non deve mai stare in argv');
});

test('README documenta il 2FA: metodi, CLI, nessun valore nei log', () => {
  assert.ok(readme.includes('## 2FA'), 'manca la sezione 2FA');
  for (const method of ['totp', 'email', 'sms', 'push']) assert.ok(readme.includes(`\`${method}\``), `manca il metodo ${method}`);
  assert.match(readme, /yano vault mfa <servizio>|yano vault mfa BANCA/);
  assert.match(readme, /MFA_UNAVAILABLE/);
  assert.match(readme, /solo sulla tailnet|solo tailnet/i);
});

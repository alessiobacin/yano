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

// --- t79: telefono Android, guida collegata e vincoli che non si possono togliere ---

test('README: la guida Android è collegata e i vincoli principali sono scritti', () => {
  assert.ok(readme.includes('docs/android-phone.md'), 'manca il link alla guida del telefono');
  for (const needle of ['android_notification_list', 'android_notification_action', 'Tailscale', 'agentOnly', '409', 'tailscale cert']) {
    assert.ok(readme.includes(needle), `manca ${needle}`);
  }
  // nessuna istruzione che indebolisca TLS o autorizzazione
  assert.ok(!/rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|--insecure|verify\s*=\s*false/i.test(readme));
});

test('guida Android: passi numerati, restrizioni di Android 13, Tailscale, token, SMS, prova', () => {
  const guide = readFileSync(join(import.meta.dirname, '..', '..', 'docs', 'android-phone.md'), 'utf8');
  for (const needle of [
    'Allow restricted settings', 'Notification Listener', 'POST_NOTIFICATIONS',
    'Binding Address', 'Specific IP', 'Tunnel', 'USB debugging', 'Device Slug',
    'android_notification_list', 'android_notification_action',
    'yano vault add ANDROID_PHONE', 'yano vault allow dev/backend', '--approve-action',
    'Local Server', 'Cloud Server', 'tailscale cert', 'YSECRET_HOOKS_TLS_CERT',
    'Prova reale', 'revoca', 'GPL-3.0-or-later', 'Apache-2.0',
  ]) {
    assert.ok(guide.includes(needle), `manca ${needle}`);
  }
  // la guida non spiega come disattivare TLS o accettare certificati a mano
  assert.ok(!/rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|--insecure|verify\s*=\s*false/i.test(guide));
  // e dice chiaramente che la prova sul telefono è di utente e coordinatore, non degli agenti
  assert.match(guide, /chi coordina/i);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeVault, loadVault, sealVault, openVault, emptyVault, vaultFile } from '../lib/vault.mjs';

const home = () => mkdtempSync(join(tmpdir(), 'ysecret-vault-'));

test('roundtrip: sigilla e riapre con la stessa passphrase', () => {
  const h = home();
  const data = emptyVault();
  data.secrets.bank = { kind: 'web', password: 'S3cret-Test-Pw!' };
  writeVault(h, 'passphrase-di-prova', data);
  const back = loadVault(h, 'passphrase-di-prova');
  assert.equal(back.secrets.bank.password, 'S3cret-Test-Pw!');
});

test('il file della cassaforte è 0600 e non contiene valori in chiaro', () => {
  const h = home();
  const data = emptyVault();
  data.secrets.bank = { kind: 'web', password: 'S3cret-Test-Pw!' };
  writeVault(h, 'passphrase-di-prova', data);
  assert.equal(statSync(vaultFile(h)).mode & 0o777, 0o600);
  assert.ok(!readFileSync(vaultFile(h), 'utf8').includes('S3cret-Test-Pw!'));
});

test('passphrase errata viene rifiutata', () => {
  const h = home();
  writeVault(h, 'giusta', emptyVault());
  assert.throws(() => loadVault(h, 'sbagliata'), /passphrase errata/);
});

test('vault manomessa viene rifiutata da AES-GCM', () => {
  const sealed = JSON.parse(sealVault('p', { a: 1 }));
  const ct = Buffer.from(sealed.ct, 'base64');
  ct[0] ^= 0xff;
  sealed.ct = ct.toString('base64');
  assert.throws(() => openVault('p', JSON.stringify(sealed)), /passphrase errata/);
});

test('scrittura atomica: nessun file temporaneo residuo, il contenuto resta leggibile', () => {
  const h = home();
  writeVault(h, 'p', { version: 1, secrets: { a: {} }, tokens: {} });
  writeVault(h, 'p', { version: 1, secrets: { a: {}, b: {} }, tokens: {} });
  assert.deepEqual(Object.keys(loadVault(h, 'p').secrets).sort(), ['a', 'b']);
  assert.deepEqual(readdirSync(h).sort(), ['vault.enc']);
});

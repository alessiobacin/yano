import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { YError } from './errors.mjs';

const KDF = { N: 32768, r: 8, p: 1, keylen: 32, maxmem: 96 * 1024 * 1024 };

export function home() {
  return process.env.YSECRET_HOME || join(homedir(), '.ysecret');
}

export function vaultFile(h = home()) {
  return join(h, 'vault.enc');
}

export function emptyVault() {
  return { version: 1, secrets: {}, tokens: {} };
}

function derive(passphrase, salt) {
  return scryptSync(passphrase, salt, KDF.keylen, { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: KDF.maxmem });
}

export function sealVault(passphrase, data) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derive(passphrase, salt), iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  const out = {
    v: 1,
    kdf: { name: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p, keylen: KDF.keylen, salt: salt.toString('base64') },
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  };
  return JSON.stringify(out, null, 2) + '\n';
}

export function openVault(passphrase, raw) {
  let f;
  try {
    f = JSON.parse(raw);
  } catch {
    throw new YError('INTERNAL', 'cassaforte illeggibile');
  }
  const salt = Buffer.from(f.kdf?.salt ?? '', 'base64');
  const decipher = createDecipheriv('aes-256-gcm', derive(passphrase, salt), Buffer.from(f.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(f.tag, 'base64'));
  let pt;
  try {
    pt = Buffer.concat([decipher.update(Buffer.from(f.ct, 'base64')), decipher.final()]);
  } catch {
    throw new YError('UNAUTHORIZED', 'passphrase errata o cassaforte manomessa');
  }
  return JSON.parse(pt.toString('utf8'));
}

function ensureHome(h) {
  mkdirSync(h, { recursive: true, mode: 0o700 });
}

export function writeVault(h, passphrase, data) {
  ensureHome(h);
  const target = vaultFile(h);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, sealVault(passphrase, data), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, target); // atomico: chi legge vede il vecchio o il nuovo, mai un file a metà
}

export function readVaultRaw(h = home()) {
  const file = vaultFile(h);
  if (!existsSync(file)) throw new YError('NOT_FOUND', `cassaforte assente: esegui "ysecret init" (${file})`);
  return readFileSync(file, 'utf8');
}

export function loadVault(h, passphrase) {
  return openVault(passphrase, readVaultRaw(h));
}

export function vaultStamp(h = home()) {
  const st = statSync(vaultFile(h));
  return `${st.mtimeMs}:${st.size}`;
}

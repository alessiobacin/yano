#!/usr/bin/env node
// Installa il motore Obscura con versione e sha256 fissati. Nessun fallback: hash sbagliato = stop.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OBSCURA, platformKey } from '../lib/broker/engine.mjs';
import { home } from '../lib/vault.mjs';

const asset = OBSCURA.assets[platformKey()];
if (!asset) {
  console.error(`piattaforma non supportata: ${platformKey()} (supportate: ${Object.keys(OBSCURA.assets).join(', ')})`);
  process.exit(1);
}

const dest = join(home(), 'engines', `obscura-${OBSCURA.version}`);
const binary = join(dest, 'obscura');
if (existsSync(binary)) {
  console.log(`già installato: ${binary}`);
  process.exit(0);
}

const url = `${OBSCURA.baseUrl}/${asset.file}`;
const tmp = mkdtempSync(join(tmpdir(), 'ysecret-obscura-'));
const archive = join(tmp, asset.file);

console.log(`scarico ${url}`);
const res = await fetch(url, { redirect: 'follow' });
if (!res.ok) {
  console.error(`download fallito: HTTP ${res.status}`);
  process.exit(1);
}
const bytes = Buffer.from(await res.arrayBuffer());
const actual = createHash('sha256').update(bytes).digest('hex');
if (actual !== asset.sha256) {
  console.error(`sha256 non corrispondente per ${asset.file}\n  atteso:   ${asset.sha256}\n  ottenuto: ${actual}`);
  rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
}
writeFileSync(archive, bytes);

mkdirSync(dest, { recursive: true, mode: 0o700 });
execFileSync('tar', ['xzf', archive, '-C', dest], { stdio: 'inherit' });
chmodSync(binary, 0o755);
for (const extra of ['obscura-worker']) {
  const p = join(dest, extra);
  if (existsSync(p)) chmodSync(p, 0o755);
}
rmSync(tmp, { recursive: true, force: true });
console.log(`installato: ${binary} (obscura ${OBSCURA.version}, sha256 verificato)`);

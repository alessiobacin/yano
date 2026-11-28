import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendAudit, readAudit, MAX_AUDIT_BYTES } from '../lib/audit.mjs';

const home = () => mkdtempSync(join(tmpdir(), 'ysecret-audit-'));

test('rotazione: oltre la soglia il registro viene troncato, non duplicato', () => {
  const h = home();
  const file = join(h, 'audit.log');
  const old = [];
  for (let i = 0; i < 400; i++) old.push(JSON.stringify({ ts: `2026-01-01T00:00:${i}Z`, i }));
  let line = old.join('\n') + '\n';
  let pad = 0;
  while (line.length <= MAX_AUDIT_BYTES) line += JSON.stringify({ ts: 'pad', i: --pad }) + '\n';
  writeFileSync(file, line, { mode: 0o600 });

  appendAudit({ ts: '2026-11-28T00:00:00Z', client: 'agent', secret: 's', action: 'ssh', result: 'ok' }, h);

  const size = statSync(file).size;
  assert.ok(size <= MAX_AUDIT_BYTES, `registro non ruotato: ${size} byte`);
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  const last = JSON.parse(lines.at(-1));
  assert.equal(last.client, 'agent');
  // la coda è conservata una sola volta: nessuna riga duplicata
  const counts = new Map();
  for (const l of lines) counts.set(l, (counts.get(l) ?? 0) + 1);
  assert.equal(Math.max(...counts.values()), 1, 'righe duplicate dopo la rotazione');
  assert.ok(readAudit(h, 500).length > 0);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

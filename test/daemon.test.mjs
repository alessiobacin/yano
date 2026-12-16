// t79: il ruolo dell'agente arriva al vault, e lo stesso token vale sul Mac e dentro il `docker exec`.
// Valori finti composti a pezzi: nel sorgente non resta nessun token intero.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-daemon-role-'));
process.env.YANO_HOME = path.join(tmp, 'home');
process.env.YANO_WORK = path.join(tmp, 'work');

const read = (p) => fs.readFileSync(path.join(import.meta.dirname, '..', p), 'utf8');

test('daemon: il ruolo passa ad agentVault, che sceglie token e permessi del ruolo', () => {
  const src = read('src/daemon.mjs');
  assert.match(src, /vault\.agentVault\(task\.team, task\.box \? vault\.urlForContainer\(\) : vault\.url\(\), role\)/);
  // l'orchestratore non ha ruolo: identità singola, come prima
  assert.match(src, /vault\.agentVault\(ORCH, vault\.url\(\)\)/);
  assert.ok(!/agentVault\(ORCH,[^)]*role/.test(src));
});

test('daemon: le variabili del vault si assegnano anche nel container, non solo sul Mac', () => {
  const src = read('src/daemon.mjs');
  assert.match(src, /if \(vaultInfo\) Object\.assign\(command\.env, \{ YANO_VAULT_URL: vaultInfo\.url, YANO_VAULT_TOKEN: vaultInfo\.token \}\)/);
  assert.ok(!/if \(!task\.box && vaultInfo\)/.test(src), 'così il container resterebbe col token del team');
});

test('docker exec: il token del ruolo arriva al processo dentro il container, non quello del team', async () => {
  const { launchScript } = await import('../src/herdr.mjs');
  const roleToken = ['token', 'ruolo', 'finto'].join('-');
  const teamToken = ['token', 'team', 'finto'].join('-');
  const script = launchScript({
    id: 't79.backend',
    container: 'yano-dev',
    env: { YANO_VAULT_URL: 'http://host.docker.internal:3200', YANO_VAULT_TOKEN: roleToken },
    cwd: '/work',
    args: [],
    secrets: {},
  });
  const text = fs.readFileSync(script, 'utf8');
  assert.match(text, /docker exec/);
  assert.match(text, new RegExp(`-e 'YANO_VAULT_TOKEN=${roleToken}'`));
  assert.ok(!text.includes(teamToken), 'il token del team non deve finire nel processo del ruolo');
});

// t79/t92: il ruolo dell'agente arriva al vault, e lo stesso token vale sul Mac e dentro il `docker exec`.
// Il token del broker non compare mai in argv (`-e`): viaggia solo nel file 0600 dei segreti.
// Valori finti composti a pezzi: nel sorgente non resta nessun token intero.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-daemon-role-'));
process.env.YANO_HOME = path.join(tmp, 'home');
process.env.YANO_WORK = path.join(tmp, 'work');

const read = (p) => fs.readFileSync(path.join(import.meta.dirname, '..', p), 'utf8');
const ROLE_TOKEN = ['token', 'ruolo', 'finto'].join('-');

test('daemon: il ruolo passa ad agentVault, che sceglie token e permessi del ruolo', () => {
  const src = read('src/daemon.mjs');
  assert.match(src, /vault\.agentVault\(task\.team, task\.box \? vault\.urlForContainer\(\) : vault\.url\(\), role\)/);
  // l'orchestratore non ha ruolo: identità singola, come prima
  assert.match(src, /vault\.agentVault\(ORCH, vault\.url\(\)\)/);
  assert.ok(!/agentVault\(ORCH,[^)]*role/.test(src));
});

test('daemon: il token del broker non passa da command.env, che finisce in argv', () => {
  const src = read('src/daemon.mjs');
  assert.ok(!/Object\.assign\(command\.env, \{ YANO_VAULT_URL/.test(src), 'il token del broker non deve essere assegnato a command.env');
  assert.match(src, /splitBrokerEnv\(command\.env, vaultInfo, secrets\)/, 'il token deve viaggiare nei segreti, non nell ambiente del comando');
});

test('launchScript: i segreti passati per sbaglio in env finiscono nel file 0600, mai in argv', async () => {
  const { launchScript } = await import('../src/herdr.mjs');
  const roleToken = ['token', 'orchestratore', 'finto'].join('-');
  const mqttPw = ['pw', 'bus', 'finto'].join('-');
  const runDir = path.join(tmp, 'run-leak');
  const script = launchScript({
    id: 't92.orch', env: { YANO_AGENT: 'orchestrator', YANO_VAULT_TOKEN: roleToken, YANO_MQTT_PASSWORD: mqttPw },
    cwd: '/work', args: [], secrets: {}, runDir,
  });
  const text = fs.readFileSync(script, 'utf8');
  assert.ok(!text.includes(roleToken), 'il token non deve stare nello script');
  assert.ok(!text.includes(mqttPw), 'la password MQTT non deve stare nello script');
  const secretFile = script.replace(/\.sh$/, '.secrets');
  assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
  const body = fs.readFileSync(secretFile, 'utf8');
  assert.match(body, new RegExp(`^export YANO_VAULT_TOKEN='${roleToken}'$`, 'm'));
  assert.match(body, new RegExp(`^export YANO_MQTT_PASSWORD='${mqttPw}'$`, 'm'));
});

test('launchScript: YANO_MCP vuoto non genera --env-file col percorso del Mac nel container', async () => {
  const { launchScript } = await import('../src/herdr.mjs');
  const runDir = path.join(tmp, 'run-empty-mcp');
  // YANO_MCP e' sempre impostato da agentCommand, anche '{}': non e' un segreto, non deve forzare un file.
  const script = launchScript({ id: 't92.empty', container: 'yano-dev', env: { YANO_AGENT: 'dev/backend', YANO_MCP: '{}' }, cwd: '/work', args: [], secrets: {}, runDir });
  const text = fs.readFileSync(script, 'utf8');
  assert.ok(!/--env-file/.test(text), 'senza veri segreti non ci deve essere --env-file');
  assert.ok(!text.includes(runDir), 'il percorso del Mac non deve comparire nel docker exec');
  assert.ok(fs.existsSync(script.replace(/\.sh$/, '.secrets')) === false, 'nessun file segreti per un MCP vuoto');
});

test('docker exec: il token del ruolo sta solo nel file 0600, mai in argv', async () => {
  const { splitBrokerEnv } = await import('../src/daemon.mjs');
  const { launchScript } = await import('../src/herdr.mjs');
  const teamToken = ['token', 'team', 'finto'].join('-');
  // anche YANO_MCP porta il bearer del broker: non deve restare nell'ambiente serializzato
  const mcp = JSON.stringify({ android: { url: 'http://broker/v1/mcp-http/ANDROID_PHONE', headers: { authorization: `Bearer ${ROLE_TOKEN}` } } });
  const { env, secrets } = splitBrokerEnv({ YANO_AGENT: 't92.backend', YANO_MCP: mcp }, { url: 'http://host.docker.internal:3200', token: ROLE_TOKEN }, { GITHUB_TOKEN: 'gh-finto' });
  assert.ok(!JSON.stringify(env).includes(ROLE_TOKEN));
  assert.equal('YANO_VAULT_TOKEN' in env, false);
  assert.equal('YANO_MCP' in env, false, 'YANO_MCP contiene il bearer del broker');

  const runDir = path.join(tmp, 'run');
  const boxed = launchScript({ id: 't92.backend', container: 'yano-dev', env, cwd: '/work', args: [], secrets, runDir });
  const text = fs.readFileSync(boxed, 'utf8');
  assert.ok(!text.includes(ROLE_TOKEN), 'il token del ruolo non deve stare in argv o nello script');
  assert.ok(!text.includes(teamToken), 'il token del team non deve finire nel processo del ruolo');
  assert.match(text, /--env-file /);
  const file = boxed.replace(/\.sh$/, '.secrets');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'il file dei segreti deve essere 0600');
  const body = fs.readFileSync(file, 'utf8');
  assert.match(body, new RegExp(`^YANO_VAULT_TOKEN=${ROLE_TOKEN}$`, 'm'));
  assert.match(body, /^YANO_VAULT_URL=http:\/\/host\.docker\.internal:3200$/m);

  // host: stessa identità e stesso token, senza `export` del token nello script
  const host = launchScript({ id: 't92.backend.host', env, cwd: tmp, args: [], secrets, runDir });
  const hostText = fs.readFileSync(host, 'utf8');
  assert.ok(!hostText.includes(ROLE_TOKEN), 'sul Mac il token non deve stare nello script');
  const hostSecret = host.replace(/\.sh$/, '.secrets');
  assert.equal(fs.statSync(hostSecret).mode & 0o777, 0o600);
  assert.equal(execFileSync('bash', ['-c', '. "$1"; printf %s "$YANO_VAULT_TOKEN"', '_', hostSecret], { encoding: 'utf8' }), ROLE_TOKEN);
});

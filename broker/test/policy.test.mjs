import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addAgentToken, addHostToken, addOrchestratorToken, AGENT_KEY_HINT, agentOfTeam, authenticate, grant, grantOrchestrator,
  legacyWarnings, loadPolicy, orchestratorToken, revoke, revokeOrchestrator, savePolicy, setWeb, validatePolicy,
} from '../lib/broker/policy.mjs';

const mkHome = () => mkdtempSync(join(tmpdir(), 'ysecret-policy-'));

test('il playbook di sicurezza: coppia team/agente, default sempre deny', () => {
  const home = mkHome();
  // policy assente: nessun agente, nessun permesso
  assert.deepEqual(loadPolicy(home), { version: 2, default: 'deny', agents: {}, legacy: {} });
  assert.equal(authenticate({ home, token: 'qualsiasi' }), null);

  assert.deepEqual(validatePolicy({ agents: { 'remediation/qa': { secrets: ['prod-web'], web: false } } }), {
    version: 2, default: 'deny', legacy: {}, agents: { 'remediation/qa': { secrets: ['prod-web'], web: false } },
  });
  // "default" diverso da deny è un errore: non esiste una modalità tutti-per-tutti
  assert.throws(() => validatePolicy({ default: 'allow' }), /deny/);
  // il permesso all'intero team non esiste: la chiave deve essere <team>/<agente>
  assert.throws(() => validatePolicy({ agents: { dev: { secrets: [] } } }), /il permesso è dell'agente: usa <team>\/<agente>/);
  assert.throws(() => validatePolicy({ agents: { 'Dev/qa': { secrets: [] } } }), /il permesso è dell'agente/);
  assert.throws(() => validatePolicy({ agents: { 'dev/': { secrets: [] } } }), /il permesso è dell'agente/);
  assert.throws(() => validatePolicy({ agents: { 'dev/qa': { secrets: 'tutto' } } }), /secrets/);
  assert.throws(() => validatePolicy({ agents: { 'dev/qa': { secrets: [], web: 'sì' } } }), /web/);
  // nomi dei segreti validati come in cassaforte
  assert.throws(() => validatePolicy({ agents: { 'dev/qa': { secrets: ['Nome Sbagliato'] } } }), /segreto/);
  // "*" da solo basta: gli altri nomi accanto sono superflui e vengono tolti
  assert.deepEqual(validatePolicy({ agents: { 'dev/qa': { secrets: ['*', 'x'] } } }).agents['dev/qa'].secrets, ['*']);
  assert.equal(agentOfTeam('dev/qa'), 'dev');
});

test('chiave senza "/": errore esplicito su grant, revoke, setWeb, token', () => {
  const home = mkHome();
  assert.equal(AGENT_KEY_HINT, "il permesso è dell'agente: usa <team>/<agente>");
  assert.throws(() => grant(home, 'dev', ['x']), /il permesso è dell'agente: usa <team>\/<agente>/);
  assert.throws(() => revoke(home, 'dev', ['x']), /il permesso è dell'agente/);
  assert.throws(() => setWeb(home, 'dev', true), /il permesso è dell'agente/);
  assert.throws(() => addAgentToken(home, 'dev'), /il permesso è dell'agente/);
});

test('il permesso v1 per team è legacy: si conserva, non si applica, si segnala', () => {
  const home = mkHome();
  writeFileSync(join(home, 'policy.json'), JSON.stringify({ version: 1, teams: { dev: { secrets: ['prod-web'], web: true } } }));
  const policy = loadPolicy(home);
  assert.deepEqual(policy.agents, {}, 'il permesso per team non produce alcun permesso per agente');
  assert.deepEqual(policy.legacy, { dev: { secrets: ['prod-web'], web: true } });
  assert.deepEqual(legacyWarnings(policy), ['permesso per team dev non applicato: rifallo su dev/<agente>']);

  // riscrivere la policy non distrugge il legacy
  grant(home, 'dev/qa', ['prod-db']);
  const onDisk = JSON.parse(readFileSync(join(home, 'policy.json'), 'utf8'));
  assert.deepEqual(onDisk.teams, { dev: { secrets: ['prod-web'], web: true } }, 'i teams v1 restano tal quali');
  assert.deepEqual(onDisk.agents, { 'dev/qa': { secrets: ['prod-db'], web: false } });
  assert.equal(onDisk.version, 2);
  assert.deepEqual(loadPolicy(home).legacy, onDisk.teams);
});

test("token dell'agente A: solo i suoi segreti; token v1 di team: non vale più", () => {
  const home = mkHome();
  const a = addAgentToken(home, 'remediation/qa');
  const b = addAgentToken(home, 'devops/ops');
  const host = addHostToken(home);
  savePolicy(home, { agents: { 'remediation/qa': { secrets: ['prod-web'], web: false }, 'devops/ops': { secrets: ['*'], web: true } } });

  const idA = authenticate({ home, token: a.token });
  assert.equal(idA.client, 'agent:remediation/qa');
  assert.equal(idA.kind, 'agent');
  assert.equal(idA.team, 'remediation');
  assert.equal(idA.agent, 'remediation/qa');
  assert.deepEqual(idA.allow, ['prod-web']);
  assert.equal(idA.web, false);

  const idB = authenticate({ home, token: b.token });
  assert.deepEqual(idB.allow, ['*']);
  assert.equal(idB.web, true);

  const idHost = authenticate({ home, token: host.token });
  assert.deepEqual([idHost.client, idHost.allow, idHost.web, idHost.agent], ['host', ['*'], true, null]);

  assert.equal(authenticate({ home, token: '' }), null);
  assert.equal(authenticate({ home, token: 'indovinato' }), null);
  assert.equal(authenticate({ home, token: a.token.slice(0, 10) }), null);

  // agente sparito dalla policy: il suo token non vale più niente (negato tutto)
  savePolicy(home, { agents: { 'devops/ops': { secrets: ['*'], web: true } } });
  assert.equal(authenticate({ home, token: a.token }), null);

  // cambiare la policy vale subito, senza riavviare il broker
  grant(home, 'remediation/qa', ['prod-db']);
  assert.deepEqual(authenticate({ home, token: a.token }).allow, ['prod-db'], "l'agente ricreato parte dai soli segreti concessi ora");
  grant(home, 'remediation/qa', ['prod-web']);
  assert.deepEqual(authenticate({ home, token: a.token }).allow, ['prod-db', 'prod-web']);
  revoke(home, 'remediation/qa', ['prod-db']);
  assert.deepEqual(authenticate({ home, token: a.token }).allow, ['prod-web']);
  // revocare un "*" toglie tutto
  revoke(home, 'devops/ops', ['*']);
  assert.deepEqual(authenticate({ home, token: b.token }).allow, []);

  // il token v1 di un team (formato vecchio) non autentica più nessuno
  const legacyHome = mkHome();
  const legacy = addAgentToken(legacyHome, 'dev/qa');
  const tokens = JSON.parse(readFileSync(join(legacyHome, 'tokens.json'), 'utf8'));
  tokens.teams = { dev: tokens.agents['dev/qa'] };
  delete tokens.agents;
  writeFileSync(join(legacyHome, 'tokens.json'), JSON.stringify(tokens));
  savePolicy(legacyHome, { agents: { 'dev/qa': { secrets: ['*'], web: true } } });
  assert.equal(authenticate({ home: legacyHome, token: legacy.token }), null, 'nessuna identità team:<nome>');
});

test('token: hash nel file, valore mostrato una volta e ruotato', () => {
  const home = mkHome();
  const first = addAgentToken(home, 'dev/qa');
  const raw = readFileSync(join(home, 'tokens.json'), 'utf8');
  assert.ok(!raw.includes(first.token), 'il token in chiaro non deve stare nel file dei token');
  assert.match(raw, /"hash"/);
  assert.equal(authenticate({ home, token: first.token }), null, "senza policy l'agente non ha permessi");

  const second = addAgentToken(home, 'dev/qa');
  assert.notEqual(second.token, first.token);
  assert.equal(authenticate({ home, token: first.token }), null, 'il token ruotato non vale più');
  const host = addHostToken(home);
  assert.equal(addHostToken(home).token, host.token, 'il token del Mac resta lo stesso finché non si ruota');
  assert.equal(JSON.parse(readFileSync(join(home, 'agent-tokens.json'), 'utf8'))['dev/qa'], second.token);
});

test('web per agente: on/off non tocca i fratelli', () => {
  const home = mkHome();
  grant(home, 'dev/qa', ['bank']);
  grant(home, 'dev/be', ['bank']);
  setWeb(home, 'dev/qa', true);
  assert.equal(loadPolicy(home).agents['dev/qa'].web, true);
  assert.equal(loadPolicy(home).agents['dev/be'].web, false);
  assert.throws(() => setWeb(home, 'dev', true), /il permesso è dell'agente/);
});

test('la policy non contiene mai valori di segreti', () => {
  const home = mkHome();
  grant(home, 'dev/qa', ['prod-web']);
  const text = readFileSync(join(home, 'policy.json'), 'utf8');
  assert.ok(!/password|privateKey|passphrase/i.test(text));
  writeFileSync(join(home, 'policy.json'), '{ rotto');
  assert.deepEqual(loadPolicy(home), { version: 2, default: 'deny', agents: {}, legacy: {} }, 'policy illeggibile = nessun permesso');
});

test('token del Mac: si mostra, si ruota e il vecchio smette di valere', () => {
  const home = mkHome();
  const first = addHostToken(home);
  assert.equal(addHostToken(home).token, first.token, 'lo stesso token finché non si ruota');
  assert.equal(authenticate({ home, token: first.token }).client, 'host');

  const rotated = addHostToken(home, { rotate: true });
  assert.notEqual(rotated.token, first.token);
  assert.equal(authenticate({ home, token: first.token }), null, 'il token ruotato non vale più');
  assert.equal(authenticate({ home, token: rotated.token }).client, 'host');

  // se il valore leggibile sparisce, il token si può solo rifare (niente token fantasma)
  writeFileSync(join(home, 'agent-tokens.json'), '{}');
  const again = addHostToken(home);
  assert.notEqual(again.token, rotated.token);
  assert.equal(authenticate({ home, token: again.token }).client, 'host');
});

test('identità orchestrator: nessun permesso per default, token proprio, web mai', () => {
  const home = mkHome();
  const { token } = addOrchestratorToken(home);
  // senza policy.orchestrator il token vale ma non concede niente: nessun permesso implicito
  const id = authenticate({ home, token });
  assert.equal(id.client, 'orchestrator');
  assert.equal(id.kind, 'orchestrator');
  assert.equal(id.team, null);
  assert.equal(id.agent, null);
  assert.deepEqual(id.allow, []);
  assert.equal(id.web, false);
  // token: hash nel broker, valore in chiaro sotto __orchestrator
  assert.ok(!readFileSync(join(home, 'tokens.json'), 'utf8').includes(token));
  assert.equal(JSON.parse(readFileSync(join(home, 'agent-tokens.json'), 'utf8')).__orchestrator, token);
  assert.equal(orchestratorToken(home), token);

  grantOrchestrator(home, ['x']);
  assert.deepEqual(authenticate({ home, token }).allow, ['x']);
  const policy = JSON.parse(readFileSync(join(home, 'policy.json'), 'utf8'));
  assert.deepEqual(policy.orchestrator, { secrets: ['x'], web: false });
  assert.deepEqual(policy.agents, {}, "i permessi dell'orchestratore non toccano gli agenti");
  revokeOrchestrator(home, ['x']);
  assert.deepEqual(authenticate({ home, token }).allow, []);
});

test('validatePolicy: orchestrator malformato rifiutato e web sempre false', () => {
  assert.throws(() => validatePolicy({ orchestrator: { secrets: 'x' } }), /secrets/);
  assert.throws(() => validatePolicy({ orchestrator: { secrets: ['Nome Male'] } }), /segreto/);
  assert.throws(() => validatePolicy({ orchestrator: [] }), /orchestrator/);
  // un web true non concede nulla: resta false
  assert.deepEqual(validatePolicy({ orchestrator: { secrets: ['x'], web: true } }).orchestrator, { secrets: ['x'], web: false });
  // senza orchestrator la policy resta identica a prima
  assert.deepEqual(validatePolicy({ agents: {} }), { version: 2, default: 'deny', agents: {}, legacy: {} });
});

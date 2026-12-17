import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authenticate, validatePolicy, loadPolicy, savePolicy, grant, revoke, addTeamToken, addHostToken, addOrchestratorToken, orchestratorToken, grantOrchestrator, revokeOrchestrator, addAgentToken, grantAgent, revokeAgent } from '../lib/broker/policy.mjs';
import { canUse } from '../lib/broker/auth.mjs';

const mkHome = () => mkdtempSync(join(tmpdir(), 'ysecret-policy-'));

test('il playbook di sicurezza: solo nomi, default sempre deny', () => {
  const home = mkHome();
  // policy assente: nessun team, nessun permesso
  assert.deepEqual(loadPolicy(home), { version: 1, default: 'deny', teams: {} });
  assert.equal(authenticate({ home, token: 'qualsiasi' }), null);

  assert.deepEqual(validatePolicy({ version: 1, teams: { remediation: { secrets: ['prod-web'], web: false } } }), {
    version: 1, default: 'deny', teams: { remediation: { secrets: ['prod-web'], web: false } },
  });
  // "default" diverso da deny è un errore: non esiste una modalità tutti-per-tutti
  assert.throws(() => validatePolicy({ default: 'allow' }), /deny/);
  assert.throws(() => validatePolicy({ teams: { 'team/uno': { secrets: [] } } }), /team/);
  assert.throws(() => validatePolicy({ teams: { dev: { secrets: 'tutto' } } }), /secrets/);
  assert.throws(() => validatePolicy({ teams: { dev: { secrets: [], web: 'sì' } } }), /web/);
  // nomi dei segreti validati come in cassaforte
  assert.throws(() => validatePolicy({ teams: { dev: { secrets: ['Nome Sbagliato'] } } }), /segreto/);
  // "*" da solo basta: gli altri nomi accanto sono superflui e vengono tolti
  assert.deepEqual(validatePolicy({ teams: { dev: { secrets: ['*', 'x'] } } }).teams.dev.secrets, ['*']);
});

test('token del team A: solo i suoi segreti; senza token o team sparito: niente', () => {
  const home = mkHome();
  const a = addTeamToken(home, 'remediation');
  const b = addTeamToken(home, 'devops');
  const host = addHostToken(home);
  savePolicy(home, { teams: { remediation: { secrets: ['prod-web'], web: false }, devops: { secrets: ['*'], web: true } } });

  const idA = authenticate({ home, token: a.token });
  assert.equal(idA.client, 'team:remediation');
  assert.equal(idA.team, 'remediation');
  assert.deepEqual(idA.allow, ['prod-web']);
  assert.equal(idA.web, false);

  const idB = authenticate({ home, token: b.token });
  assert.deepEqual(idB.allow, ['*']);
  assert.equal(idB.web, true);

  const idHost = authenticate({ home, token: host.token });
  assert.deepEqual([idHost.client, idHost.allow, idHost.web], ['host', ['*'], true]);

  assert.equal(authenticate({ home, token: '' }), null);
  assert.equal(authenticate({ home, token: 'indovinato' }), null);
  assert.equal(authenticate({ home, token: a.token.slice(0, 10) }), null);

  // team tolto dalla policy: il suo token non vale più niente (negato tutto)
  savePolicy(home, { teams: { devops: { secrets: ['*'], web: true } } });
  assert.equal(authenticate({ home, token: a.token }), null);

  // cambiare la policy vale subito, senza riavviare il broker
  grant(home, 'remediation', ['prod-db']);
  assert.deepEqual(authenticate({ home, token: a.token }).allow, ['prod-db'], 'il team ricreato parte dai soli segreti concessi ora');
  grant(home, 'remediation', ['prod-web']);
  assert.deepEqual(authenticate({ home, token: a.token }).allow, ['prod-db', 'prod-web']);
  revoke(home, 'remediation', ['prod-db']);
  assert.deepEqual(authenticate({ home, token: a.token }).allow, ['prod-web']);
  // revocare un "*" toglie tutto
  revoke(home, 'devops', ['*']);
  assert.deepEqual(authenticate({ home, token: b.token }).allow, []);
});

test('token: hash nel file, valore mostrato una volta e ruotato', () => {
  const home = mkHome();
  const first = addTeamToken(home, 'dev');
  const raw = readFileSync(join(home, 'tokens.json'), 'utf8');
  assert.ok(!raw.includes(first.token), 'il token in chiaro non deve stare nel file dei token');
  assert.match(raw, /"hash"/);
  assert.equal(authenticate({ home, token: first.token }), null, 'senza policy il team non ha permessi');

  const second = addTeamToken(home, 'dev');
  assert.notEqual(second.token, first.token);
  assert.equal(authenticate({ home, token: first.token }), null, 'il token ruotato non vale più');
  const host = addHostToken(home);
  assert.equal(addHostToken(home).token, host.token, 'il token del Mac resta lo stesso finché non si ruota');
});

test('la policy non contiene mai valori di segreti', () => {
  const home = mkHome();
  grant(home, 'dev', ['prod-web']);
  const text = readFileSync(join(home, 'policy.json'), 'utf8');
  assert.ok(!/password|privateKey|passphrase/i.test(text));
  writeFileSync(join(home, 'policy.json'), '{ rotto');
  assert.deepEqual(loadPolicy(home), { version: 1, default: 'deny', teams: {} }, 'policy illeggibile = nessun permesso');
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
  assert.deepEqual(policy.teams, {}, 'i permessi dell orchestratore non toccano i team');
  revokeOrchestrator(home, ['x']);
  assert.deepEqual(authenticate({ home, token }).allow, []);

  // il token del Mac resta distinto e vale "*"
  const host = addHostToken(home);
  assert.equal(authenticate({ home, token: host.token }).client, 'host');
  assert.deepEqual(authenticate({ home, token: host.token }).allow, ['*']);
});

test('validatePolicy: orchestrator malformato rifiutato e web sempre false', () => {
  assert.throws(() => validatePolicy({ orchestrator: { secrets: 'x' } }), /secrets/);
  assert.throws(() => validatePolicy({ orchestrator: { secrets: ['Nome Male'] } }), /segreto/);
  assert.throws(() => validatePolicy({ orchestrator: [] }), /orchestrator/);
  // un web true non concede nulla: resta false
  assert.deepEqual(validatePolicy({ orchestrator: { secrets: ['x'], web: true } }).orchestrator, { secrets: ['x'], web: false });
  // senza orchestrator la policy resta identica a prima
  assert.deepEqual(validatePolicy({ teams: {} }), { version: 1, default: 'deny', teams: {} });
});

// --- t79: permessi del singolo ruolo (`team/ruolo`), non del solo team ---

test('policy vecchia senza agents: identica, e un ruolo senza voce non vale niente', () => {
  const home = mkHome();
  savePolicy(home, { teams: { dev: { secrets: ['prod-web'], web: true } } });
  assert.equal('agents' in JSON.parse(readFileSync(join(home, 'policy.json'), 'utf8')), false, 'la policy vecchia resta com era');
  assert.deepEqual(validatePolicy({ teams: {} }), { version: 1, default: 'deny', teams: {} });
  // un token di ruolo senza grant: nessun permesso esplicito, quindi nessun segreto riservato
  const { token } = addAgentToken(home, 'dev/backend');
  const id = authenticate({ home, token });
  assert.deepEqual(id.agentAllow, []);
  assert.deepEqual([id.client, id.agent, id.team], ['agent:dev/backend', 'dev/backend', 'dev']);
  // nomi malformati rifiutati
  assert.throws(() => validatePolicy({ agents: { backend: { secrets: [] } } }), /agente/);
  assert.throws(() => validatePolicy({ agents: { 'Dev/Backend': { secrets: [] } } }), /agente/);
  assert.throws(() => validatePolicy({ agents: { 'dev/backend': { secrets: 'x' } } }), /secrets/);
  assert.throws(() => validatePolicy({ agents: [] }), /agents/);
});

test('due ruoli dello stesso team: solo quello con il grant esplicito apre il segreto riservato', () => {
  const home = mkHome();
  savePolicy(home, { teams: { dev: { secrets: ['prod-web'], web: false } } });
  const backend = addAgentToken(home, 'dev/backend').token;
  const frontend = addAgentToken(home, 'dev/frontend').token;
  grantAgent(home, 'dev/backend', ['ANDROID_PHONE']);

  const be = authenticate({ home, token: backend });
  assert.equal(be.kind, 'agent');
  assert.equal(be.client, 'agent:dev/backend');
  assert.equal(be.team, 'dev');
  assert.equal(be.agent, 'dev/backend');
  // i permessi ordinari del team restano, in più c'è il grant del ruolo
  assert.deepEqual(be.allow, ['prod-web', 'ANDROID_PHONE']);
  assert.deepEqual(be.agentAllow, ['ANDROID_PHONE']);
  assert.equal(be.web, false);

  const fe = authenticate({ home, token: frontend });
  assert.deepEqual(fe.agentAllow, []);
  assert.deepEqual(fe.allow, ['prod-web']);

  // token: hash nel broker, valore in chiaro accanto, mai il contrario
  assert.ok(!readFileSync(join(home, 'tokens.json'), 'utf8').includes(backend));
  assert.equal(JSON.parse(readFileSync(join(home, 'agent-tokens.json'), 'utf8'))['dev/backend'], backend);

  // revoca immediata del solo segreto riservato: gli altri permessi restano
  revokeAgent(home, 'dev/backend', ['ANDROID_PHONE']);
  assert.deepEqual(authenticate({ home, token: backend }).agentAllow, []);
  assert.deepEqual(authenticate({ home, token: backend }).allow, ['prod-web']);

  // rotazione: il token vecchio non vale più, il nuovo sì
  const rotated = addAgentToken(home, 'dev/backend').token;
  assert.notEqual(rotated, backend);
  assert.equal(authenticate({ home, token: backend }), null);
  assert.equal(authenticate({ home, token: rotated }).client, 'agent:dev/backend');
});

test('un grant team per nome non apre un segreto agentOnly, nemmeno se preesistente', () => {
  const home = mkHome();
  const team = addTeamToken(home, 'dev').token;
  const reserved = { name: 'ANDROID_PHONE', mcp: { tools: ['x'], agentOnly: true } };
  // grant storico, scritto prima che il segreto diventasse riservato
  grant(home, 'dev', ['ANDROID_PHONE']);
  assert.deepEqual(loadPolicy(home).teams.dev.secrets, ['ANDROID_PHONE']);
  assert.equal(canUse(authenticate({ home, token: team }), 'ANDROID_PHONE', reserved), false);
  // un nuovo grant con l'elenco dei nomi riservati li scarta e ripulisce anche il vecchio
  grant(home, 'dev', ['ANDROID_PHONE'], ['ANDROID_PHONE']);
  assert.deepEqual(loadPolicy(home).teams.dev.secrets, []);
});

test('team con "*" e orchestratore con "*" non aprono un segreto agentOnly', () => {
  const home = mkHome();
  const team = addTeamToken(home, 'dev').token;
  const host = addHostToken(home).token;
  const { token: orch } = addOrchestratorToken(home);
  savePolicy(home, { teams: { dev: { secrets: ['*'], web: false } }, orchestrator: { secrets: ['*'] } });

  const reserved = { name: 'ANDROID_PHONE', mcp: { tools: ['x'], agentOnly: true } };
  const ordinary = { name: 'prod-web' };
  assert.equal(canUse(authenticate({ home, token: team }), 'ANDROID_PHONE', reserved), false, 'il "*" del team non basta');
  assert.equal(canUse(authenticate({ home, token: orch }), 'ANDROID_PHONE', reserved), false, 'il "*" dell orchestratore non basta');
  assert.equal(canUse(authenticate({ home, token: host }), 'ANDROID_PHONE', reserved), true, 'host è amministratore');
  // nemmeno il grant esplicito dell'orchestratore apre: solo host e ruoli con agentAllow
  revokeOrchestrator(home, ['*']);
  grantOrchestrator(home, ['ANDROID_PHONE']);
  assert.equal(canUse(authenticate({ home, token: orch }), 'ANDROID_PHONE', reserved), false);
  // un'identità legacy di vault.tokens (senza kind) o un kind sconosciuto: fail-closed
  assert.equal(canUse({ client: 'legacy', allow: ['ANDROID_PHONE'] }, 'ANDROID_PHONE', reserved), false);
  assert.equal(canUse({ client: 'x', kind: 'sconosciuto', allow: ['ANDROID_PHONE'] }, 'ANDROID_PHONE', reserved), false);
  // il team con "*" continua a usare i segreti ordinari
  assert.equal(canUse(authenticate({ home, token: team }), 'prod-web', ordinary), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authenticate, validatePolicy, loadPolicy, savePolicy, grant, revoke, addTeamToken, addHostToken } from '../lib/broker/policy.mjs';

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

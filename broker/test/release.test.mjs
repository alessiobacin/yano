// Rilasci (contratto t67, D): preflight, staging, approvazione, backup, promozione, rollback.
// Tutto su file temporanei e su finti: mai ~/.yano, mai ~/.ssh, mai un server vero.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  anonymizeSql, classificationProblems, markerQuery, preflight, readState, recordDecision, runStaging, runPromote,
  runRollback, stateFile, transformExpr,
} from '../lib/broker/release.mjs';
import { YError } from '../lib/errors.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'yano-release-'));

const baseApp = () => ({
  deploy: { kind: 'files' },
  staging: {
    server: 'STAGING',
    url: 'https://staging.example.internal:8443',
    access: 'tailnet',
    env: { SMTP_HOST: 'sandbox' },
    egressAllow: ['sandbox-mail.example.internal:587'],
  },
  production: { server: 'COMMON', url: 'https://example.com', live: false },
  integrations: { email: 'sandbox', sms: 'off', push: 'off', webhooks: 'off', payments: 'sandbox' },
  scheduledJobs: 'off',
  database: { engine: 'postgres', stagingSecret: 'STAGING_DB', productionSecret: 'COMMON_DB' },
  personal: { tables: { users: { columns: { email: 'email', born_at: 'date' }, noPersonal: ['id'] } } },
  seed: 'npm run seed:fake',
});

const catalog = () => [{ name: 'users', columns: [{ name: 'id', type: 'uuid' }, { name: 'email', type: 'text' }, { name: 'born_at', type: 'timestamp with time zone' }], pk: ['id'] }];

function harness({
  app = baseApp(), rows = null, timers = [], cron = {}, crontab = '',
  nft = 'chain yano-staging {\n  ip daddr 1.2.3.4 tcp dport 443 accept\n  drop\n}',
  health = { email: 'sandbox', sms: 'off', push: 'off', webhooks: 'off', payments: 'sandbox' },
  isPublic = false,
  listen = null, // righe di `ss -ltn`: sostituiscono quelle finte
  extraTables = [], // tabelle public che apps.json non dichiara
  head = null, // HEAD restituita da rev-parse (default: il commit appena deployato)
  prodDb = { host: 'prod-db.internal', port: 5432 },
  prodDbReachable = false,
  prodStatus = null, // status di production dopo il deploy (default: 200 se in linea)
} = {}) {
  const events = [];
  let deployed = false;
  let deployedCommit = null;
  const port = Number(new URL(app.staging.url).port || 443);
  const listenLines = listen ?? [`LISTEN 0 511 ${isPublic ? '0.0.0.0' : '127.0.0.1'}:${port} 0.0.0.0:*`];
  const allTables = [...catalog().map((t) => t.name), ...extraTables];
  // La realtà di production segue la dichiarazione, salvo che il test dica quante righe ci sono.
  const realityRows = () => (rows ?? (app.production.live === true ? 1 : 0));
  const remote = {
    async run(secret, command) {
      events.push({ kind: 'ssh', secret, command });
      if (command === 'id -u') return { code: 0, stdout: '1001', stderr: '' };
      if (command === 'ss -ltn') return { code: 0, stdout: listenLines.join('\n'), stderr: '' };
      if (command.includes('nft list chain')) return { code: 0, stdout: nft, stderr: '' };
      if (command.includes('ufw status')) return { code: 1, stdout: '', stderr: '' };
      if (command.startsWith('timeout 3 bash')) {
        // La terza sonda è quella verso il DB di production: se passa, l'egress non è chiuso.
        const target = /\/dev\/tcp\/(\S+?)\/(\d+)/.exec(command);
        if (prodDbReachable && target && target[1] === prodDb.host && Number(target[2]) === prodDb.port) return { code: 0, stdout: '', stderr: '' };
        return { code: 1, stdout: '', stderr: '' };
      }
      // Il deploy porta staging al commit richiesto; rev-parse dice dove si trova davvero.
      if (command.includes('git -C') && command.includes('checkout --force')) {
        deployedCommit = command.split('checkout --force ')[1].trim();
        return { code: 0, stdout: '', stderr: '' };
      }
      if (command.includes('git -C') && command.includes('rev-parse HEAD')) return { code: 0, stdout: `${head ?? deployedCommit ?? ''}\n`, stderr: '' };
      if (command.includes('systemctl list-timers')) return { code: 0, stdout: JSON.stringify(timers), stderr: '' };
      if (command.includes('systemctl is-enabled')) return { code: 0, stdout: 'enabled', stderr: '' };
      if (command.includes('cut -d: -f1 /etc/passwd')) return { code: 0, stdout: 'root\n', stderr: '' };
      if (command.includes('crontab -l -u')) return { code: 0, stdout: crontab, stderr: '' };
      if (command.includes('ls /etc/cron.d')) return { code: 0, stdout: Object.keys(cron).join('\n'), stderr: '' };
      // Il deploy di production la mette in linea: da lì l'URL risponde (finto server).
      if (/systemctl restart yano-sito\.service/.test(command)) deployed = true;
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const db = {
    async query(secret, sql) {
      events.push({ kind: 'db', secret, sql });
      if (sql === 'SELECT 1') return { rows: [[1]] };
      if (/information_schema\.tables/.test(sql)) return { rows: allTables.map((n) => [n]) };
      if (/table_constraints/.test(sql)) return { rows: catalog().flatMap((t) => t.pk.map((c) => [t.name, c])) };
      if (/data_type AS type/.test(sql)) return { rows: catalog().flatMap((t) => t.columns.map((c) => [t.name, c.name, c.type])) };
      if (/information_schema\.columns/.test(sql)) return { rows: catalog().flatMap((t) => t.columns.map((c) => [t.name, c.name])) };
      if (/^SELECT 1 FROM/.test(sql)) return { rows: Array.from({ length: realityRows() }, () => [1]) };
      if (/count\(\*\) AS n/.test(sql)) return { rows: [[0]] };
      return { rows: [] };
    },
    async dump(secret) {
      events.push({ kind: 'dump', secret });
      return 'PGDUMP-CONTENUTO';
    },
    async restore(secret, text) {
      events.push({ kind: 'restore', secret, text });
    },
    async transaction(secret, statements) {
      events.push({ kind: 'transaction', secret, statements });
    },
  };
  const httpGet = async (url) => {
    events.push({ kind: 'http', url });
    if (url.endsWith('/health/environments')) return { status: 200, json: health };
    if (url === app.production.url) {
      if (prodStatus !== null) return { status: prodStatus, json: null };
      if (realityRows() > 0 || deployed) return { status: 200, json: null };
      throw new Error('production non risponde');
    }
    if (url === app.staging.url) return { status: isPublic ? 200 : 401, json: null };
    return { status: 404, json: null };
  };
  // Una cartella di controllo per prova: lo stato dei rilasci non si mescola fra test.
  const controlDir = join(mkdtempSync(join(tmp, 'task-')), 'broker');
  mkdirSync(join(controlDir, 'releases'), { recursive: true });
  // La destinazione del DB di production: serve alla terza sonda dell'egress.
  const dbTarget = () => prodDb;
  return { events, remote, db, httpGet, dbTarget, controlDir, app };
}

const APPROVAL = { by: 'Alessio da terminale' };

test('anonimizzazione: ROW_NUMBER sulla chiave primaria, date fisse, id invariato', () => {
  const statements = anonymizeSql(catalog(), baseApp().personal);
  assert.equal(statements.length, 2);
  assert.match(statements[0], /ROW_NUMBER\(\) OVER \(ORDER BY "id"\)/);
  assert.match(statements[0], /'u' \|\| n\.i \|\| '@example\.invalid'/);
  assert.match(statements[1], /1990-01-01T00:00:00Z/);
  assert.deepEqual(anonymizeSql(catalog(), baseApp().personal), statements, "stessi input, stessi valori");
  assert.equal(transformExpr('id', 'n'), null, "id resta invariato");
  assert.deepEqual(classificationProblems(catalog(), baseApp().personal), []);
});

test('criterio 27: tabella senza chiave primaria e colonna non classificata fermano prima del dump', async () => {
  const noPk = [{ name: 'users', columns: [{ name: 'id' }, { name: 'email' }], pk: [] }];
  assert.deepEqual(classificationProblems(noPk, baseApp().personal), ['tabella senza chiave primaria: users']);
  assert.throws(() => anonymizeSql(noPk, baseApp().personal), (e) => e instanceof YError && e.code === 'ANON_RULES_MISSING');
  const extra = [{ name: 'users', columns: [{ name: 'id' }, { name: 'email' }, { name: 'born_at' }, { name: 'tax_code' }], pk: ['id'] }];
  assert.deepEqual(classificationProblems(extra, baseApp().personal), ['manca la classificazione della colonna users.tax_code']);
  const h = harness();
  h.db.query = ((orig) => async (secret, sql) => {
    if (/information_schema\.columns/.test(sql) && !/data_type/.test(sql)) return { rows: [['users', 'id'], ['users', 'email'], ['users', 'born_at'], ['users', 'tax_code']] };
    return orig.call(h.db, secret, sql);
  })(h.db.query);
  h.app.production.live = true;
  h.app.production.label = 'v1.4.2';
  await assert.rejects(runStaging({ ...h, name: 'sito', commit: 'def5678' }), (e) => e.code === 'ANON_RULES_MISSING');
  assert.ok(!h.events.some((e) => e.kind === 'dump' || e.kind === 'restore'), 'zero comandi di copia');
});

test('criterio 14: greenfield → dataMode fake, nessun comando di copia', async () => {
  const h = harness();
  const pre = await preflight({ db: h.db, remote: h.remote, httpGet: h.httpGet, app: h.app, state: readState(h.controlDir, 'sito'), name: 'sito' });
  assert.equal(pre.ok, true, JSON.stringify(pre.missing));
  assert.equal(pre.dataMode, 'fake');
  const out = await runStaging({ ...h, name: 'sito', commit: 'def5678', taskId: 't42' });
  assert.equal(out.dataMode, 'fake');
  assert.ok(!h.events.some((e) => e.kind === 'dump' || e.kind === 'restore' || e.kind === 'transaction'), 'greenfield: nessuna copia');
});

test('criterio 14b: app adottata → copia anonimizzata, protezioni prima del dump', async () => {
  const h = harness({ rows: 3 });
  h.app.production.live = true;
  h.app.production.label = 'v1.4.2';
  const out = await runStaging({ ...h, name: 'sito', commit: 'def5678', taskId: 't42' });
  assert.equal(out.dataMode, 'anonymized');
  const at = (kind) => h.events.findIndex((e) => e.kind === kind);
  assert.ok(at('dump') > at('ssh'), 'i comandi ssh del deploy precedono la copia');
  const nftAt = h.events.findIndex((e) => e.kind === 'ssh' && e.command.includes('nft'));
  assert.ok(at('dump') > nftAt, 'le protezioni sono provate prima del dump');
  assert.equal(h.events.find((e) => e.kind === 'restore').secret, 'STAGING_DB', 'solo produzione → staging');
  assert.equal(h.events.filter((e) => e.kind === 'transaction').length, 1);
  const state = readState(h.controlDir, 'sito');
  assert.deepEqual(state.environments.staging.protections, { private: true, egressDenied: true, jobsOff: true, envProof: true });
  assert.equal(state.environments.staging.dataMode, 'anonymized');
  assert.ok(readFileSync(stateFile(h.controlDir, 'sito'), 'utf8').length > 0);
});

test('criterio 11/25: staging pubblico, egress senza drop, timer attivo, health mancante → nessuna copia', async () => {
  const cases = [
    [{ isPublic: true }, 'STAGING_PREFLIGHT'],
    [{ nft: '' }, 'PROTECTION_UNVERIFIABLE'],
    [{ timers: [{ unit: 'backup-nightly.timer' }] }, 'PROTECTION_UNVERIFIABLE'],
    [{ health: { email: 'live' } }, 'PROTECTION_UNVERIFIABLE'],
  ];
  for (const [opts, code] of cases) {
    const h = harness(opts);
    h.app.production.live = true;
    h.app.production.label = 'v1.4.2';
    await assert.rejects(runStaging({ ...h, name: 'sito', commit: 'def5678' }), (e) => e.code === code, JSON.stringify(opts));
    assert.ok(!h.events.some((e) => e.kind === 'dump'), `nessuna copia con ${JSON.stringify(opts)}`);
  }
});

test('criterio 26: liveNow falso con production viva chiede; live vero senza nulla in linea chiede il contrario', async () => {
  const fake = harness({ rows: 2 });
  const pre = await preflight({ db: fake.db, remote: fake.remote, httpGet: fake.httpGet, app: fake.app, state: readState(fake.controlDir, 'sito'), name: 'sito' });
  assert.ok(pre.missing.some((m) => m.name === 'production.live' && /production è in linea/.test(m.remediation)));

  const adopted = harness({ rows: 0 });
  adopted.app.production.live = true;
  adopted.app.production.label = 'v1.4.2';
  const pre2 = await preflight({ db: adopted.db, remote: adopted.remote, httpGet: adopted.httpGet, app: adopted.app, state: readState(adopted.controlDir, 'sito'), name: 'sito' });
  assert.ok(pre2.missing.some((m) => /production non risulta in linea/.test(m.remediation)));

  // Con un record di rilascio yano non si segnala niente, qualunque cosa dica live.
  const released = harness({ rows: 0 });
  const state = { app: 'sito', environments: { production: { commit: 'aaa1111', origin: 'yano' } }, history: [] };
  const pre3 = await preflight({ db: released.db, remote: released.remote, httpGet: released.httpGet, app: released.app, state, name: 'sito' });
  assert.ok(!pre3.missing.some((m) => m.name === 'production.live'));
  assert.equal(pre3.dataMode, 'copy');
});

test('criterio 9: promozione senza approvazione 403, seconda volta 409, versione diversa 409', async () => {
  const h = harness({ rows: 2 });
  h.app.production.live = true;
  h.app.production.label = 'v1.4.2';
  const staged = await runStaging({ ...h, name: 'sito', commit: 'def5678', taskId: 't42' });
  await assert.rejects(runPromote({ ...h, name: 'sito', commit: staged.commit, digest: staged.digest, taskId: 't42' }), (e) => e.code === 'APPROVAL_MISSING');
  recordDecision({ controlDir: h.controlDir, app: 'sito', commit: staged.commit, digest: staged.digest, ok: true, ...APPROVAL });
  const out = await runPromote({ ...h, name: 'sito', commit: staged.commit, digest: staged.digest, taskId: 't42' });
  assert.equal(out.ok, true);
  assert.equal(readState(h.controlDir, 'sito').environments.production.origin, 'yano');
  await assert.rejects(runPromote({ ...h, name: 'sito', commit: staged.commit, digest: staged.digest, taskId: 't42' }), (e) => e.code === 'APPROVAL_USED');
  recordDecision({ controlDir: h.controlDir, app: 'sito', commit: 'aaa1111', digest: 'sha256:altro', ok: true, ...APPROVAL });
  await assert.rejects(runPromote({ ...h, name: 'sito', commit: 'aaa1111', digest: 'sha256:altro' }), (e) => e.code === 'VERSION_MISMATCH');
});

test('criterio 15: il backup viene prima del deploy; backup fallito → 502 e niente deploy', async () => {
  const h = harness({ rows: 1 });
  h.app.production.live = true;
  h.app.production.label = 'v1.4.2';
  const staged = await runStaging({ ...h, name: 'sito', commit: 'def5678', taskId: 't42' });
  recordDecision({ controlDir: h.controlDir, app: 'sito', commit: staged.commit, digest: staged.digest, ok: true, ...APPROVAL });
  const out = await runPromote({ ...h, name: 'sito', commit: staged.commit, digest: staged.digest, taskId: 't42' });
  assert.equal(out.backup.includes('sito-def5678'), true);
  const dumpAt = h.events.findLastIndex((e) => e.kind === 'dump');
  const deployAt = h.events.findIndex((e) => e.kind === 'ssh' && e.command.includes('systemctl restart yano-sito'));
  assert.ok(dumpAt >= 0 && deployAt > dumpAt, 'backup prima del deploy');
  const state = readState(h.controlDir, 'sito');
  assert.equal(state.environments.production.backupKind, 'adopted');

  const failing = harness();
  failing.app.production.live = true;
  failing.app.production.label = 'v1.4.2';
  let dumps = 0;
  failing.db.dump = async () => {
    if (++dumps > 1) throw new Error('db giù'); // lo staging funziona, il backup della promozione no
    return 'PGDUMP-CONTENUTO';
  };
  const staged2 = await runStaging({ ...failing, name: 'sito', commit: 'def5678' });
  recordDecision({ controlDir: failing.controlDir, app: 'sito', commit: staged2.commit, digest: staged2.digest, ok: true, ...APPROVAL });
  await assert.rejects(runPromote({ ...failing, name: 'sito', commit: staged2.commit, digest: staged2.digest }), (e) => e.code === 'BACKUP_FAILED');
  assert.ok(!failing.events.some((e) => e.kind === 'ssh' && e.command.includes('systemctl restart yano-sito')));
});

test('criterio 14: rollback initial rimuove il record, adopted torna fuori yano', async () => {
  const green = harness();
  const staged = await runStaging({ ...green, name: 'sito', commit: 'def5678', taskId: 't42' });
  recordDecision({ controlDir: green.controlDir, app: 'sito', commit: staged.commit, digest: staged.digest, ok: true, ...APPROVAL });
  const promoted = await runPromote({ ...green, name: 'sito', commit: staged.commit, digest: staged.digest, taskId: 't42' });
  assert.equal(readState(green.controlDir, 'sito').environments.production.backupKind, 'initial');
  const back = await runRollback({ ...green, name: 'sito', remote: green.remote, db: green.db });
  assert.equal(back.from, promoted.backup);
  // L'unità fermata è quella dell'app: mai un nome fisso (review t67).
  const stopped = green.events.filter((e) => e.kind === 'ssh' && e.command.includes('systemctl stop'));
  assert.ok(stopped.some((e) => e.command.includes('yano-sito.service')), 'ferma yano-sito.service');
  assert.ok(!stopped.some((e) => e.command.includes('yano-production')), 'nessuna unità inventata');
  assert.equal(readState(green.controlDir, 'sito').environments.production, undefined, 'greenfield davvero');

  const adopted = harness();
  adopted.app.production.live = true;
  adopted.app.production.label = 'v1.4.2';
  const s2 = await runStaging({ ...adopted, name: 'sito', commit: 'def5678' });
  recordDecision({ controlDir: adopted.controlDir, app: 'sito', commit: s2.commit, digest: s2.digest, ok: true, ...APPROVAL });
  await runPromote({ ...adopted, name: 'sito', commit: s2.commit, digest: s2.digest });
  await runRollback({ ...adopted, name: 'sito', remote: adopted.remote, db: adopted.db });
  const record = readState(adopted.controlDir, 'sito').environments.production;
  assert.equal(record.origin, 'adopted');
  assert.equal(record.commit, null);

  await assert.rejects(runRollback({ ...harness(), name: 'sito', remote: harness().remote, db: harness().db }), (e) => e.code === 'NO_BACKUP');
});

test('criterio 27: il marcatore si cerca su tutte le colonne con una query', () => {
  const q = markerQuery('users', 'email', 'email');
  assert.match(q.sql, /!~ '.*'/);
  assert.equal(markerQuery('users', 'email', 'email').marker.test('u12@example.invalid'), true);
  assert.equal(markerQuery('users', 'email', 'email').marker.test('mario@example.com'), false);
  assert.throws(() => markerQuery('users', 'x', 'boh'), (e) => e.code === 'ANON_RULES_MISSING');
});

test('criterio 13: due staging sulla stessa app danno gli stessi valori', () => {
  const a = anonymizeSql(catalog(), baseApp().personal);
  const b = anonymizeSql(catalog(), baseApp().personal);
  assert.deepEqual(a, b);
  assert.ok(a.every((sql) => !/ORDER BY (?!.*"id")/.test(sql)), 'ordine sempre sulla chiave primaria');
});

test('criterio 16: seconda release, staging def5678 con production aaa1111', async () => {
  const h = harness();
  const first = await runStaging({ ...h, name: 'sito', commit: 'aaa1111' });
  recordDecision({ controlDir: h.controlDir, app: 'sito', commit: first.commit, digest: first.digest, ok: true, ...APPROVAL });
  await runPromote({ ...h, name: 'sito', commit: first.commit, digest: first.digest });
  const second = await runStaging({ ...h, name: 'sito', commit: 'def5678' });
  assert.equal(second.ok, true);
  assert.equal(readState(h.controlDir, 'sito').environments.production.commit, 'aaa1111');
  assert.equal(readState(h.controlDir, 'sito').environments.staging.commit, 'def5678');
});

test('criterio 8: le rotte di rilascio sono solo del Mac (403 per un team)', async (t) => {
  let startBroker, vaultMod, policy;
  try {
    ({ startBroker } = await import('../lib/broker/server.mjs'));
    vaultMod = await import('../lib/vault.mjs');
    policy = await import('../lib/broker/policy.mjs');
  } catch (e) {
    return t.skip(`dipendenze del broker non installate: ${e.code ?? e.message}`);
  }
  const home = mkdtempSync(join(tmp, 'routes-'));
  mkdirSync(join(home, 'broker'), { recursive: true });
  vaultMod.writeVault(home, 'passphrase-di-prova', vaultMod.emptyVault());
  const controlDir = join(home, 'broker');
  const host = policy.addHostToken(controlDir);
  policy.savePolicy(controlDir, { agents: { 'dev/dev': { secrets: ['*'], web: false } } });
  const team = policy.addAgentToken(controlDir, 'dev/dev');
  writeFileSync(join(home, 'apps.json'), JSON.stringify({ version: 1, apps: { sito: {
    deploy: { kind: 'files' },
    staging: { server: 'STAGING', url: 'https://staging.example.internal:8443', access: 'tailnet', env: {}, egressAllow: [] },
    production: { server: 'COMMON', url: 'https://example.com', live: false },
    integrations: {}, scheduledJobs: 'off',
    database: { engine: 'postgres', stagingSecret: 'STAGING_DB', productionSecret: 'COMMON_DB' },
    personal: { tables: {} }, seed: 'x' } } }));
  const broker = await startBroker({
    home, passphrase: 'passphrase-di-prova', port: 0, socketPath: null, controlDir,
    appsFile: join(home, 'apps.json'),
    release: {
      remote: { run: async () => ({ code: 0, stdout: '', stderr: '' }) },
      db: { query: async () => ({ rows: [[1]] }) },
      httpGet: async () => { throw new Error('non risponde'); },
    },
  });
  const post = (pathname, body, token) => fetch(`http://127.0.0.1:${broker.port}${pathname}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const ok = await post('/v1/release/preflight', { app: 'sito' }, host.token);
    assert.equal(ok.status, 200);
    const pre = await ok.json();
    assert.equal(pre.dataMode, 'fake');
    const forbidden = await post('/v1/release/preflight', { app: 'sito' }, team.token);
    assert.equal(forbidden.status, 403);
    assert.equal((await forbidden.json()).error.code, 'HOST_ONLY');
    const unknown = await post('/v1/release/preflight', { app: 'boh' }, host.token);
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).error.code, 'APP_UNKNOWN');
  } finally {
    await broker.close();
  }
});

// --- Rilievi della revisione di sicurezza (t67): ognuno con la sua prova ---

test('sicurezza: una tabella public non dichiarata ferma la copia (ANON_RULES_MISSING)', async () => {
  const h = harness({ extraTables: ['audit_log'] });
  h.app.production.live = true;
  h.app.production.label = 'v1.4.2';
  await assert.rejects(runStaging({ ...h, name: 'sito', commit: 'def5678' }), (e) => e.code === 'ANON_RULES_MISSING');
  assert.ok(!h.events.some((e) => e.kind === 'dump' || e.kind === 'restore'), 'nessuna copia con una tabella non classificata');
});

test('sicurezza: un bind 0.0.0.0 sulla porta di staging è pubblico anche con una riga loopback', async () => {
  const h = harness({ listen: ['LISTEN 0 511 127.0.0.1:8443 0.0.0.0:*', 'LISTEN 0 511 0.0.0.0:8443 0.0.0.0:*'] });
  h.app.production.live = true;
  h.app.production.label = 'v1.4.2';
  await assert.rejects(runStaging({ ...h, name: 'sito', commit: 'def5678' }), (e) => e.code === 'STAGING_PREFLIGHT' && /0\.0\.0\.0/.test(e.message));
  assert.ok(!h.events.some((e) => e.kind === 'dump'));
  // Stessa porta ma solo loopback e tailnet: passa.
  const ok = harness({ listen: ['LISTEN 0 511 127.0.0.1:8443 0.0.0.0:*', 'LISTEN 0 511 100.101.102.103:8443 0.0.0.0:*'] });
  ok.app.production.live = true;
  ok.app.production.label = 'v1.4.2';
  const out = await runStaging({ ...ok, name: 'sito', commit: 'def5678' });
  assert.equal(out.protections.private, true);
});

test('sicurezza: staging che raggiunge il DB di production non è isolato', async () => {
  const h = harness({ prodDbReachable: true });
  h.app.production.live = true;
  h.app.production.label = 'v1.4.2';
  await assert.rejects(runStaging({ ...h, name: 'sito', commit: 'def5678' }), (e) => e.code === 'STAGING_PREFLIGHT' && /prod-db\.internal:5432/.test(e.message));
  assert.ok(!h.events.some((e) => e.kind === 'dump'), 'nessuna copia se il DB di production è raggiungibile');
  // La sonda verso il DB di production viene davvero eseguita.
  assert.ok(h.events.some((e) => e.kind === 'ssh' && e.command.includes('prod-db.internal/5432')));
});

test('sicurezza: staging deve essere al commit richiesto, non a quello che dice l input', async () => {
  const h = harness({ head: 'abc9999' });
  h.app.production.live = true;
  h.app.production.label = 'v1.4.2';
  await assert.rejects(runStaging({ ...h, name: 'sito', commit: 'def5678' }), (e) => e.code === 'VERSION_UNKNOWN');
  assert.equal(readState(h.controlDir, 'sito').environments.staging, undefined, 'nessuno staging sano registrato');
  assert.ok(!h.events.some((e) => e.kind === 'dump'));
  // Il deploy porta davvero il commit richiesto sul server.
  assert.ok(h.events.some((e) => e.kind === 'ssh' && /checkout --force def5678/.test(e.command)));
});

test('sicurezza: production che risponde 404 non è sana, e il record non si scrive', async () => {
  const h = harness({ prodStatus: 404 });
  h.app.production.live = true;
  h.app.production.label = 'v1.4.2';
  const staged = await runStaging({ ...h, name: 'sito', commit: 'def5678' });
  recordDecision({ controlDir: h.controlDir, app: 'sito', commit: staged.commit, digest: staged.digest, ok: true, ...APPROVAL });
  await assert.rejects(runPromote({ ...h, name: 'sito', commit: staged.commit, digest: staged.digest }), (e) => e.code === 'STAGING_PREFLIGHT');
  assert.equal(readState(h.controlDir, 'sito').environments.production, undefined, 'nessuna production registrata');
});

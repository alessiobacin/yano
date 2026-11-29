// /v1/db: il broker si autentica col driver, l'agente manda solo SQL/operazioni. Driver finti.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeVault, emptyVault } from '../lib/vault.mjs';
import { normalizeSecret } from '../lib/model.mjs';
import { hashToken } from '../lib/broker/auth.mjs';
import { recordApproval } from '../lib/broker/approvals.mjs';
import { readAudit } from '../lib/audit.mjs';
import { startBroker } from '../lib/broker/server.mjs';

const PASS = 'passphrase-di-prova';
const PW = 'Fake-Db-Pw-999';

function fakeConnect(seen) {
  return {
    async pg(secret) {
      seen.push(secret.password);
      return {
        async query(sql, params) {
          seen.push({ sql, params, password: secret.password });
          return { fields: ['id', 'note'], rows: [[1, `password=${secret.password}`]] };
        },
        close() {},
      };
    },
    async mongo(secret) {
      return {
        async find(collection, filter, opts) {
          seen.push({ collection, filter, opts });
          return [{ _id: 1, note: `password=${secret.password}` }];
        },
        async command(command) {
          return { ok: 1, note: `password=${secret.password}`, command };
        },
        close() {},
      };
    },
  };
}

async function boot() {
  const home = mkdtempSync(join(tmpdir(), 'ysecret-db-'));
  const data = emptyVault();
  data.secrets.DB_RO = normalizeSecret('DB_RO', { kind: 'db', engine: 'postgres', host: 'db.test', database: 'app', user: 'app_ro', password: PW });
  data.secrets.DB_RW = normalizeSecret('DB_RW', { kind: 'db', engine: 'postgres', host: 'db.test', database: 'app', user: 'app', password: PW, readOnly: false });
  data.secrets.MONGO = normalizeSecret('MONGO', { kind: 'db', engine: 'mongodb', host: 'm.test', database: 'app', user: 'u', password: PW });
  // motore non supportato: inserito a mano nel file cifrato (la CLI lo rifiuta)
  data.secrets.MYSQL = { kind: 'db', engine: 'mysql', host: 'h', port: 3306, database: 'd', user: 'u', password: PW, tls: true, readOnly: true };
  data.tokens['agent-db'] = { hash: hashToken('tok-db'), allow: ['DB_RO', 'DB_RW', 'MONGO', 'MYSQL'], createdAt: new Date().toISOString() };
  data.tokens['agent-altro'] = { hash: hashToken('tok-altro'), allow: ['DB_RO'], createdAt: new Date().toISOString() };
  writeVault(home, PASS, data);
  const seen = [];
  const broker = await startBroker({ home, passphrase: PASS, port: 0, socketPath: null, connect: fakeConnect(seen) });
  return { home, seen, broker, url: `http://127.0.0.1:${broker.port}` };
}

const call = (url, token, body) =>
  fetch(url + '/v1/db', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('/v1/db: postgres usa il driver del broker e torna redatto', async () => {
  const { broker, url, seen } = await boot();
  try {
    const r = await call(url, 'tok-db', { secret: 'DB_RO', op: 'query', sql: 'select id, note from users where id=$1', params: [7] });
    assert.equal(r.status, 200, await r.clone().text());
    const text = await r.text();
    assert.ok(!text.includes(PW), 'valore del database in chiaro');
    const out = JSON.parse(text);
    assert.equal(out.engine, 'postgres');
    assert.equal(out.rowCount, 1);
    assert.deepEqual(out.columns, ['id', 'note']);
    assert.match(out.rows[0][1], /REDACTED:DB_RO/);
    assert.equal(seen[0], PW);
    const query = seen.find((x) => x && typeof x === 'object' && x.sql);
    assert.equal(query.params[0], 7);
    assert.equal(query.password, PW);
  } finally {
    await broker.close();
  }
});

test('/v1/db: readOnly rifiuta le scritture, writable chiede conferma una volta', async () => {
  const { broker, url, home } = await boot();
  try {
    const insert = { secret: 'DB_RO', op: 'query', sql: 'insert into users (id) values ($1)', params: [1] };
    const ro = await call(url, 'tok-db', insert);
    assert.equal(ro.status, 403);
    assert.equal((await ro.json()).error.code, 'READ_ONLY');

    // scritture nascoste: INTO e le fasi di aggregazione $out/$merge
    for (const sql of ['select * into t_evil from utenti', 'select 1; truncate utenti']) {
      const r = await call(url, 'tok-db', { secret: 'DB_RO', op: 'query', sql });
      assert.equal(r.status, 403, sql);
      assert.equal((await r.json()).error.code, 'READ_ONLY', sql);
    }
    for (const command of [{ aggregate: 'utenti', pipeline: [{ $out: 'copia' }] }, { aggregate: 'utenti', pipeline: [{ $merge: { into: 'copia' } }] }]) {
      const r = await call(url, 'tok-db', { secret: 'MONGO', op: 'command', command });
      assert.equal(r.status, 403, JSON.stringify(command));
      assert.equal((await r.json()).error.code, 'READ_ONLY');
    }

    const rw = { ...insert, secret: 'DB_RW' };
    const first = await call(url, 'tok-db', rw);
    assert.equal(first.status, 428);
    const need = await first.json();
    assert.equal(need.error.code, 'APPROVAL_REQUIRED');
    recordApproval({ home, secret: 'DB_RW', command: 'DB query insert into users (id) values ($1)', ok: true, by: 'test' });
    const ok = await call(url, 'tok-db', rw);
    assert.equal(ok.status, 200, await ok.clone().text());
    const again = await call(url, 'tok-db', rw);
    assert.equal(again.status, 428);
    // la lettura resta libera
    assert.equal((await call(url, 'tok-db', { secret: 'DB_RO', op: 'query', sql: 'select 1' })).status, 200);
  } finally {
    await broker.close();
  }
});

test('/v1/db: mongodb find e command, redatti', async () => {
  const { broker, url, seen } = await boot();
  try {
    const find = await call(url, 'tok-db', { secret: 'MONGO', op: 'find', collection: 'users', filter: { active: true }, limit: 5 });
    assert.equal(find.status, 200);
    const out = await find.json();
    assert.equal(out.engine, 'mongodb');
    assert.equal(out.count, 1);
    assert.ok(!JSON.stringify(out).includes(PW));
    assert.equal(seen.find((x) => x?.collection)?.collection, 'users');
    assert.equal(seen.find((x) => x?.collection)?.opts.limit, 5);

    const cmd = await call(url, 'tok-db', { secret: 'MONGO', op: 'command', command: { ping: 1 } });
    assert.equal(cmd.status, 200);
    assert.equal((await cmd.json()).engine, 'mongodb');
  } finally {
    await broker.close();
  }
});

test('/v1/db: motore non supportato → 400 UNSUPPORTED, segreto non concesso → 403', async () => {
  const { broker, url, home } = await boot();
  try {
    const mysql = await call(url, 'tok-db', { secret: 'MYSQL', op: 'query', sql: 'select 1' });
    assert.equal(mysql.status, 400);
    assert.equal((await mysql.json()).error.code, 'UNSUPPORTED');

    const forbidden = await call(url, 'tok-altro', { secret: 'DB_RW', op: 'query', sql: 'select 1' });
    assert.equal(forbidden.status, 403);
    assert.equal((await forbidden.json()).error.code, 'FORBIDDEN');

    const log = readAudit(home, 50).filter((e) => e.action === 'db');
    assert.ok(log.length >= 1);
    assert.ok(!JSON.stringify(log).includes(PW));
  } finally {
    await broker.close();
  }
});

test('/v1/db: readOnly rifiuta ogni comando di scrittura non coperto dalla blocklist', async () => {
  const { broker, url, seen } = await boot();
  const writes = [
    { op: 'command', command: { mapReduce: 'utenti', out: 'evil' } },
    { op: 'command', command: { bulkWrite: 1 } },
    { op: 'command', command: { findAndModify: 'utenti', remove: true } },
    { op: 'command', command: { insert: 'utenti', documents: [{}] } },
    { op: 'command', command: { update: 'utenti', updates: [{}] } },
    { op: 'command', command: { delete: 'utenti', deletes: [{}] } },
    { op: 'command', command: { dropDatabase: 1 } },
    { op: 'command', command: { renameCollection: 'a.b' } },
    { op: 'command', command: { create: 'evil' } },
  ];
  try {
    const before = seen.length;
    for (const body of writes) {
      const r = await call(url, 'tok-db', { secret: 'MONGO', ...body });
      assert.equal(r.status, 403, JSON.stringify(body));
      assert.equal((await r.json()).error.code, 'READ_ONLY', JSON.stringify(body));
    }
    assert.equal(seen.length, before, 'il driver non deve essere raggiunto');
    // le letture restano permesse
    for (const body of [
      { op: 'find', collection: 'utenti' },
      { op: 'command', command: { count: 'utenti' } },
      { op: 'command', command: { aggregate: 'utenti', pipeline: [{ $match: { a: 1 } }] } },
    ]) {
      const r = await call(url, 'tok-db', { secret: 'MONGO', ...body });
      assert.equal(r.status, 200, JSON.stringify(body));
    }
    // postgres: solo SELECT/SHOW senza INTO e con una sola istruzione
    for (const sql of ['select 1', 'show server_version', 'select * into t from utenti', 'select 1; select 2']) {
      const r = await call(url, 'tok-db', { secret: 'DB_RO', op: 'query', sql });
      if (sql === 'select 1' || sql === 'show server_version') assert.equal(r.status, 200, sql);
      else {
        assert.equal(r.status, 403, sql);
        assert.equal((await r.json()).error.code, 'READ_ONLY', sql);
      }
    }
  } finally {
    await broker.close();
  }
});

// Lettore Paperclip: funzioni pure (colonne, SQL, buste, frame) senza Postgres e senza scritture.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, randomBytes } from 'node:crypto';
import * as reader from '../src/paperclip/reader.mjs';

const SENTINEL = 'FAKE-PC-SECRET-1';

const seal = (key, plain, iv = randomBytes(12)) => {
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
};

const schema = {
  company_secrets: ['id', 'name', 'provider', 'version', 'updated_at', 'expires_at', 'is_internal', 'is_oauth', 'encrypted_value', 'company_id'],
  company_mcp_servers: ['name', 'transport', 'command', 'args', 'env_keys', 'url', 'header_keys', 'roles', 'agents'],
  company_secret_assignments: ['secret', 'target', 'target_kind'],
};

test('tabella colonna→campo: i candidati della v22 e le colonne mancanti', () => {
  assert.deepEqual(reader.COLUMNS.secret.name.slice(0, 4), ['name', 'key', 'label', 'slug']);
  assert.deepEqual(reader.COLUMNS.secret.value.slice(0, 4), ['value', 'secret', 'encrypted_value', 'ciphertext']);
  assert.ok(reader.COLUMNS.secret.expiresAt.includes('expires_at'));
  assert.ok(reader.COLUMNS.secret.version.includes('revision'));

  const ok = reader.resolveColumns(schema.company_secrets, reader.COLUMNS.secret);
  assert.deepEqual(ok.missing, []);
  assert.equal(ok.map.name, 'name');
  assert.equal(ok.map.value, 'encrypted_value');
  assert.equal(ok.map.internal, 'is_internal');

  const partial = reader.resolveColumns(['name', 'value'], reader.COLUMNS.secret);
  assert.ok(partial.missing.includes('value') === false, 'value cʼè');
  assert.ok(partial.missing.length > 0);
  // schema inaccettabile: si elencano solo i nomi trovati, mai valori
  const picked = reader.pickSecretTable({ t: ['name', 'note'] });
  assert.equal(picked, null);
  const err = reader.schemaUnsupported({ t: ['name', 'note'] });
  assert.equal(err.code, 'PC_SCHEMA_UNSUPPORTED');
  assert.match(err.message, /t\b/);
  assert.ok(!err.message.includes(SENTINEL));
});

test('SQL: solo SET default_transaction_read_only e SELECT', () => {
  const map = reader.resolveColumns(schema.company_secrets, reader.COLUMNS.secret).map;
  const statements = reader.statements(map, { table: 'company_secrets' });
  assert.equal(statements[0], reader.SET_READ_ONLY);
  for (const sql of statements) {
    const head = sql.trim().split(/\s+/)[0].toUpperCase();
    assert.ok(head === 'SET' || head === 'SELECT', sql.slice(0, 40));
    assert.equal(/\b(insert|update|delete|drop|alter|grant|truncate|create|copy)\b/i.test(sql), false, sql);
  }
  // psql stampa testo: ogni query deve tornare UNA colonna JSON, altrimenti JSON.parse fallisce
  for (const sql of [reader.discoverSql(), reader.selectSql("company_secrets", map)]) {
    assert.match(sql, /^SELECT coalesce\(json_agg\(t\), '\[\]'::json\)::text AS rows FROM \(SELECT /, sql);
  }
  assert.match(reader.discoverSql(), /information_schema\.columns/);
});

test('psql: la password dell URL non finisce in argv, va in PGPASSWORD', () => {
  const url = "postgres://pc:Segreta-Test-1@db.test:5432/paperclip";
  const { args, env } = reader.psqlArgs({ pgUrl: url });
  assert.ok(!args.join(" ").includes("Segreta-Test-1"), "password in argv");
  assert.equal(env.PGPASSWORD, "Segreta-Test-1");
  assert.ok(args.includes("postgres://pc@db.test:5432/paperclip"), args.join(" "));
  assert.equal(args[args.indexOf("-c") + 1], reader.SET_READ_ONLY);
  // senza password l URL passa com e
  assert.equal(reader.psqlArgs({ pgUrl: "postgres://db.test/pc" }).env.PGPASSWORD, undefined);
});

test('buste: aes-256-gcm, gcm, plain, testo semplice, prefisso ignoto', () => {
  const key = randomBytes(32);
  const gcm = 'aes-256-gcm:' + seal(key, SENTINEL);
  assert.deepEqual(reader.decryptValue(gcm, key), { value: SENTINEL });
  assert.deepEqual(reader.decryptValue('gcm:' + seal(key, 'altro'), key), { value: 'altro' });
  assert.deepEqual(reader.decryptValue('plain:' + SENTINEL, key), { value: SENTINEL });
  assert.deepEqual(reader.decryptValue(SENTINEL, key), { value: SENTINEL, notEncrypted: true });
  assert.deepEqual(reader.decryptValue('kms:AAAA', key), { unknownFormat: 'kms' });
  assert.equal(reader.decryptValue(gcm, randomBytes(32)).error, 'PC_UNREADABLE');
  assert.equal(reader.decryptValue(gcm, null).error, 'PC_NO_KEY');
  // la chiave si legge come base64 o hex, sempre 32 byte
  assert.equal(reader.keyPath(["--key-file=/srv/mk"], {}), "/srv/mk");
  assert.equal(reader.keyPath([], { PAPERCLIP_SECRETS_MASTER_KEY_FILE: "/env/mk" }), "/env/mk");
  assert.equal(reader.loadKey(key.toString('base64')).length, 32);
  assert.equal(reader.loadKey(key.toString('hex')).length, 32);
  assert.throws(() => reader.loadKey('corta'), /PC_KEY_INVALID/);
});

test('run: frame NDJSON di soli nomi, nessuna scrittura su disco', async () => {
  const key = randomBytes(32);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-pc-reader-'));
  const cwd = process.cwd();
  process.chdir(tmp);
  const db = {
    client: 'fake',
    query(sql) {
      if (/information_schema\.columns/.test(sql)) {
        return Object.entries(schema).flatMap(([table_name, cols]) => cols.map((column_name) => ({ table_name, column_name })));
      }
      if (/FROM company_secrets/.test(sql)) {
        return [{ id: 's1', name: 'NOTION_TOKEN', provider: 'notion', version: 2, updatedAt: '2026-11-20T10:00:00Z', expiresAt: null, internal: false, oauth: false, value: 'aes-256-gcm:' + seal(key, SENTINEL), company: 'c1' }];
      }
      if (/FROM company_mcp_servers/.test(sql)) {
        return [{ name: 'notion', transport: 'stdio', command: 'npx', args: ['-y', '@x/y'], envKeys: ['NOTION_TOKEN'], argSecretRefs: [], url: null, headerKeys: [], roles: ['cto'], agents: ['cto'] }];
      }
      if (/FROM company_secret_assignments/.test(sql)) return [{ secret: 'NOTION_TOKEN', target: 'role:cto', targetKind: 'role' }];
      return [];
    },
  };
  const lines = [];
  const out = await reader.run({ argv: ['--home=/home/pc'], db, key, write: (line) => lines.push(line) });
  process.chdir(cwd);

  const frames = lines.map((l) => JSON.parse(l));
  assert.deepEqual(frames.map((f) => f.type), ['meta', 'secret', 'mcp', 'assignment', 'end']);
  assert.deepEqual(out.counts, { secret: 1, mcp: 1, assignment: 1, warn: 0 });
  assert.equal(frames.at(-1).counts.secret, 1);
  assert.equal(frames[2].record.envKeys.length, 1);
  // il valore attraversa solo il frame del segreto; meta/warn/error restano nomi
  for (const f of frames.filter((x) => ['meta', 'warn', 'error', 'end'].includes(x.type))) {
    assert.ok(!JSON.stringify(f).includes(SENTINEL), f.type);
  }
  assert.equal(frames[1].record.value, SENTINEL);
  assert.deepEqual(fs.readdirSync(tmp), [], 'il lettore non scrive file');
});

test('run: schema senza le colonne attese → PC_SCHEMA_UNSUPPORTED, nessun frame di valore', async () => {
  const db = {
    client: 'fake',
    query(sql) {
      if (/information_schema\.columns/.test(sql)) return [{ table_name: 'company_secrets', column_name: 'nome_strano' }];
      return [];
    },
  };
  const lines = [];
  const out = await reader.run({ argv: ['--home=/h'], db, key: randomBytes(32), write: (l) => lines.push(l) });
  const frames = lines.map((l) => JSON.parse(l));
  const error = frames.find((f) => f.type === 'error');
  assert.equal(error.code, 'PC_SCHEMA_UNSUPPORTED');
  assert.match(error.message, /nome_strano/);
  assert.equal(out.error, 'PC_SCHEMA_UNSUPPORTED');
});

test('run: busta ignota → record escluso e valore non toccato', async () => {
  const db = {
    client: 'fake',
    query(sql) {
      if (/information_schema\.columns/.test(sql)) return Object.entries(schema).flatMap(([table_name, cols]) => cols.map((column_name) => ({ table_name, column_name })));
      if (/FROM company_secrets/.test(sql)) return [{ id: 's1', name: 'STRANA', provider: 'x', version: 1, updatedAt: null, expiresAt: null, internal: false, oauth: false, value: 'kms:AAAA', company: null }];
      return [];
    },
  };
  const lines = [];
  await reader.run({ argv: [], db, key: randomBytes(32), write: (l) => lines.push(l) });
  const frames = lines.map((l) => JSON.parse(l));
  assert.equal(frames.some((f) => f.type === 'secret'), false);
  const warn = frames.find((f) => f.type === 'warn' && f.code === 'format_unknown');
  assert.equal(warn.name, 'STRANA', 'il nome serve al rapporto, il valore no');
  assert.ok(!lines.join('\n').includes('kms:A'));
});

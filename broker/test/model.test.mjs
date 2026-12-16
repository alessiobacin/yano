import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOrigin, originOf, normalizeSecret, secretValues } from '../lib/model.mjs';
import { makeRedactor } from '../lib/redact.mjs';
import ssh2 from 'ssh2';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { utils } = ssh2;

test('parseOrigin accetta schema+host+porta e normalizza', () => {
  assert.equal(parseOrigin('https://App.Example.com:8443'), 'https://app.example.com:8443');
  assert.equal(parseOrigin('http://127.0.0.1:3200'), 'http://127.0.0.1:3200');
});

test('parseOrigin rifiuta percorso, query, credenziali, wildcard e schemi non web', () => {
  assert.throws(() => parseOrigin('https://a.test/login'), /percorso/);
  assert.throws(() => parseOrigin('https://a.test/?x=1'), /percorso/);
  assert.throws(() => parseOrigin('https://u:p@a.test'), /credenziali/);
  assert.throws(() => parseOrigin('https://*.a.test'), /non valida/);
  assert.throws(() => parseOrigin('ftp://a.test'), /http/);
  assert.throws(() => parseOrigin('a.test'), /non valida/);
});

test('originOf distingue schema, host e porta', () => {
  assert.equal(originOf('https://a.test/x'), 'https://a.test');
  assert.notEqual(originOf('http://a.test/'), originOf('https://a.test/'));
  assert.notEqual(originOf('https://a.test:8443/'), originOf('https://a.test/'));
  assert.notEqual(originOf('https://b.a.test/'), originOf('https://a.test/'));
});

test('normalizeSecret ssh: porta default, host e utente obbligatori', () => {
  const s = normalizeSecret('prod-web', { kind: 'ssh', host: 'deploy.example.com', user: 'deploy', auth: { type: 'password', password: 'pw' } });
  assert.equal(s.port, 22);
  assert.equal(s.user, 'deploy');
  assert.throws(() => normalizeSecret('x', { kind: 'ssh', host: '', user: 'u', auth: { type: 'password', password: 'p' } }), /host/);
  assert.throws(() => normalizeSecret('x', { kind: 'ssh', host: 'h', user: '', auth: { type: 'password', password: 'p' } }), /utente/);
  assert.throws(() => normalizeSecret('x', { kind: 'ssh', host: 'h', user: 'u', auth: { type: 'password', password: '' } }), /password/);
  assert.throws(() => normalizeSecret('x', { kind: 'ssh', host: 'h', user: 'u', auth: { type: 'key', privateKey: '' } }), /chiave/);
});

test('normalizeSecret web: origine esatta e loginUrl sulla stessa origine', () => {
  const s = normalizeSecret('bank', {
    kind: 'web', origin: 'https://app.example.com:8443', loginUrl: 'https://app.example.com:8443/login',
    fields: { user: '#u', pass: '#p', submit: 'button[type=submit]' }, username: 'me', password: 'pw',
  });
  assert.equal(s.origin, 'https://app.example.com:8443');
  assert.throws(() => normalizeSecret('bank', { kind: 'web', origin: 'https://app.example.com', loginUrl: 'https://evil.test/login', fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'me', password: 'pw' }), /stessa origine/);
  assert.throws(() => normalizeSecret('bank', { kind: 'web', origin: 'https://a.test', loginUrl: 'https://a.test/l', fields: { user: '#u', pass: '', submit: '#s' }, username: 'm', password: 'p' }), /selettori/);
});

test('normalizeSecret rifiuta nome e kind non validi', () => {
  assert.throws(() => normalizeSecret('Bad Name', { kind: 'ssh' }), /nome/);
  assert.equal(normalizeSecret('COMMON', { kind: 'ssh', host: 'h', user: 'u', auth: { type: 'password', password: 'p' } }).kind, 'ssh');
  assert.throws(() => normalizeSecret('ok', { kind: 'ftp' }), /kind/);
});

test('redattore oscura valore e varianti, lascia il resto intatto', () => {
  const pw = 'S3cret-Test-Pw!';
  const redact = makeRedactor([['bank', pw]]);
  const b64 = Buffer.from(pw).toString('base64');
  const hex = Buffer.from(pw).toString('hex');
  const enc = encodeURIComponent(pw);
  const out = redact(`raw=${pw} b64=${b64} hex=${hex} enc=${enc} ok=ciao`);
  assert.ok(!out.includes(pw));
  assert.ok(!out.includes(b64));
  assert.ok(!out.includes(hex));
  assert.ok(out.includes('ok=ciao'));
  assert.equal(out.match(/\[REDACTED:bank\]/g).length, 4);
});

test('redattore oscura il corpo di una chiave PEM', () => {
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2E\nBBBBccccDDDD\n-----END OPENSSH PRIVATE KEY-----';
  const redact = makeRedactor([['key', pem]]);
  const out = redact('log: ' + pem.replace(/\n/g, '\\n'));
  assert.ok(!out.includes('AAAAB3NzaC1yc2E'));
});

test('redattore: un valore corto viene comunque oscurato (solo forma esatta)', () => {
  const redact = makeRedactor([['x', 'abc']]);
  assert.equal(redact('abcdef'), '[REDACTED:x]def');
  // nessuna variante per i valori corti: evita falsi positivi su base64/hex
  assert.equal(redact('YWJj'), 'YWJj');
});

// --- v13: sudo, deploy ---

// una chiave vera: la validazione del modello deve leggerla davvero
const KEY = utils.generateKeyPairSync('ed25519').private;

test('ssh: sudo e deploy validi sono accettati, con i default del profilo', () => {
  const s = normalizeSecret('srv', {
    kind: 'ssh', host: 'h', user: 'ubuntu', auth: { type: 'password', password: 'pw' },
    sudo: { mode: 'password', password: 'sudo-pw' },
    deploy: { privateKey: KEY },
  });
  assert.equal(s.sudo.mode, 'password');
  assert.equal(s.sudo.password, 'sudo-pw');
  assert.deepEqual(s.deploy, { user: 'deploy', appDir: '/var/www', docker: false, privateKey: KEY, createdBy: 'yano' });
  const n = normalizeSecret('srv', {
    kind: 'ssh', host: 'h', user: 'ubuntu', auth: { type: 'password', password: 'pw' }, sudo: { mode: 'nopasswd' },
  });
  assert.deepEqual(n.sudo, { mode: 'nopasswd' });
  assert.equal(n.deploy, undefined);
});

test('ssh: sudo e deploy non validi sono BAD_REQUEST', () => {
  const base = { kind: 'ssh', host: 'h', user: 'u', auth: { type: 'password', password: 'p' } };
  assert.throws(() => normalizeSecret('s', { ...base, sudo: { mode: 'root' } }), /sudo/);
  assert.throws(() => normalizeSecret('s', { ...base, sudo: { mode: 'password' } }), /password/);
  assert.throws(() => normalizeSecret('s', { ...base, sudo: 'nopasswd' }), /sudo/);
  assert.throws(() => normalizeSecret('s', { ...base, deploy: { user: 'Deploy' } }), /deploy.user/);
  assert.throws(() => normalizeSecret('s', { ...base, deploy: { appDir: 'var/www' } }), /appDir/);
  assert.throws(() => normalizeSecret('s', { ...base, deploy: { appDir: '/var/../etc' } }), /appDir/);
  assert.throws(() => normalizeSecret('s', { ...base, deploy: { appDir: '/var/ my www' } }), /appDir/);
  assert.throws(() => normalizeSecret('s', { ...base, deploy: { docker: 'yes' } }), /docker/);
  assert.throws(() => normalizeSecret('s', { ...base, deploy: { privateKey: 'non-una-chiave' } }), /chiave/);
  assert.throws(() => normalizeSecret('s', { ...base, deploy: {} }), /chiave/);
});

test('deploy: né root né una radice di sistema (appDir deve stare sotto una directory dedicata)', () => {
  const base = { kind: 'ssh', host: 'h', user: 'u', auth: { type: 'password', password: 'p' } };
  for (const user of ['root', 'nobody', 'docker', 'daemon']) {
    assert.throws(() => normalizeSecret('s', { ...base, deploy: { user, privateKey: KEY } }), /deploy.user/, user);
  }
  for (const appDir of ['/', '/var', '/etc', '/home']) {
    assert.throws(() => normalizeSecret('s', { ...base, deploy: { appDir, privateKey: KEY } }), /appDir/, appDir);
  }
  assert.equal(normalizeSecret('s', { ...base, deploy: { appDir: '/var/www', privateKey: KEY } }).deploy.appDir, '/var/www');
  assert.equal(normalizeSecret('s', { ...base, deploy: { appDir: '/srv/app', privateKey: KEY } }).deploy.appDir, '/srv/app');
});

test('deploy.user non può essere l amministratore: le due identità restano separate', () => {
  const base = { kind: 'ssh', host: 'h', user: 'ubuntu', auth: { type: 'password', password: 'p' } };
  assert.throws(() => normalizeSecret('s', { ...base, deploy: { user: 'ubuntu', privateKey: KEY } }), /deploy.user/);
  assert.equal(normalizeSecret('s', { ...base, deploy: { user: 'deploy', privateKey: KEY } }).deploy.user, 'deploy');
});

test('secretValues include sudo.password e deploy.privateKey, mai in chiaro dal broker', () => {
  const s = normalizeSecret('srv', {
    kind: 'ssh', host: 'h', user: 'u', auth: { type: 'password', password: 'admin-pw' },
    sudo: { mode: 'password', password: 'sudo-pw' }, deploy: { privateKey: KEY },
  });
  const values = secretValues('srv', s);
  const flat = values.map(([, v]) => v);
  for (const v of ['admin-pw', 'sudo-pw', KEY]) assert.ok(flat.includes(v), v);
  assert.ok(values.every(([n]) => n === 'srv'));
});

test('normalizeSecret api: origine fissa, autenticazione e default', () => {
  const s = normalizeSecret('STRIPE', {
    kind: 'api', origin: 'https://API.example.com/', auth: { type: 'header', name: 'X-Api-Key', scheme: 'Bearer' }, key: 'k-1234',
    allow: { methods: ['post', 'GET'], paths: ['/v1/*'] }, rate: { max: 5, windowSec: 30 },
  });
  assert.equal(s.origin, 'https://api.example.com');
  assert.deepEqual(s.auth, { type: 'header', name: 'X-Api-Key', scheme: 'Bearer' });
  assert.deepEqual(s.allow.methods, ['POST', 'GET']);
  assert.deepEqual(s.rate, { max: 5, windowSec: 30 });
  assert.equal(s.allowPrivate, false);
  // default: GET/HEAD su tutto, 60/60
  const d = normalizeSecret('X', { kind: 'api', origin: 'https://a.test', auth: { type: 'query', name: 'api_key' }, key: 'k' });
  assert.deepEqual(d.allow, { methods: ['GET', 'HEAD'], paths: ['/*'] });
  assert.deepEqual(d.rate, { max: 60, windowSec: 60 });
  assert.deepEqual(d.auth, { type: 'query', name: 'api_key' });
  assert.throws(() => normalizeSecret('X', { kind: 'api', origin: 'https://a.test', auth: { type: 'header', name: 'X' }, key: '' }), /chiave/);
  assert.throws(() => normalizeSecret('X', { kind: 'api', origin: 'https://a.test', auth: { type: 'header', name: 'bad name' }, key: 'k' }), /auth\.name/);
  assert.throws(() => normalizeSecret('X', { kind: 'api', origin: 'https://a.test', auth: { type: 'header', name: 'X' }, key: 'k', allow: { methods: ['TRACE'] } }), /metodo/);
  assert.throws(() => normalizeSecret('X', { kind: 'api', origin: 'https://a.test', auth: { type: 'header', name: 'X' }, key: 'k', allow: { methods: ['GET'], paths: ['v1'] } }), /percorso/);
  assert.throws(() => normalizeSecret('X', { kind: 'api', origin: 'https://a.test', auth: { type: 'header', name: 'X' }, key: 'k', rate: { max: 0 } }), /rate\.max/);
});

test('normalizeSecret db: due motori, porta di default, sola lettura di default', () => {
  const pg = normalizeSecret('DB_RO', { kind: 'db', engine: 'postgres', host: 'db.test', database: 'app', user: 'app_ro', password: 'pw-db-1234' });
  assert.equal(pg.port, 5432);
  assert.equal(pg.tls, true);
  assert.equal(pg.readOnly, true);
  const mongo = normalizeSecret('MONGO', { kind: 'db', engine: 'mongodb', host: 'm.test', database: 'app', user: 'u', password: 'pw-db-5678', readOnly: false, tls: false });
  assert.equal(mongo.port, 27017);
  assert.equal(mongo.readOnly, false);
  assert.throws(() => normalizeSecret('X', { kind: 'db', engine: 'mysql', host: 'h', database: 'd', user: 'u', password: 'p' }), /engine/);
  assert.throws(() => normalizeSecret('X', { kind: 'db', engine: 'postgres', host: 'h', database: 'd', user: 'u', password: '' }), /password/);
  assert.throws(() => normalizeSecret('X', { kind: 'db', engine: 'postgres', host: 'h', database: 'd', user: 'u', password: 'p', port: 0 }), /porta/);
});

test('normalizeSecret generic: custodito, con use dichiarato oppure no', () => {
  const plain = normalizeSecret('GH', { kind: 'generic', value: 'ghp_finto_1234' });
  assert.equal(plain.use, null);
  const cmd = process.execPath;
  const prog = normalizeSecret('GH', { kind: 'generic', value: 'ghp_finto_1234', use: { type: 'program', mode: 'mcp', command: cmd, args: ['--serve'], env: 'GH_TOKEN' } });
  assert.deepEqual(prog.use, { type: 'program', mode: 'mcp', command: cmd, args: ['--serve'], env: 'GH_TOKEN', allowArgs: [] });
  assert.throws(() => normalizeSecret('X', { kind: 'generic', value: '' }), /valore/);
  assert.throws(() => normalizeSecret('X', { kind: 'generic', value: 'v', use: { type: 'program', mode: 'x', command: cmd, env: 'E' } }), /mutar|mode/);
  assert.throws(() => normalizeSecret('X', { kind: 'generic', value: 'v', use: { type: 'program', mode: 'exec', command: 'relativo', env: 'E' } }), /assoluto/);
  assert.throws(() => normalizeSecret('X', { kind: 'generic', value: 'v', use: { type: 'program', mode: 'exec', command: cmd, env: 'minuscolo' } }), /use\.env/);
});

test('secretValues include la credenziale di ogni tipo', () => {
  const pairs = [
    ['api', normalizeSecret('A', { kind: 'api', origin: 'https://a.test', auth: { type: 'header', name: 'X' }, key: 'k-api-1234' }), 'k-api-1234'],
    ['db', normalizeSecret('D', { kind: 'db', engine: 'postgres', host: 'h', database: 'd', user: 'u', password: 'pw-db-1234' }), 'pw-db-1234'],
    ['generic', normalizeSecret('G', { kind: 'generic', value: 'v-generic-1234' }), 'v-generic-1234'],
  ];
  for (const [name, secret, value] of pairs) {
    const found = secretValues(name, secret).map(([, v]) => v);
    assert.deepEqual(found, [value]);
    const redact = makeRedactor(secretValues(name, secret));
    assert.equal(redact(`valore ${value} fine`), `valore [REDACTED:${name}] fine`);
  }
});

test('generic: il comando dichiarato non deve essere scrivibile dagli altri utenti', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ysecret-cmd-'));
  const open = join(dir, 'aperto');
  writeFileSync(open, '#!/bin/sh\n');
  chmodSync(open, 0o777);
  const ok = join(dir, 'chiuso');
  writeFileSync(ok, '#!/bin/sh\n');
  chmodSync(ok, 0o755);
  assert.throws(
    () => normalizeSecret('X', { kind: 'generic', value: 'v', use: { type: 'program', mode: 'exec', command: open, env: 'ENV_X' } }),
    /scrivibile/,
  );
  assert.equal(normalizeSecret('X', { kind: 'generic', value: 'v', use: { type: 'program', mode: 'exec', command: ok, env: 'ENV_X' } }).use.command, ok);
});

// --- v34: secondo fattore dichiarato sul segreto e seed TOTP come segreto a sé ---

const SEED_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // 20 byte ASCII: seed finto, non un segreto vero

test('mfa totp: metodo dichiarato, seed solo per nome', () => {
  const s = normalizeSecret('BANCA', { kind: 'web', origin: 'https://app.test', loginUrl: 'https://app.test/login', fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'u', password: 'p', mfa: { method: 'totp', totp: { secret: 'TOTP_GITHUB' } } });
  assert.equal(s.mfa.method, 'totp');
  assert.equal(s.mfa.totp.secret, 'TOTP_GITHUB');
  const plain = normalizeSecret('BANCA2', { kind: 'web', origin: 'https://app.test', loginUrl: 'https://app.test/login', fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'u', password: 'p' });
  assert.equal(plain.mfa, undefined);
});

test('mfa email: TLS obbligatorio, porta 993 di default, regola per mittente', () => {
  const mfa = { method: 'email', email: { host: 'imap.test', tls: true, user: 'me@test', password: 'pw-imap', from: 'no-reply@test', codePattern: '\\b(\\d{6})\\b' } };
  const s = normalizeSecret('BANCA', { kind: 'web', origin: 'https://app.test', loginUrl: 'https://app.test/login', fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'u', password: 'p', mfa });
  assert.equal(s.mfa.email.port, 993);
  assert.equal(s.mfa.email.mailbox, 'INBOX');
  assert.equal(s.mfa.email.maxAgeSec, 300);
  assert.throws(() => normalizeSecret('X', { kind: 'web', origin: 'https://app.test', loginUrl: 'https://app.test/login', fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'u', password: 'p', mfa: { method: 'email', email: { ...mfa.email, tls: false } } }), /tls/i);
});

test('mfa: metodi e campi obbligatori, valori coerenti', () => {
  const web = { kind: 'web', origin: 'https://app.test', loginUrl: 'https://app.test/login', fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'u', password: 'p' };
  const bad = (mfa) => () => normalizeSecret('X', { ...web, mfa });
  assert.throws(bad({ method: 'magia' }), /method/);
  assert.throws(bad({ method: 'sms', sms: { sender: '+390000000000', codePattern: '\\d{6}' } }), /signingKey/);
  assert.throws(bad({ method: 'push', push: { mcp: 'ANDROID_MCP', textPattern: 'x' } }), /app/);
  assert.throws(bad({ method: 'push', push: { mcp: 'ANDROID_MCP', app: 'com.test' } }), /textPattern/);
  assert.throws(bad({ method: 'totp' }), /totp/);
  assert.throws(bad({ method: 'totp', totp: { secret: '' } }), /secret/);
  // campi extra ignorati, valori di default coerenti
  const sms = normalizeSecret('X', { ...web, mfa: { method: 'sms', sms: { signingKey: 'k-firma-sms', sender: '+39 000 000 0000', codePattern: '\\d{6}', extra: 'ignorato' } } }).mfa.sms;
  assert.equal(sms.maxSkewSec, 300);
  assert.equal(sms.codeTtlSec, 120);
  assert.equal(Object.hasOwn(sms, 'extra'), false);
  const push = normalizeSecret('X', { ...web, mfa: { method: 'push', push: { mcp: 'ANDROID_MCP', app: 'com.banca.app', textPattern: 'Conferma accesso' } } }).mfa.push;
  assert.equal(push.timeoutSec, 90);
  assert.equal(push.clockSkewSec, 60);
});

test('kind totp: seed cifrato nel vault, base32 validato, mai nei metadati', () => {
  const s = normalizeSecret('TOTP_GITHUB', { kind: 'totp', seed: SEED_B32, issuer: 'GitHub', account: 'me@test' });
  assert.equal(s.kind, 'totp');
  assert.equal(s.digits, 6);
  assert.equal(s.period, 30);
  assert.equal(s.algorithm, 'SHA1');
  assert.equal(s.issuer, 'GitHub');
  assert.throws(() => normalizeSecret('T', { kind: 'totp', seed: 'non-base32!' }), /base32/);
  assert.throws(() => normalizeSecret('T', { kind: 'totp', seed: 'MZXW6YTB' }), /10 byte/);
});

test('secretValues include seed TOTP, password IMAP e chiave SMS', () => {
  const totp = normalizeSecret('TOTP_GITHUB', { kind: 'totp', seed: SEED_B32 });
  assert.deepEqual(secretValues('TOTP_GITHUB', totp).map(([, v]) => v), [SEED_B32]);
  const web = { kind: 'web', origin: 'https://app.test', loginUrl: 'https://app.test/login', fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'u', password: 'p' };
  const email = normalizeSecret('E', { ...web, mfa: { method: 'email', email: { host: 'imap.test', tls: true, user: 'me@test', password: 'pw-imap-1234', from: 'n@test', codePattern: '\\d{6}' } } });
  assert.ok(secretValues('E', email).map(([, v]) => v).includes('pw-imap-1234'));
  const sms = normalizeSecret('S', { ...web, mfa: { method: 'sms', sms: { signingKey: 'k-firma-sms-1234', sender: '+390000000000', codePattern: '\\d{6}' } } });
  assert.ok(secretValues('S', sms).map(([, v]) => v).includes('k-firma-sms-1234'));
  // il redattore li oscura davvero
  const redact = makeRedactor(secretValues('S', sms));
  assert.equal(redact('chiave: k-firma-sms-1234'), 'chiave: [REDACTED:S]');
});

// --- security: il codePattern arriva dall'utente ma gira su testo dell'attaccante (ReDoS) ---

test('mfa: codePattern pericolosi rifiutati (quantificatori annidati, backreference, lookaround)', () => {
  const web = { kind: 'web', origin: 'https://app.test', loginUrl: 'https://app.test/login', fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'u', password: 'p' };
  const sms = (codePattern) => () => normalizeSecret('X', { ...web, mfa: { method: 'sms', sms: { signingKey: 'k-firma-sms-1234', sender: '+390000000000', codePattern } } });
  for (const bad of ['(a+)+b', '(a*)*b', '(a|aa)+b', '((a+))+', '(\\d+){1,}x']) {
    assert.throws(sms(bad), /ReDoS|annidat/, `deve rifiutare ${bad}`);
  }
  assert.throws(sms('(\\w)\\1{3}'), /backreference/);
  assert.throws(sms('(?=x)\\d+'), /lookaround/);
  // le regole normali restano ammesse
  for (const good of ['\\b(\\d{6})\\b', 'codice:? (\\d{4,8})', '(\\d{6})']) {
    assert.equal(normalizeSecret('X', { ...web, mfa: { method: 'sms', sms: { signingKey: 'k-firma-sms-1234', sender: '+390000000000', codePattern: good } } }).mfa.sms.codePattern, good);
  }
});

test('mfa: quantificatore opzionale annidato rifiutato, gruppo opzionale legittimo ammesso', () => {
  const web = { kind: 'web', origin: 'https://app.test', loginUrl: 'https://app.test/login', fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'u', password: 'p' };
  const sms = (codePattern) => () => normalizeSecret('X', { ...web, mfa: { method: 'sms', sms: { signingKey: 'k-firma-sms-1234', sender: '+390000000000', codePattern } } });
  // (a?)+ è esponenziale quanto (a+)+: il quantificatore opzionale dentro il gruppo va rifiutato
  for (const bad of ['(a?)+b', '(a{1,3})*b', '(\\d?)+x']) {
    assert.throws(sms(bad), /ReDoS|annidat/, `deve rifiutare ${bad}`);
  }
  // un gruppo reso facoltativo una volta sola non è una escalation
  for (const good of ['(\\d{6})?', '(\\d{6})']) {
    assert.equal(normalizeSecret('X', { ...web, mfa: { method: 'sms', sms: { signingKey: 'k-firma-sms-1234', sender: '+390000000000', codePattern: good } } }).mfa.sms.codePattern, good);
  }
});

test('mfa: gruppo con quantificatore variabile reso opzionale è rifiutato (bypass (a+)?b)', () => {
  const web = { kind: 'web', origin: 'https://app.test', loginUrl: 'https://app.test/login', fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'u', password: 'p' };
  const sms = (codePattern) => () => normalizeSecret('X', { ...web, mfa: { method: 'sms', sms: { signingKey: 'k-firma-sms-1234', sender: '+390000000000', codePattern } } });
  for (const bad of ['(a+)?b', '(a*)?b', '(a{1,3})?b', '(a+){2}b']) {
    assert.throws(sms(bad), /ReDoS|annidat/, `deve rifiutare ${bad}`);
  }
  // ripetizione a lunghezza fissa dentro un gruppo facoltativo: nessuna escalation
  for (const good of ['(\\d{6})?', '(\\d{6})', '(?:\\d{6})?']) {
    assert.equal(normalizeSecret('X', { ...web, mfa: { method: 'sms', sms: { signingKey: 'k-firma-sms-1234', sender: '+390000000000', codePattern: good } } }).mfa.sms.codePattern, good);
  }
});

// --- t79: MCP remoto ristretto (telefono Android) e azione esatta del push ---

const ARC_TOOLS = ['android_notification_list', 'android_notification_action'];
const TAILNET = 'http://100.64.0.7:8080';

const apiMcp = (extra = {}) =>
  normalizeSecret('ANDROID_PHONE', {
    kind: 'api',
    origin: TAILNET,
    auth: { type: 'header', name: 'Authorization', scheme: 'Bearer' },
    key: ['chiave','arc','finta'].join('-'),
    allow: { methods: ['POST'], paths: ['/mcp'] },
    allowPrivate: true,
    mcp: { tools: ARC_TOOLS, tailnetOnly: true, agentOnly: true },
    ...extra,
  });

test('api senza mcp: nessun campo in più, comportamento invariato', () => {
  const s = normalizeSecret('X', { kind: 'api', origin: 'https://a.test', auth: { type: 'header', name: 'X' }, key: 'k' });
  assert.equal('mcp' in s, false);
});

test('api.mcp: tool deduplicati, flag booleani con default false', () => {
  const s = apiMcp();
  assert.deepEqual(s.mcp, { tools: ARC_TOOLS, tailnetOnly: true, agentOnly: true });
  const plain = apiMcp({ mcp: { tools: ['android_notification_list', 'android_notification_list'] } });
  assert.deepEqual(plain.mcp, { tools: ['android_notification_list'], tailnetOnly: false, agentOnly: false });
});

test('api.mcp: elenco vuoto, wildcard, prefissi e nomi strani rifiutati', () => {
  for (const tools of [[], ['*'], ['android_*'], ['a b'], ['a/b'], ['x'.repeat(65)], new Array(65).fill('a')]) {
    assert.throws(() => apiMcp({ mcp: { tools } }), /tool|mcp\.tools/, JSON.stringify(tools).slice(0, 30));
  }
  assert.throws(() => apiMcp({ mcp: { tools: 'x' } }), /mcp\.tools/);
  assert.throws(() => apiMcp({ mcp: { tools: ['ok'], tailnetOnly: 'sì' } }), /tailnetOnly/);
  assert.throws(() => apiMcp({ mcp: [] }), /mcp/);
});

test('api.mcp.tailnetOnly: solo IP letterale della tailnet, con allowPrivate', () => {
  assert.equal(apiMcp().mcp.tailnetOnly, true);
  assert.equal(apiMcp({ origin: 'https://100.64.0.7:8443' }).mcp.tailnetOnly, true);
  assert.equal(apiMcp({ origin: 'http://[fd7a:115c:a1e0::5]:8080' }).mcp.tailnetOnly, true);
  // LAN, loopback, MagicDNS, wildcard e altri privati non sono la tailnet
  for (const origin of ['http://192.168.1.5:8080', 'http://127.0.0.1:8080', 'http://telefono.lan:8080', 'http://10.0.0.5:8080', 'https://app.example.com']) {
    assert.throws(() => apiMcp({ origin }), /tailnet/, origin);
  }
  // CGNAT è privato per il controllo SSRF: senza allowPrivate non si salva nemmeno
  assert.throws(() => apiMcp({ allowPrivate: false }), /allowPrivate/);
  // senza tailnetOnly un api privato resta com'era
  assert.equal('mcp' in normalizeSecret('X', { kind: 'api', origin: 'http://192.168.1.5:8080', auth: { type: 'header', name: 'X' }, key: 'k', allowPrivate: true }), false);
});

test('push.approveAction: opzionale, esatto e non vuoto', () => {
  const web = { kind: 'web', origin: 'https://app.test', loginUrl: 'https://app.test/login', fields: { user: '#u', pass: '#p', submit: '#s' }, username: 'u', password: 'p' };
  const push = (over) => normalizeSecret('BANCA', { ...web, mfa: { method: 'push', push: { mcp: 'ANDROID_MCP', app: 'com.banca.app', textPattern: 'Conferma', ...over } } }).mfa.push;
  assert.equal(push({ approveAction: 'Conferma' }).approveAction, 'Conferma');
  assert.equal('approveAction' in push({}), false, 'senza il campo il comportamento resta quello legacy');
  assert.throws(() => push({ approveAction: '' }), /approveAction/);
  assert.throws(() => push({ approveAction: 'x'.repeat(201) }), /approveAction/);
});

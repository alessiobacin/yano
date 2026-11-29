import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOrigin, originOf, normalizeSecret, secretValues } from '../lib/model.mjs';
import { makeRedactor } from '../lib/redact.mjs';
import ssh2 from 'ssh2';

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

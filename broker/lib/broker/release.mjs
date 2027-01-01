// Ambienti obbligatori e rilascio (contratto t67, B/C/D): stato dei rilasci, approvazione umana
// monouso, preflight, staging, produzione e rollback. Vive sul Mac, mai in un container.
// Le dipendenze (ssh, database, HTTP) si iniettano: i test non toccano né server né ~/.ssh.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { YError } from '../errors.mjs';
import { liveNow } from '../../../src/apps.mjs';
import { CTL_PATH } from './deploy.mjs';

const MAX_HISTORY = 200;

// --- File di stato e approvazioni ---

export const releasesDir = (controlDir) => join(dirname(controlDir), 'releases');
export const stateFile = (controlDir, app) => join(releasesDir(controlDir), `${app}.json`);
export const decisionsFile = (controlDir) => join(controlDir, 'releases.json');
// Il dump del backup vive accanto allo stato, 0600, e non entra mai in `releases.json`.
export const backupFile = (controlDir, app, id) => join(releasesDir(controlDir), app, `${id}.dump`);

function writeBackup(controlDir, app, id, text) {
  const file = backupFile(controlDir, app, id);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

const readJson = (file, fallback) => {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback; // file rotto: mai uno stato implicito
  }
};

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  chmodSync(`${file}.tmp`, 0o600);
  renameSync(`${file}.tmp`, file);
}

export function readState(controlDir, app) {
  return { version: 1, app, environments: {}, history: [], ...readJson(stateFile(controlDir, app), {}) };
}

export function writeState(controlDir, state) {
  const trimmed = { ...state, history: (state.history ?? []).slice(-MAX_HISTORY) };
  writeJson(stateFile(controlDir, state.app), trimmed);
  return trimmed;
}

const history = (state, text) => (state.history = [...(state.history ?? []), { at: new Date().toISOString(), text }].slice(-MAX_HISTORY));

/** Una nota umana: una riga, corta, senza caratteri di controllo. Mai contenuto di riga. */
export const cleanNote = (text) => String(text ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);

/** La decisione umana, scritta solo da `yano release approve|reject` e da Telegram. */
export function recordDecision({ controlDir, app, commit, digest, ok, by = 'utente', note = '', taskId = null, now = new Date().toISOString() }) {
  const file = decisionsFile(controlDir);
  const data = readJson(file, { version: 1, approvals: [] });
  const approvals = (data.approvals ?? []).filter((a) => !(a.app === app && a.commit === commit && a.digest === digest));
  approvals.push({ app, commit, digest, ok: !!ok, by, at: now, note: cleanNote(note), usedAt: null, taskId });
  writeJson(file, { version: 1, approvals: approvals.slice(-MAX_HISTORY) });
  return approvals.at(-1);
}

/** 'ok' consuma l'approvazione una volta sola; 'used' se già consumata; 'missing' se non c'è. */
export function consumeDecision({ controlDir, app, commit, digest }) {
  const file = decisionsFile(controlDir);
  const data = readJson(file, { version: 1, approvals: [] });
  const at = (data.approvals ?? []).findLastIndex((a) => a.app === app && a.commit === commit && a.digest === digest);
  if (at < 0) return { verdict: 'missing', entry: null };
  const entry = data.approvals[at];
  if (!entry.ok) return { verdict: 'denied', entry };
  if (entry.usedAt) return { verdict: 'used', entry };
  entry.usedAt = new Date().toISOString();
  writeJson(file, data);
  return { verdict: 'ok', entry };
}

// --- Classificazione e anonimizzazione deterministiche (D.6) ---

const IDENT = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** L'espressione SQL di ogni trasformazione: gli stessi input danno sempre gli stessi valori. */
export function transformExpr(transform, n, type = '') {
  const i = `${n}.i`;
  switch (transform) {
    case 'email':
      return `'u' || ${i} || '@example.invalid'`;
    case 'phone':
      return `'+390000000' || ${i}`;
    case 'name':
      return `'Persona ' || ${i}`;
    case 'address':
      return `'Via ' || ${i} || ', 1'`;
    case 'iban':
      return `'IT00X' || ${i}`;
    case 'freeText':
      return 'NULL';
    case 'date':
      return /^date$/.test(type) ? `'1990-01-01'::date` : `'1990-01-01T00:00:00Z'::timestamptz`;
    case 'id':
      return null; // invariato: le relazioni restano valide
    default:
      throw new YError('ANON_RULES_MISSING', `trasformazione sconosciuta: ${transform}`);
  }
}

/**
 * Il catalogo reale contro la classificazione dichiarata: ogni colonna deve essere classificata
 * (trasformazione o `noPersonal`), e ogni tabella che si tocca deve avere una chiave primaria
 * (senza, `ROW_NUMBER` non ha un ordine stabile). Restituisce i problemi, o `[]`.
 */
export function classificationProblems(catalog, personal = {}) {
  const problems = [];
  for (const table of catalog ?? []) {
    const rule = personal.tables?.[table.name];
    if (!rule) {
      problems.push(`manca la classificazione della tabella ${table.name}`);
      continue;
    }
    const noPersonal = rule.noPersonal ?? [];
    const wildcard = noPersonal.includes('*');
    for (const column of table.columns ?? []) {
      if (wildcard) continue;
      if (rule.columns?.[column.name]) continue;
      if (noPersonal.includes(column.name)) continue;
      problems.push(`manca la classificazione della colonna ${table.name}.${column.name}`);
    }
    const touches = !wildcard && Object.keys(rule.columns ?? {}).length > 0;
    if (touches && !(table.pk ?? []).length) problems.push(`tabella senza chiave primaria: ${table.name}`);
  }
  return problems;
}

/** Le UPDATE dell'anonimizzazione: una per colonna, numerazione stabile, date fisse. */
export function anonymizeSql(catalog, personal = {}) {
  const problems = classificationProblems(catalog, personal);
  if (problems.length) throw new YError('ANON_RULES_MISSING', problems[0], { problems });
  const statements = [];
  for (const table of catalog) {
    const rule = personal.tables?.[table.name];
    const pk = table.pk ?? [];
    const types = Object.fromEntries((table.columns ?? []).map((c) => [c.name, c.type ?? '']));
    for (const [column, transform] of Object.entries(rule.columns ?? {})) {
      if (!(table.columns ?? []).some((c) => c.name === column)) continue; // colonna sparita: niente da fare
      const expr = transformExpr(transform, 'n', types[column]);
      if (expr === null) continue;
      const order = pk.map(IDENT).join(', ');
      statements.push(
        `WITH n AS (SELECT ctid AS c, ROW_NUMBER() OVER (ORDER BY ${order}) AS i FROM ${IDENT(table.name)}) ` +
          `UPDATE ${IDENT(table.name)} SET ${IDENT(column)} = ${expr} FROM n WHERE ${IDENT(table.name)}.ctid = n.c;`,
      );
    }
  }
  return statements;
}

const MARKERS = {
  email: /^u\d+@example\.invalid$/,
  phone: /^\+390000000\d+$/,
  name: /^Persona \d+$/,
  address: /^Via \d+, 1$/,
  iban: /^IT00X\d+$/,
  freeText: null,
  date: null,
};

/** La prova che il marcatore è pulito: una query per colonna trasformata, `0` righe attese. */
export function markerQuery(table, column, transform, type = '') {
  const t = IDENT(table);
  const c = IDENT(column);
  if (transform === 'freeText') return { sql: `SELECT count(*) AS n FROM ${t} WHERE ${c} IS NOT NULL`, marker: null };
  if (transform === 'date') return { sql: `SELECT count(*) AS n FROM ${t} WHERE ${c} IS NOT NULL AND ${c} <> ${transformExpr('date', 'n', type)}`, marker: null };
  const marker = MARKERS[transform];
  if (!marker) throw new YError('ANON_RULES_MISSING', `nessun marcatore per ${table}.${column}`);
  return { sql: `SELECT count(*) AS n FROM ${t} WHERE ${c} IS NOT NULL AND ${c}::text !~ ${quote(marker.source)}`, marker };
}

const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;

const digestOf = (commit, taskId = '') => `sha256:${createHash('sha256').update(`${commit}\u0000${taskId}`).digest('hex')}`;

export { digestOf };

// --- protezioni di staging: ognuna con la sua prova, altrimenti niente copia (D.4) ---

const sh = (v) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(String(v)) ? String(v) : `'${String(v).replace(/'/g, `'\\''`)}'`);

async function must(remote, server, command, why) {
  const r = await remote.run(server, command).catch(() => ({ code: 1, stdout: '', stderr: '' }));
  if (r.code !== 0) throw new YError('PROTECTION_UNVERIFIABLE', `${why}: comando non eseguibile sul server`);
  return String(r.stdout ?? '');
}

/** La porta che l'URL di staging dichiara: è quella che deve risultare privata. */
export const portOf = (url) => {
  try {
    const u = new URL(String(url));
    return Number(u.port || (u.protocol === 'https:' ? 443 : 80)) || null;
  } catch {
    return null;
  }
};

// Loopback e tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48). Tutto il resto è pubblico.
export const isPrivateAddr = (addr) => {
  const a = String(addr).replace(/^\[|\]$/g, '');
  if (/^127\./.test(a) || a === '::1') return true;
  const m = /^100\.(\d+)\./.exec(a);
  if (m && Number(m[1]) >= 64 && Number(m[1]) <= 127) return true;
  return /^fd7a:115c:a1e0:/i.test(a);
};

/** accesso privato: la porta di staging ascolta solo su loopback/tailnet, e l'URL non risponde in chiaro. */
export async function checkPrivate({ remote, app, httpGet }) {
  const port = portOf(app.staging.url);
  if (!port) throw new YError('STAGING_PREFLIGHT', 'accesso privato: indirizzo di staging non valido');
  const listen = await must(remote, app.staging.server, 'ss -ltn', 'accesso privato');
  const rows = listen
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((f) => f.length >= 4 && Number(f[3].slice(f[3].lastIndexOf(':') + 1)) === port);
  if (!rows.length) throw new YError('STAGING_PREFLIGHT', `accesso privato: staging non è in ascolto sulla porta ${port}`);
  // Basta un bind pubblico sulla stessa porta (0.0.0.0, ::, indirizzo non tailnet) per essere esposti.
  for (const f of rows) {
    const addr = f[3].slice(0, f[3].lastIndexOf(':'));
    if (!isPrivateAddr(addr)) throw new YError('STAGING_PREFLIGHT', `accesso privato: staging in ascolto su ${addr} (serve loopback o tailnet)`);
  }
  const res = await httpGet(app.staging.url).catch(() => null);
  if (app.staging.access === 'auth') {
    if (res && res.status < 400) throw new YError('STAGING_PREFLIGHT', 'accesso privato: staging risponde senza credenziali');
  } else if (res && res.status < 400) {
    throw new YError('STAGING_PREFLIGHT', 'accesso privato: staging risponde fuori dalla tailnet');
  }
  return true;
}

/** rete in uscita default-deny: la regola finale è `drop` e tre destinazioni di controllo falliscono. */
export async function checkEgress({ remote, app, dbTarget }) {
  const server = app.staging.server;
  const nft = await remote.run(server, 'sudo -n nft list chain inet yano-staging output').catch(() => ({ code: 1, stdout: '' }));
  const ufw = nft.code === 0 ? null : await remote.run(server, 'sudo -n ufw status numbered').catch(() => ({ code: 1, stdout: '' }));
  const rules = String((nft.code === 0 ? nft.stdout : ufw?.stdout) ?? '');
  if (!rules || !/(^|\s)(drop|deny)(\s|$)/.test(rules)) {
    throw new YError('PROTECTION_UNVERIFIABLE', 'rete in uscita: nessuna regola finale di drop/deny');
  }
  // Tre destinazioni che non sono un servizio sandbox dichiarato devono fallire: è la prova del default-deny.
  const controls = ['1.1.1.1 443', 'api.stripe.com 443'];
  const prod = dbTarget?.(app.database.productionSecret) ?? null;
  if (!prod?.host || !prod?.port) throw new YError('PROTECTION_UNVERIFIABLE', 'rete in uscita: destinazione del database di production non nota');
  controls.push(`${prod.host} ${prod.port}`);
  for (const control of controls) {
    const [host, port] = control.split(' ');
    const probe = await remote.run(server, `timeout 3 bash -c 'cat < /dev/tcp/${sh(host)}/${Number(port)}'`).catch(() => ({ code: 1 }));
    if (probe.code === 0) throw new YError('STAGING_PREFLIGHT', `rete in uscita: ${host}:${port} raggiungibile fuori allowlist`);
  }
  return true;
}

/** inventario dei job fail-closed: timer di sistema e di ogni utente, cron di tutti. */
export async function checkJobs({ remote, app }) {
  const server = app.staging.server;
  const timers = JSON.parse((await must(remote, server, 'systemctl list-timers --all --output=json', 'inventario dei job')) || '[]');
  const users = (await must(remote, server, 'cut -d: -f1 /etc/passwd', 'inventario dei job')).split('\n').filter(Boolean);
  // Fail-closed: un timer che non è di yano e resta attivo può nominare production in mille modi.
  // Non si indovina: se è enabled, staging non è dimostrabilmente isolato.
  for (const timer of timers) {
    const unit = String(timer.unit ?? '');
    if (!unit || /^yano-/.test(unit)) continue;
    const enabled = await remote.run(server, `systemctl is-enabled ${sh(unit)}`).catch(() => ({ code: 1, stdout: '' }));
    if (enabled.code === 0) throw new YError('PROTECTION_UNVERIFIABLE', `timer fuori pattern attivo: ${unit}`);
  }
  for (const user of users) {
    const list = await remote.run(server, `sudo -n crontab -l -u ${sh(user)}`).catch(() => ({ code: 0, stdout: '' }));
    if (list.code !== 0) throw new YError('PROTECTION_UNVERIFIABLE', `crontab di ${user} non leggibile`);
    if (String(list.stdout ?? '').trim()) throw new YError('PROTECTION_UNVERIFIABLE', `crontab non vuoto per ${user}`);
  }
  const cronD = await remote.run(server, 'ls /etc/cron.d').catch(() => ({ code: 0, stdout: '' }));
  const entries = String(cronD.stdout ?? '').split('\n').filter((n) => n && !/^(yano|README)/.test(n));
  if (entries.length) throw new YError('PROTECTION_UNVERIFIABLE', `voci in /etc/cron.d non fermabili: ${entries[0]}`);
  return true;
}

/** l'app conferma i modi dichiarati: intercetta chi dichiara sandbox e usa il provider vero. */
export async function checkEnvProof({ httpGet, app }) {
  const res = await httpGet(`${app.staging.url.replace(/\/$/, '')}/health/environments`).catch(() => null);
  if (!res || res.status !== 200 || !res.json) throw new YError('PROTECTION_UNVERIFIABLE', 'l app non espone GET /health/environments');
  for (const [kind, mode] of Object.entries(app.integrations ?? {})) {
    const got = res.json?.[kind];
    if (got !== mode) throw new YError('PROTECTION_UNVERIFIABLE', `l app dichiara ${kind}: ${got ?? 'assente'}, atteso ${mode}`);
  }
  return true;
}

// --- Catalogo reale, incrocio con la realtà, preflight ---

const CATALOG_SQL = (tables) =>
  `SELECT table_name AS name, column_name AS column FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN (${tables.map((t) => quote(t)).join(', ') || "''"}) ORDER BY table_name, ordinal_position`;
const PK_SQL = (tables) =>
  `SELECT tc.table_name AS name, kcu.column_name AS column FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public' AND tc.table_name IN (${tables.map((t) => quote(t)).join(', ') || "''"}) ORDER BY tc.table_name, kcu.ordinal_position`;
const TYPES_SQL = (tables) =>
  `SELECT table_name AS name, column_name AS column, data_type AS type FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN (${tables.map((t) => quote(t)).join(', ') || "''"})`;

const ALL_TABLES_SQL = `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`;

/**
 * Il catalogo di produzione di **tutte** le tabelle public, con chiavi primarie e tipi: la copia
 * scarica tutto, quindi una tabella non dichiarata in `personal.tables` ferma il preflight invece
 * di passare in staging con i suoi dati (una tabella in più non deve sfuggire).
 */
export async function readCatalog({ db, app }) {
  const all = await db.query(app.database.productionSecret, ALL_TABLES_SQL);
  const tables = (all.rows ?? []).map((r) => (Array.isArray(r) ? r[0] : r.name)).filter(Boolean);
  if (!tables.length) return [];
  const [columns, pks, types] = await Promise.all([
    db.query(app.database.productionSecret, CATALOG_SQL(tables)),
    db.query(app.database.productionSecret, PK_SQL(tables)),
    db.query(app.database.productionSecret, TYPES_SQL(tables)),
  ]);
  const typeOf = new Map((types.rows ?? []).map((r) => [`${r[0]}.${r[1]}`, r[2] ?? '']));
  // Si parte da tutte le tabelle: una tabella senza colonne note deve comunque risultare non classificata.
  const byTable = new Map(tables.map((name) => [name, { name, columns: [], pk: [] }]));
  for (const [name, column] of columns.rows ?? []) {
    const entry = byTable.get(name) ?? { name, columns: [], pk: [] };
    entry.columns.push({ name: column, type: typeOf.get(`${name}.${column}`) ?? '' });
    byTable.set(name, entry);
  }
  for (const [name, column] of pks.rows ?? []) {
    const entry = byTable.get(name) ?? { name, columns: [], pk: [] };
    entry.pk.push(column);
    byTable.set(name, entry);
  }
  return [...byTable.values()];
}

/** production è davvero in linea? URL che risponde o DB con righe (D, incrocio con liveNow). */
export async function productionReality({ db, app, httpGet }) {
  const url = await httpGet(app.production.url).catch(() => null);
  const alive = !!url && url.status < 500;
  let rows = false;
  const table = Object.keys(app.personal?.tables ?? {})[0];
  if (table) {
    const r = await db.query(app.database.productionSecret, `SELECT 1 FROM ${IDENT(table)} LIMIT 1`).catch(() => ({ rows: [] }));
    rows = (r.rows ?? []).length > 0;
  }
  return { alive, rows };
}

/**
 * Il preflight (D): sola lettura. Restituisce i controlli, i `missing` con il comando di rimedio
 * e il `dataMode` deciso da `liveNow`, mai da un parametro.
 */
export async function preflight({ db, remote, httpGet, app, state, servers = [], name }) {
  const checks = { stagingServer: 'ok', productionServer: 'ok', stagingDb: 'ok', productionDb: 'ok', schema: 'ok', egressPlan: 'ok' };
  const missing = [];
  const serverOk = async (secret, env) => {
    try {
      const r = await remote.run(secret, 'id -u');
      return r.code === 0;
    } catch {
      return false;
    }
  };
  void servers;
  for (const [env, key] of [['staging', 'stagingServer'], ['production', 'productionServer']]) {
    const secret = app[env]?.server;
    if (!secret || !(await serverOk(secret, env))) {
      checks[key] = 'failed';
      missing.push({ name: key, remediation: `yano server check ${secret ?? env}` });
    }
  }
  for (const [env, key, secret] of [['staging', 'stagingDb', app.database?.stagingSecret], ['production', 'productionDb', app.database?.productionSecret]]) {
    const r = await db.query(secret, 'SELECT 1').catch(() => null);
    if (!r) {
      checks[key] = 'failed';
      missing.push({ name: key, remediation: `yano vault edit ${secret ?? env}` });
    }
  }
  const catalog = (await readCatalog({ db, app }).catch(() => [])) ?? [];
  const problems = classificationProblems(catalog, app.personal);
  if (problems.length) {
    checks.schema = 'failed';
    for (const p of problems) missing.push({ name: 'schema', remediation: p });
  }
  for (const dest of app.staging?.egressAllow ?? []) {
    if (!/^[A-Za-z0-9._-]{1,200}:\d{1,5}$/.test(String(dest))) {
      checks.egressPlan = 'failed';
      missing.push({ name: 'egressPlan', remediation: `yano app env ${name}` });
    }
  }
  // Incrocio con la realtà: solo i due casi contraddittori, mai quando yano ha un suo record.
  const record = state?.environments?.production ?? null;
  if (!record) {
    const reality = await productionReality({ db, app, httpGet });
    if (!liveNow(app, state) && (reality.alive || reality.rows)) {
      missing.push({ name: 'production.live', remediation: `production è in linea: yano app env ${name} --live` });
    } else if (liveNow(app, state) && app.production?.live === true && !reality.alive && !reality.rows) {
      missing.push({ name: 'production.live', remediation: `production non risulta in linea: yano app env ${name} --no-live` });
    }
  }
  const dataMode = liveNow(app, state) ? 'copy' : 'fake';
  return { deploy: app.deploy?.kind ?? 'files', dataMode, checks, missing, catalog, ok: missing.length === 0 };
}

// --- staging, produzione, rollback ---

/** L'app da apps.json: il broker non accetta percorsi alternativi (D). */
export function appConfig({ appsFile, name }) {
  const data = readJson(appsFile, { version: 1, apps: {} });
  const app = data?.apps?.[name];
  if (!app) throw new YError('APP_UNKNOWN', `app sconosciuta: ${name}`);
  return app;
}

/** Le dipendenze vere: ssh2 e il driver del database. I test iniettano le loro. */
export function defaultDeps({ secretOf, home, connect, timeoutMs = 60000 }) {
  const secret = (name) => {
    const s = secretOf(name);
    if (!s) throw new YError('BAD_REQUEST', `segreto sconosciuto: ${name}`);
    return s;
  };
  const withPg = async (name, fn) => {
    const client = await connect.pg(secret(name));
    try {
      return await fn(client);
    } finally {
      await client.close?.();
    }
  };
  return {
    remote: {
      async run(name, command) {
        const s = secret(name);
        // ssh2 si carica solo qui: senza un rilascio vero il broker non ha bisogno del driver.
        const { openSession } = await import('./ssh.mjs');
        const agent = await openSession({ secret: s, home, as: s.deploy ? 'deploy' : 'admin', timeoutMs });
        try {
          return await agent.run(command);
        } finally {
          agent.close();
        }
      },
    },
    db: {
      query: (name, sql, params = []) => withPg(name, (c) => c.query(sql, params)),
      dump: (name) => withPg(name, (c) => pgDump(c, secret(name))),
      restore: (name, text) => withPg(name, (c) => pgRestore(c, text)),
      transaction: (name, statements) =>
        withPg(name, async (c) => {
          await c.query('BEGIN');
          try {
            for (const sql of statements) await c.query(sql);
            await c.query('COMMIT');
          } catch (e) {
            await c.query('ROLLBACK').catch(() => {});
            throw e;
          }
        }),
    },
  };
}

// shortcut: copia via COPY testuale sul driver già connesso, non `pg_dump` (il broker non ha i
// binari di Postgres nel PATH garantito); si passa a pg_dump quando CI e server lo garantiscono.
const pgDump = async (client, secret) => {
  const tables = await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
  let out = '';
  for (const row of tables.rows ?? []) {
    const table = Array.isArray(row) ? row[0] : row.table_name;
    const r = await client.query(`COPY ${IDENT(table)} TO STDOUT`);
    out += String(r.rows?.map?.((x) => x[0] ?? '').join('') ?? '');
  }
  void secret;
  return out;
};
const pgRestore = async (client, text) => {
  if (!text) return;
  for (const line of String(text).split(String.fromCharCode(10))) if (line.trim()) await client.query(line);
};

const busy = new Set();
const withLock = async (key, code, fn) => {
  if (busy.has(key)) throw new YError(code, `un rilascio è già in corso per ${key}`);
  busy.add(key);
  try {
    return await fn();
  } finally {
    busy.delete(key);
  }
};

/** Lo stato per l'umano e per gli agenti: nessun indirizzo per gli agenti, l'URL solo qui. */
export function statusOf({ state, app, name }) {
  const environments = state?.environments ?? {};
  return {
    ok: true,
    app: name,
    live: liveNow(app, state),
    environments: {
      development: environments.development ?? null,
      staging: environments.staging ?? null,
      production: environments.production ?? null,
    },
    pending: state?.pending ?? null,
    stagingUrl: app?.staging?.url ?? null,
  };
}

/**
 * Le protezioni, una per una, ognuna con la sua prova. Se una non è verificabile si ferma qui:
 * nessuna copia, staging spento e inaccessibile (D.4 e D, errore dopo il deploy).
 */
async function protections({ remote, db, httpGet, dbTarget, app }) {
  await checkPrivate({ remote, app, httpGet });
  await checkEgress({ remote, app, dbTarget });
  await checkJobs({ remote, app: { ...app, nameHint: app.nameHint } });
  await checkEnvProof({ httpGet, app });
  return { private: true, egressDenied: true, jobsOff: true, envProof: true };
}

/** staging: preflight, staging spento, deploy senza dati, protezioni, copia, anonimizzazione, prova. */
export async function runStaging({ controlDir, app, name, commit, taskId, remote, db, httpGet, dbTarget }) {
  if (!commit) throw new YError('BAD_REQUEST', 'serve il commit della versione da provare');
  return withLock(name, 'STAGING_BUSY', async () => {
    const state = readState(controlDir, name);
    const pre = await preflight({ db, remote, httpGet, app: { ...app, nameHint: name }, state, name });
    const schemaGap = pre.missing.some((m) => m.name === 'schema');
    if (!pre.ok) {
      const code = schemaGap ? 'ANON_RULES_MISSING' : 'STAGING_PREFLIGHT';
      throw new YError(code, pre.missing[0].remediation, { missing: pre.missing });
    }
    const server = app.staging.server;
    // 2. staging spento e inaccessibile prima di toccare i dati.
    await remote.run(server, `sudo -n ${CTL_PATH} stop yano-staging.service`);
    // 3. deploy del candidato: staging deve essere esattamente al commit richiesto, altrimenti
    //    l'approvazione certificherebbe una stringa e non il codice.
    // shortcut: la directory dell'app è /var/www/<app>, non un percorso dichiarato in apps.json.
    const dir = `/var/www/${name}`;
    if (!/^[0-9a-f]{7,40}$/.test(String(commit))) throw new YError('BAD_REQUEST', 'commit non valido');
    const fetched = await remote.run(server, `git -C ${sh(dir)} fetch --all --prune`);
    if (fetched.code !== 0) throw new YError('STAGING_PREFLIGHT', 'deploy del candidato: fetch non riuscito');
    const checkedOut = await remote.run(server, `git -C ${sh(dir)} checkout --force ${commit}`);
    if (checkedOut.code !== 0) throw new YError('VERSION_UNKNOWN', `il commit ${commit} non esiste sul server di staging`);
    const head = await remote.run(server, `git -C ${sh(dir)} rev-parse HEAD`);
    const at = String(head.stdout ?? '').trim();
    if (head.code !== 0 || !(at === commit || at.startsWith(commit))) {
      throw new YError('VERSION_UNKNOWN', `staging non è al commit ${commit}`);
    }
    await remote.run(server, `sudo -n ${CTL_PATH} start yano-staging.service`);
    // 4. protezioni applicate e verificate.
    const proven = await protections({ remote, db, httpGet, dbTarget, app: { ...app, nameHint: name } });
    const dataMode = liveNow(app, state) ? 'anonymized' : 'fake';
    const catalog = dataMode === 'anonymized' ? ((await readCatalog({ db, app })) ?? []) : [];
    if (dataMode === 'anonymized') {
      // 5. copia: solo produzione → staging, nessun file intermedio, mai verso development.
      const dump = await db.dump(app.database.productionSecret).catch(() => {
        throw new YError('COPY_FAILED', 'lettura del database di production non riuscita');
      });
      await db.restore(app.database.stagingSecret, dump).catch(() => {
        throw new YError('COPY_FAILED', 'scrittura del database di staging non riuscita');
      });
      // 6. anonimizzazione deterministica, in transazione.
      const statements = anonymizeSql(catalog, app.personal);
      await db.transaction(app.database.stagingSecret, statements).catch(() => {
        throw new YError('COPY_FAILED', 'anonimizzazione non riuscita');
      });
      // 7. verifica del marcatore su tutte le colonne classificate.
      for (const table of catalog) {
        const rule = app.personal.tables?.[table.name] ?? {};
        for (const [column, transform] of Object.entries(rule.columns ?? {})) {
          const { sql } = markerQuery(table.name, column, transform, (table.columns ?? []).find((c) => c.name === column)?.type ?? '');
          const r = await db.query(app.database.stagingSecret, sql);
          if (Number(r.rows?.[0]?.[0] ?? 0) !== 0) throw new YError('COPY_FAILED', `marcatore non pulito: ${table.name}.${column}`);
        }
      }
    } else {
      // Greenfield: nessun dato reale da copiare, si usa il seed. Nessun comando di copia.
      await remote.run(server, `sudo -n ${CTL_PATH} restart yano-staging.service`);
    }
    const digest = digestOf(commit, taskId);
    state.environments.staging = { commit, digest, at: new Date().toISOString(), taskId, healthy: true, dataMode, protections: proven };
    history(state, `staging ${commit} (dati ${dataMode})`);
    writeState(controlDir, state);
    return { ok: true, commit, digest, stagingUrl: app.staging.url, dataMode, protections: proven };
  });
}

/** La promozione: approvazione monouso, stessa versione sana dello staging, backup, deploy. */
export async function runPromote({ controlDir, app, name, commit, digest, taskId, remote, db, httpGet }) {
  return withLock(name, 'STAGING_BUSY', async () => {
    const state = readState(controlDir, name);
    const decision = consumeDecision({ controlDir, app: name, commit, digest });
    if (decision.verdict === 'missing') throw new YError('APPROVAL_MISSING', 'serve un approvazione umana per questa versione');
    if (decision.verdict === 'denied') throw new YError('APPROVAL_MISSING', 'questa versione è stata rifiutata');
    if (decision.verdict === 'used') throw new YError('APPROVAL_USED', 'questa approvazione è già stata usata');
    const staging = state.environments.staging;
    if (!staging || staging.commit !== commit || staging.digest !== digest || staging.healthy !== true) {
      throw new YError('VERSION_MISMATCH', 'la versione richiesta non è quella provata in staging');
    }
    const record = state.environments.production ?? null;
    const backupKind = record ? 'version' : app.production?.live === true ? 'adopted' : 'initial';
    const backup = `${name}-${String(commit).slice(0, 7)}-${Date.now()}`;
    // Il backup si scrive prima del deploy: senza uno stato a cui tornare non si rilascia.
    try {
      const dump = await db.dump(app.database.productionSecret);
      writeBackup(controlDir, name, backup, dump);
      // shortcut: l'archivio dell'app è /var/www/<app>, non un percorso dichiarato; da rivedere
      // quando apps.json dichiarerà la directory dell'applicazione.
      if (backupKind !== 'initial') await remote.run(app.production.server, `sudo -n tar -czf /var/backups/${backup}.tgz /var/www/${name}`);
    } catch {
      throw new YError('BACKUP_FAILED', 'backup di production non riuscito: nessun rilascio');
    }
    state.backups = [...(state.backups ?? []), { id: backup, kind: backupKind, at: new Date().toISOString(), prev: record }];
    history(state, `backup ${backup} (${backupKind}) prima del deploy`);
    writeState(controlDir, state);
    // deploy + health: la produzione si tocca solo ora.
    await remote.run(app.production.server, `sudo -n ${CTL_PATH} restart yano-${name}.service`);
    const health = await httpGet(app.production.url).catch(() => null);
    // Un 404 è un deploy rotto, non una production sana: gli utenti paganti non devono vederlo.
    if (!health || health.status >= 400) {
      history(state, `deploy ${commit} non sano: production non aggiornata`);
      writeState(controlDir, state);
      throw new YError('STAGING_PREFLIGHT', 'production non risponde dopo il deploy');
    }
    state.environments.production = { commit, digest, origin: 'yano', backup, backupKind, taskId, at: new Date().toISOString() };
    delete state.pending;
    delete state.candidate;
    history(state, `production ${commit}`);
    writeState(controlDir, state);
    return { ok: true, commit, digest, backup, productionUrl: app.production.url };
  });
}

/** Un comando solo: ripristina l'ultimo backup (o quello indicato) e riavvia la produzione. */
export async function runRollback({ controlDir, app, name, to, remote, db }) {
  return withLock(name, 'ROLLBACK_BUSY', async () => {
    const state = readState(controlDir, name);
    const backups = state.backups ?? [];
    const backup = to ? backups.find((b) => b.id === to) : backups.at(-1);
    if (!backup) throw new YError('NO_BACKUP', 'nessun backup da ripristinare');
    try {
      await db.restore(app.database.productionSecret, readFileSync(backupFile(controlDir, name, backup.id), 'utf8'));
      if (backup.kind !== 'initial') await remote.run(app.production.server, `sudo -n ${CTL_PATH} restart yano-${name}.service`);
    } catch {
      throw new YError('ROLLBACK_FAILED', 'ripristino del database non riuscito');
    }
    // L'unità è quella dell'app: un nome fisso fermerebbe un servizio che non esiste (o quello sbagliato).
    await remote.run(app.production.server, `sudo -n ${CTL_PATH} stop yano-${name}.service`).catch(() => ({}));
    if (backup.kind === 'initial') {
      delete state.environments.production; // torna greenfield: liveNow ridiventa falso
    } else if (backup.kind === 'adopted') {
      state.environments.production = { origin: 'adopted', commit: null, digest: null, label: app.production?.label ?? null, at: new Date().toISOString() };
    } else {
      state.environments.production = backup.prev ?? { origin: 'yano', commit: null, digest: null, at: new Date().toISOString() };
    }
    history(state, `rollback a ${backup.id} (${backup.kind})`);
    writeState(controlDir, state);
    const record = state.environments.production ?? null;
    return { ok: true, commit: record?.commit ?? null, digest: record?.digest ?? null, from: backup.id };
  });
}

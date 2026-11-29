// Proxy di database: si autentica il broker con i driver ufficiali, l'agente manda solo query.
// I driver si importano pigramente: senza un segreto db non servono, e nei test si iniettano finti.
import { YError } from '../errors.mjs';
import { classifyDb } from '../../../src/classify.mjs';

const ROW_LIMIT = 1000;

export function dbCommand(body = {}) {
  const op = body.op;
  if (op === 'query') return `DB query ${body.sql}`;
  if (op === 'find') return `DB find ${body.collection} ${JSON.stringify(body.filter ?? {})}`;
  return `DB command ${JSON.stringify(body.command ?? {})}`;
}

export function classifyDbBody(body = {}) {
  const op = body.op;
  if (op === 'query') return classifyDb('query', body.sql);
  if (op === 'find') return classifyDb('find', '');
  return classifyDb(op, body.command);
}

export function validateDb(body, secret) {
  if (secret.engine === 'postgres') {
    if (body.op !== 'query') throw new YError('BAD_REQUEST', 'per postgres serve op: query');
    if (typeof body.sql !== 'string' || !body.sql.trim()) throw new YError('BAD_REQUEST', 'sql mancante');
    if (Buffer.byteLength(body.sql) > 64 * 1024) throw new YError('BAD_REQUEST', 'sql troppo lungo');
    const params = body.params ?? [];
    if (!Array.isArray(params) || params.length > 1000) throw new YError('BAD_REQUEST', 'params deve essere un elenco');
    for (const p of params) {
      if (p !== null && !['string', 'number', 'boolean'].includes(typeof p) && !(p instanceof Date)) {
        throw new YError('BAD_REQUEST', 'params: solo valori semplici');
      }
    }
    return { op: 'query', sql: body.sql, params };
  }
  if (secret.engine === 'mongodb') {
    if (body.op === 'find') {
      if (typeof body.collection !== 'string' || !body.collection.trim()) throw new YError('BAD_REQUEST', 'collection mancante');
      const limit = body.limit === undefined ? 100 : Number(body.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new YError('BAD_REQUEST', 'limit deve essere tra 1 e 1000');
      const filter = body.filter ?? {};
      if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw new YError('BAD_REQUEST', 'filter non valido');
      if (body.projection !== undefined && (typeof body.projection !== 'object' || Array.isArray(body.projection))) throw new YError('BAD_REQUEST', 'projection non valida');
      return { op: 'find', collection: body.collection, filter, projection: body.projection, limit };
    }
    if (body.op === 'command') {
      const command = body.command;
      if (!command || typeof command !== 'object' || Array.isArray(command) || !Object.keys(command).length) throw new YError('BAD_REQUEST', 'command non valido');
      return { op: 'command', command };
    }
    throw new YError('BAD_REQUEST', 'per mongodb serve op: find o command');
  }
  throw new YError('UNSUPPORTED', `motore non supportato: ${secret.engine}`);
}

/** Driver reali: nessuna connessione finché non c'è un segreto db nel broker. */
export function defaultConnect() {
  return {
    async pg(secret) {
      let Client;
      try {
        ({ Client } = await import('pg'));
      } catch {
        throw new YError('UPSTREAM_ERROR', 'driver pg non installato nel broker (npm i pg)');
      }
      const client = new Client({
        host: secret.host, port: secret.port, database: secret.database,
        user: secret.user, password: secret.password, ssl: secret.tls ? { rejectUnauthorized: true } : false,
        connectionTimeoutMillis: 10000,
      });
      await client.connect();
      return {
        async query(sql, params) {
          const r = await client.query({ text: sql, values: params, rowMode: 'array' });
          return { fields: r.fields.map((f) => f.name), rows: r.rows };
        },
        close: () => client.end(),
      };
    },
    async mongo(secret) {
      let MongoClient;
      try {
        ({ MongoClient } = await import('mongodb'));
      } catch {
        throw new YError('UPSTREAM_ERROR', 'driver mongodb non installato nel broker (npm i mongodb)');
      }
      const url = `mongodb://${encodeURIComponent(secret.user)}:${encodeURIComponent(secret.password)}@${secret.host}:${secret.port}/${encodeURIComponent(secret.database)}${secret.tls ? '?tls=true' : ''}`;
      const client = new MongoClient(url, { serverSelectionTimeoutMS: 10000 });
      await client.connect();
      const db = client.db(secret.database);
      return {
        async find(collection, filter, { projection, limit } = {}) {
          return db.collection(collection).find(filter, { projection }).limit(limit ?? 100).toArray();
        },
        async command(command) {
          return db.command(command);
        },
        close: () => client.close(),
      };
    },
  };
}

/** Esegue l'operazione con il driver (iniettato nei test). Output redatto dal chiamante. */
export async function runDb({ secret, req, connect = defaultConnect() }) {
  const handles = connect && secret.engine === 'postgres' ? connect.pg : connect?.mongo;
  if (typeof handles !== 'function') throw new YError('UPSTREAM_ERROR', `driver ${secret.engine} non disponibile`);
  const db = await handles(secret);
  try {
    if (req.op === 'query') {
      const r = await db.query(req.sql, req.params);
      const rows = r.rows.slice(0, ROW_LIMIT);
      return {
        engine: 'postgres',
        command: req.sql.trim().split(/\s+/)[0].toUpperCase(),
        rowCount: r.rows.length,
        columns: r.fields ?? [],
        rows,
        truncated: r.rows.length > ROW_LIMIT,
      };
    }
    if (req.op === 'find') {
      const docs = await db.find(req.collection, req.filter, { projection: req.projection, limit: req.limit });
      return { engine: 'mongodb', count: docs.length, documents: docs };
    }
    const result = await db.command(req.command);
    return { engine: 'mongodb', result };
  } finally {
    await db.close?.();
  }
}

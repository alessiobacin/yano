// Lettore Paperclip: gira SUL server Paperclip, in sola lettura. Nessun valore viene stampato:
// i valori escono solo dentro i frame del segreto, sul canale SSH (già cifrato end-to-end).
// Le funzioni sono pure e testabili senza Postgres: la connessione arriva come `db`.
import { createDecipheriv } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export const SET_READ_ONLY = "SET default_transaction_read_only = on";

// Corrispondenza colonna→campo: un adattatore dichiarato, non indovinato. Se nessun candidato c'è,
// si esce con PC_SCHEMA_UNSUPPORTED e l'elenco dei soli nomi trovati.
export const COLUMNS = {
  secret: {
    id: ["id", "secret_id"],
    name: ["name", "key", "label", "slug"],
    provider: ["provider", "service", "kind"],
    version: ["version", "revision"],
    updatedAt: ["updated_at", "updatedAt", "modified_at"],
    expiresAt: ["expires_at", "expiresAt", "expiry"],
    internal: ["internal", "is_internal"],
    oauth: ["oauth", "is_oauth"],
    value: ["value", "secret", "encrypted_value", "ciphertext"],
    company: ["company_id", "company"],
  },
  mcp: {
    name: ["name", "server", "key"],
    transport: ["transport", "type"],
    command: ["command", "cmd"],
    args: ["args", "arguments"],
    envKeys: ["env_keys", "envKeys", "env"],
    argSecretRefs: ["arg_secret_refs", "argSecretRefs"],
    url: ["url", "remote_url", "endpoint"],
    headerKeys: ["header_keys", "headerKeys", "headers"],
    roles: ["roles"],
    agents: ["agents"],
  },
  assignment: {
    secret: ["secret", "secret_name", "secret_id"],
    target: ["target", "agent", "role"],
    targetKind: ["target_kind", "targetKind", "kind"],
  },
};

const REQUIRED = { secret: ["name", "value"], mcp: ["name"], assignment: ["secret", "target"] };

const truthy = (v) => v === true || v === 1 || v === "1" || v === "t" || v === "true";
const list = (v) => {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== "string" || !v) return [];
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
  } catch {
    return v.split(",").map((s) => s.trim()).filter(Boolean);
  }
};

/** Colonne disponibili + tabella dichiarata → {map, missing}, con i soli nomi. */
export function resolveColumns(available = [], spec = {}) {
  const have = new Set(available.map((c) => String(c)));
  const map = {};
  const missing = [];
  for (const [field, candidates] of Object.entries(spec)) {
    const found = candidates.find((c) => have.has(c));
    if (found) map[field] = found;
    else missing.push(field);
  }
  return { map, missing };
}

const safeName = (name) => /^[a-z_][a-z0-9_]*$/.test(name);

/** La tabella dei segreti: `company_secrets*` che ha davvero nome e valore. */
export function pickSecretTable(schema = {}) {
  for (const table of Object.keys(schema).filter((t) => /^company_secrets/.test(t) && safeName(t)).sort()) {
    const { map, missing } = resolveColumns(schema[table], COLUMNS.secret);
    if (!REQUIRED.secret.some((f) => missing.includes(f))) return { table, map };
  }
  return null;
}

/** Tabelle MCP / assegnazioni citate dal plugin mcp-import: si riconoscono per nome e colonne. */
export function pickTable(schema = {}, re, kind) {
  for (const table of Object.keys(schema).filter((t) => re.test(t) && safeName(t)).sort()) {
    const { map, missing } = resolveColumns(schema[table], COLUMNS[kind]);
    if (!REQUIRED[kind].some((f) => missing.includes(f))) return { table, map };
  }
  return null;
}

/** Schema inaccettabile: solo nomi di tabelle e colonne, mai valori. */
export function schemaUnsupported(schema = {}) {
  const found = Object.entries(schema).map(([t, cols]) => `${t}(${cols.join(", ")})`).join("; ") || "nessuna tabella";
  return { code: "PC_SCHEMA_UNSUPPORTED", message: `schema Paperclip non riconosciuto — colonne trovate: ${found}` };
}

export function discoverSql() {
  return `SELECT coalesce(json_agg(t), '[]'::json)::text AS rows FROM (SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY table_name, ordinal_position) t`;
}

/** Un solo SELECT per tabella, risultato in JSON: niente parsing di separatori, niente sorprese. */
export function selectSql(table, map) {
  const fields = Object.entries(map).map(([field, col]) => `${col} AS "${field}"`).join(", ");
  return `SELECT coalesce(json_agg(t), '[]'::json)::text AS rows FROM (SELECT ${fields} FROM ${table}) t`;
}

export function statements(map, { table = "company_secrets" } = {}) {
  return [SET_READ_ONLY, selectSql(table, map)];
}

export function groupColumns(rows = []) {
  const schema = {};
  for (const row of rows) (schema[row.table_name] ??= []).push(row.column_name);
  return schema;
}

// --- Buste ---

export function loadKey(text) {
  const raw = String(text ?? "").trim();
  const buf = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (buf.length !== 32) throw new Error("PC_KEY_INVALID");
  return buf;
}

/** Percorso della master key: `--key-file` (una sessione ssh non eredita l'ambiente del server)
 *  oppure `PAPERCLIP_SECRETS_MASTER_KEY_FILE`. */
export function keyPath(argv = [], env = process.env) {
  const explicit = argv.find((a) => a.startsWith("--key-file="))?.slice("--key-file=".length);
  return explicit || env.PAPERCLIP_SECRETS_MASTER_KEY_FILE || null;
}

export function keyFromPath(file) {
  if (!file) return null;
  try {
    return loadKey(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export const keyFromEnv = (env = process.env) => keyFromPath(env.PAPERCLIP_SECRETS_MASTER_KEY_FILE);

/**
 * Busta accettata solo con un prefisso noto; prefisso ignoto → il record si esclude e il valore
 * non si tocca (non si prova a indovinare).
 */
export function decryptValue(raw, key) {
  const text = String(raw ?? "");
  const m = /^([A-Za-z0-9][A-Za-z0-9_+-]{0,23}):/.exec(text);
  if (!m) return { value: text, notEncrypted: true };
  const format = m[1].toLowerCase();
  const payload = text.slice(m[0].length);
  if (format === "plain") return { value: payload };
  if (format !== "aes-256-gcm" && format !== "gcm") return { unknownFormat: format };
  if (!key) return { error: "PC_NO_KEY" };
  const buf = Buffer.from(payload, "base64");
  if (buf.length < 12 + 16) return { error: "PC_UNREADABLE" };
  try {
    const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return { value: Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8") };
  } catch {
    return { error: "PC_UNREADABLE" };
  }
}

// --- Frame ---

const emit = (write, frame) => write(JSON.stringify(frame));

const row = (raw, map) => ({
  id: raw.id ?? null,
  name: raw.name ?? null,
  company: raw.company ?? null,
  provider: raw.provider ?? null,
  version: Number(raw.version ?? 0) || 0,
  updatedAt: raw.updatedAt ?? null,
  expiresAt: raw.expiresAt ?? null,
  internal: truthy(raw.internal),
  oauth: truthy(raw.oauth),
  value: raw.value ?? "",
});

/**
 * Gira sul server: legge lo schema, poi i segreti/MCP/assegnazioni, e scrive un frame per riga.
 * `write` è l'unica uscita (in produzione lo stdout del canale SSH).
 */
export async function run({ argv = [], db, key = keyFromPath(keyPath(argv)), write = (line) => process.stdout.write(`${line}\n`) }) {
  const home = argv.find((a) => a.startsWith("--home="))?.slice("--home=".length) ?? null;
  const counts = { secret: 0, mcp: 0, assignment: 0, warn: 0 };
  const fail = (code, message) => {
    emit(write, { type: "error", code, message });
    emit(write, { type: "end", counts });
    return { error: code, counts };
  };

  let schema;
  try {
    schema = groupColumns(db.query(discoverSql()));
  } catch (e) {
    return fail(e.code ?? "PC_QUERY_FAILED", `information_schema non leggibile: ${String(e.message ?? e).slice(0, 200)}`);
  }
  emit(write, { type: "meta", paperclipHome: home, schema, client: db.client ?? "x" });

  const secrets = pickSecretTable(schema);
  if (!secrets) return fail(schemaUnsupported(schema).code, schemaUnsupported(schema).message);

  if (!secrets.map.expiresAt) {
    emit(write, { type: "warn", code: "expiry_unknown", message: "nessuna colonna di scadenza: le chiavi scadute non si distinguono" });
    counts.warn += 1;
  }

  let rows = [];
  try {
    rows = db.query(selectSql(secrets.table, secrets.map));
  } catch (e) {
    return fail(e.code ?? "PC_QUERY_FAILED", `lettura dei segreti fallita: ${String(e.message ?? e).slice(0, 200)}`);
  }

  for (const raw of rows.map((r) => row(r, secrets.map)).sort((a, b) => a.name.localeCompare(b.name) || b.version - a.version)) {
    const opened = decryptValue(raw.value, key);
    if (opened.unknownFormat) {
      emit(write, { type: "warn", code: "format_unknown", name: raw.name, message: `${raw.name}: busta ${opened.unknownFormat} non riconosciuta` });
      counts.warn += 1;
      continue;
    }
    if (opened.error) {
      emit(write, { type: "warn", code: "unreadable", name: raw.name, message: `${raw.name}: ${opened.error}` });
      counts.warn += 1;
      continue;
    }
    emit(write, { type: "secret", record: { ...raw, value: opened.value, notEncrypted: opened.notEncrypted === true } });
    counts.secret += 1;
  }

  const mcpTable = pickTable(schema, /mcp/i, "mcp");
  if (!mcpTable) {
    emit(write, { type: "warn", code: "mcp_table_missing", message: "nessuna tabella MCP riconosciuta: si importano solo i segreti" });
    counts.warn += 1;
  } else {
    for (const raw of db.query(selectSql(mcpTable.table, mcpTable.map))) {
      emit(write, {
        type: "mcp",
        record: {
          name: raw.name ?? null,
          transport: raw.transport ?? "stdio",
          command: raw.command ?? null,
          args: list(raw.args),
          envKeys: list(raw.envKeys),
          argSecretRefs: list(raw.argSecretRefs),
          url: raw.url ?? null,
          headerKeys: list(raw.headerKeys),
          roles: list(raw.roles),
          agents: list(raw.agents),
        },
      });
      counts.mcp += 1;
    }
  }

  const assignTable = pickTable(schema, /assignment|grant/i, "assignment");
  if (!assignTable) {
    emit(write, { type: "warn", code: "assignment_table_missing", message: "nessuna tabella di assegnazioni riconosciuta: nessuna proposta di permessi" });
    counts.warn += 1;
  } else {
    for (const raw of db.query(selectSql(assignTable.table, assignTable.map))) {
      const target = String(raw.target ?? "");
      emit(write, {
        type: "assignment",
        record: { secret: raw.secret ?? null, target, targetKind: raw.targetKind ?? (target.includes(":") ? target.split(":")[0] : "role") },
      });
      counts.assignment += 1;
    }
  }

  emit(write, { type: "end", counts });
  return { counts };
}

// --- Connessione (solo sul server; nessun valore in argv) ---

export function psqlBin(home, env = process.env) {
  if (env.PAPERCLIP_PG_BIN) return env.PAPERCLIP_PG_BIN;
  const candidates = [home && join(home, "pgsql", "bin", "psql"), home && join(home, "bin", "psql")].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  return found ?? "psql";
}

/**
 * Argomenti e ambiente di psql: la password di un URL di connessione esce da argv (visibile a `ps`
 * e nel registro dei comandi) e passa solo in PGPASSWORD. Le due `-c` stanno nella stessa sessione,
 * così la sola lettura vale per il SELECT che segue.
 */
export function psqlArgs({ pgUrl, sql } = {}) {
  const env = {};
  let conn = pgUrl;
  if (conn) {
    try {
      const u = new URL(conn);
      if (u.password) {
        env.PGPASSWORD = decodeURIComponent(u.password);
        u.password = "";
        conn = u.toString();
      }
    } catch {
      conn = pgUrl; // URL non valido: lo dirà psql, senza valori stampati da noi
    }
  }
  const args = [...(conn ? [conn] : []), "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", SET_READ_ONLY];
  if (sql) args.push("-c", sql);
  return { args, env };
}

export function psqlDb({ bin = "psql", pgUrl } = {}) {
  return {
    client: bin,
    query(sql) {
      const { args, env } = psqlArgs({ pgUrl, sql });
      const out = spawnSync(bin, args, { encoding: "utf8", env: { ...process.env, ...env } });
      if (out.error) throw Object.assign(new Error(`client Postgres non trovato: ${bin}`), { code: "PC_NO_PSQL" });
      if (out.status !== 0) throw new Error(String(out.stderr ?? "").replace(/:[^:@/]*@/, ":***@").slice(0, 300) || `psql uscita ${out.status}`);
      return JSON.parse(String(out.stdout ?? "[]").trim() || "[]");
    },
  };
}

if (process.argv[1] === "-") {
  const argv = process.argv.slice(2);
  const home = argv.find((a) => a.startsWith("--home="))?.slice("--home=".length) ?? process.env.PAPERCLIP_HOME;
  const pgUrl = argv.find((a) => a.startsWith("--pg-url="))?.slice("--pg-url=".length);
  if (process.stdout.isTTY) {
    // I frame contengono valori: vanno sul canale SSH, mai su un terminale.
    process.stderr.write("PC_NO_TTY: i frame contengono valori e passano solo sul canale SSH\n");
    process.exitCode = 1;
  } else {
    run({ argv, db: psqlDb({ bin: psqlBin(home), pgUrl }) }).then((r) => {
      if (r.error) process.exitCode = 1;
    });
  }
}

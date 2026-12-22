// API come fonte del catalogo di strumenti: da una descrizione OpenAPI 3.x (JSON) a operazioni che l'agente
// cerca, descrive e chiama senza avere nel prompt l'elenco intero. La chiamata passa SEMPRE dal broker
// (POST /v1/http): origine fissa, chiave inserita dal broker, redazione, autorizzazioni. Qui non c'è rete né segreti.
// Solo logica e file: l'estensione è un adattatore. Vedi docs/mcp-tools.md.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { capResult, decideId, estimateTokens, matches, summarizeArgs } from "./mcptools.mjs";

const METHODS = ["get", "put", "post", "delete", "patch", "head", "options"];
const MAX_REF_DEPTH = 12;
export const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const slug = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();

function pointer(spec, ref) {
  let node = spec;
  for (const part of String(ref).slice(2).split("/")) {
    node = node?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
    if (node === undefined) return undefined;
  }
  return node;
}

/** Risolve i `$ref` locali (#/...). I cicli e le profondità eccessive diventano un segnaposto, mai un errore. */
export function deref(spec, node, seen = [], depth = 0) {
  if (!node || typeof node !== "object") return node;
  if (depth > MAX_REF_DEPTH) return { type: "object", description: "(troppo annidato)" };
  if (Array.isArray(node)) return node.map((n) => deref(spec, n, seen, depth + 1));
  if (typeof node.$ref === "string") {
    if (!node.$ref.startsWith("#/")) return { type: "object", description: `(riferimento esterno non risolto: ${node.$ref.slice(0, 80)})` };
    if (seen.includes(node.$ref)) return { type: "object", description: `(ricorsivo: ${node.$ref.split("/").pop()})` };
    const target = pointer(spec, node.$ref);
    return target === undefined ? { description: "(riferimento mancante)" } : deref(spec, target, [...seen, node.$ref], depth + 1);
  }
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, deref(spec, v, seen, depth + 1)]));
}

/** Notazione compatta di uno schema: costa molti meno token dello schema JSON. */
export function compact(schema, depth = 0) {
  if (!schema || typeof schema !== "object") return "any";
  if (schema.enum) return schema.enum.slice(0, 12).map((v) => JSON.stringify(v)).join("|") + (schema.enum.length > 12 ? "|…" : "");
  const alt = schema.oneOf ?? schema.anyOf;
  if (alt) return alt.slice(0, 4).map((s) => compact(s, depth + 1)).join(" | ");
  if (schema.allOf) return schema.allOf.map((s) => compact(s, depth + 1)).join(" & ");
  const type = schema.type ?? (schema.properties ? "object" : schema.items ? "array" : "any");
  if (type === "array") return `[${compact(schema.items, depth + 1)}]`;
  if (type === "object" || schema.properties) {
    if (depth >= 4) return "{…}";
    const required = new Set(schema.required ?? []);
    const entries = Object.entries(schema.properties ?? {});
    const shown = entries.slice(0, 30).map(([k, v]) => `${k}${required.has(k) ? "" : "?"}: ${compact(v, depth + 1)}`);
    if (entries.length > 30) shown.push(`… altri ${entries.length - 30}`);
    return shown.length ? `{ ${shown.join(", ")} }` : "object";
  }
  return schema.format ? `${type}(${schema.format})` : type;
}

const text = (v) => String(v ?? "").replace(/\s+/g, " ").trim();

/** Operazioni di una descrizione OpenAPI. `secret` è il segreto api della cassaforte che le serve. */
export function operationsFrom(spec, secret) {
  if (!spec || typeof spec !== "object" || !spec.paths || typeof spec.openapi !== "string" || !spec.openapi.startsWith("3.")) {
    throw new Error("serve una descrizione OpenAPI 3.x in JSON (campo openapi e paths)");
  }
  const ops = [];
  const used = new Set();
  for (const [route, item] of Object.entries(spec.paths)) {
    const shared = (item.parameters ?? []).map((p) => deref(spec, p));
    for (const method of METHODS) {
      const op = item[method];
      if (!op || typeof op !== "object") continue;
      let name = slug(op.operationId || `${method}_${route}`);
      for (let n = 2; used.has(name); n++) name = `${slug(op.operationId || `${method}_${route}`)}_${n}`;
      used.add(name);
      const own = (op.parameters ?? []).map((p) => deref(spec, p));
      const byKey = new Map();
      for (const p of [...shared, ...own]) if (p?.name && ["path", "query"].includes(p.in)) byKey.set(`${p.in}:${p.name}`, p);
      const params = [...byKey.values()].map((p) => ({ name: p.name, in: p.in, required: p.in === "path" || p.required === true, schema: p.schema ?? {}, description: text(p.description) }));
      const seenArg = new Set();
      for (const p of params) { p.arg = seenArg.has(p.name) ? `${p.in}_${p.name}` : p.name; seenArg.add(p.name); }
      const unsupported = [...shared, ...own].filter((p) => p?.name && p.required && !["path", "query"].includes(p.in));
      const bodyDef = deref(spec, op.requestBody);
      const json = bodyDef?.content?.["application/json"] ?? Object.entries(bodyDef?.content ?? {}).find(([k]) => /json/.test(k))?.[1];
      const responses = Object.entries(op.responses ?? {}).slice(0, 8).map(([code, r]) => {
        const d = deref(spec, r);
        const s = d?.content?.["application/json"]?.schema;
        return { code, description: text(d?.description).slice(0, 120), shape: s ? compact(s).slice(0, 400) : "" };
      });
      ops.push({
        id: `${secret}.${name}`, secret, name, method: method.toUpperCase(), path: route,
        summary: text(op.summary), description: text(op.description).slice(0, 600), tags: (op.tags ?? []).map(String),
        params, hasBody: Boolean(bodyDef), bodyRequired: bodyDef?.required === true, bodySchema: json?.schema ?? null,
        responses, deprecated: op.deprecated === true, unsupported: unsupported.map((p) => `${p.in}:${p.name}`),
      });
    }
  }
  const hash = crypto.createHash("sha256").update(JSON.stringify(ops.map((o) => [o.id, o.method, o.path, o.params, o.bodySchema]))).digest("hex").slice(0, 12);
  return { ops, hash, servers: (spec.servers ?? []).map((s) => s.url).filter(Boolean) };
}

/** Catalogo da una cartella: `<segreto>.json` per ogni segreto api. I file illeggibili si saltano e si segnalano. */
export function loadCatalog(dir) {
  const catalog = { ops: [], bySecret: {}, problems: [] };
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^[A-Za-z0-9_-]+\.json$/.test(f)).sort(); } catch { return catalog; }
  for (const f of files) {
    const secret = f.slice(0, -5);
    try {
      const { ops, hash } = operationsFrom(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")), secret);
      catalog.ops.push(...ops);
      catalog.bySecret[secret] = { operations: ops.length, hash };
    } catch (err) {
      catalog.problems.push(`${f}: ${err.message}`);
    }
  }
  return catalog;
}

const words = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9àèéìòù]+/).filter((w) => w.length > 1);

/** Ricerca per parole (BM25 semplificato su nome, tag, riassunto, percorso, descrizione). Deterministica, senza dipendenze. */
export function search(ops, query, { limit = 5, allowed = () => true } = {}) {
  const q = [...new Set(words(query))];
  const pool = ops.filter((o) => allowed(o));
  if (!q.length || !pool.length) return [];
  const docs = pool.map((o) => {
    const f = { name: words(o.name), tags: words(o.tags.join(" ")), summary: words(o.summary), path: words(o.path), description: words(o.description) };
    return { o, f, len: Object.values(f).reduce((n, a) => n + a.length, 0) || 1 };
  });
  const avg = docs.reduce((n, d) => n + d.len, 0) / docs.length;
  const W = { name: 3, tags: 2, summary: 2, path: 1.5, description: 1 };
  const scored = docs.map((d) => {
    let score = 0;
    for (const t of q) {
      const df = docs.filter((x) => Object.values(x.f).some((a) => a.includes(t))).length;
      if (!df) continue;
      const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
      for (const [field, weight] of Object.entries(W)) {
        const tf = d.f[field].filter((w) => w === t).length;
        if (tf) score += idf * weight * ((tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (d.len / avg))));
      }
    }
    return { o: d.o, score };
  }).filter((x) => x.score > 0);
  scored.sort((a, b) => b.score - a.score || a.o.id.localeCompare(b.o.id));
  return scored.slice(0, Math.max(1, Math.min(Number(limit) || 5, 20))).map((x) => x.o);
}

/** Una riga per risultato: è tutto ciò che entra nel contesto finché l'agente non chiede la descrizione. */
export const line = (o) => `${o.id}  ${o.method} ${o.path}${o.summary ? ` — ${o.summary.slice(0, 110)}` : ""}${o.deprecated ? " (deprecata)" : ""}`;

/** Descrizione di una sola operazione, compatta: come chiamarla e che forma ha la risposta. */
export function describe(o, { max = 3500 } = {}) {
  const out = [`${o.method} ${o.path}  [${o.id}]${o.deprecated ? "  (deprecata)" : ""}`];
  if (o.summary || o.description) out.push([o.summary, o.description].filter(Boolean).join(". ").slice(0, 700));
  if (o.params.length) {
    out.push("Argomenti:");
    for (const p of o.params) out.push(`  ${p.arg} (${p.in}${p.required ? ", obbligatorio" : ""}): ${compact(p.schema)}${p.description ? ` — ${p.description.slice(0, 120)}` : ""}`);
  }
  if (o.hasBody) out.push(`  body${o.bodyRequired ? " (obbligatorio)" : ""}: ${o.bodySchema ? compact(o.bodySchema) : "qualsiasi JSON"}`);
  if (o.unsupported.length) out.push(`Attenzione: richiede parametri non supportati (${o.unsupported.join(", ")}): la chiamata può fallire.`);
  if (o.responses.length) out.push(`Risposte: ${o.responses.map((r) => `${r.code}${r.shape ? ` ${r.shape}` : r.description ? ` ${r.description}` : ""}`).join("; ")}`);
  out.push(`Chiamala con yano_api_call({ id: "${o.id}", args: { ${[...o.params.filter((p) => p.required).map((p) => `${p.arg}: …`), ...(o.hasBody ? ["body: …"] : [])].join(", ")} } })`);
  const full = out.join("\n");
  return full.length > max ? `${full.slice(0, max)}\n[… descrizione troncata a ${max} caratteri: ${full.length - max} omessi …]` : full;
}

const checkType = (schema, v) => {
  const t = schema?.type;
  if (!t || v === null) return true;
  if (t === "integer") return Number.isInteger(v) || (typeof v === "string" && /^-?\d+$/.test(v));
  if (t === "number") return Number.isFinite(Number(v));
  if (t === "boolean") return typeof v === "boolean" || v === "true" || v === "false";
  if (t === "array") return Array.isArray(v) || typeof v === "string";
  if (t === "string") return typeof v !== "object";
  return true;
};

/**
 * Richiesta per il broker. Valida gli argomenti, compone il percorso (valori codificati; "." e ".." rifiutati)
 * e restituisce { method, path, query, headers, body }. L'origine e la chiave le mette il broker.
 */
export function buildRequest(o, args = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("args deve essere un oggetto");
  const known = new Set([...o.params.map((p) => p.arg), ...(o.hasBody ? ["body"] : [])]);
  const stray = Object.keys(args).filter((k) => !known.has(k));
  if (stray.length) throw new Error(`argomenti sconosciuti per ${o.id}: ${stray.join(", ")} (ammessi: ${[...known].join(", ") || "nessuno"})`);
  const missing = o.params.filter((p) => p.required && args[p.arg] === undefined).map((p) => p.arg);
  if (o.hasBody && o.bodyRequired && args.body === undefined) missing.push("body");
  if (missing.length) throw new Error(`mancano gli argomenti obbligatori di ${o.id}: ${missing.join(", ")}`);
  const query = {};
  let route = o.path;
  for (const p of o.params) {
    const v = args[p.arg];
    if (v === undefined) continue;
    if (!checkType(p.schema, v)) throw new Error(`${p.arg}: atteso ${compact(p.schema)}`);
    const s = Array.isArray(v) ? v.join(",") : String(v);
    if (p.in === "path") {
      if (s === "" || s === "." || s === "..") throw new Error(`${p.arg}: valore non ammesso nel percorso`);
      route = route.replace(`{${p.name}}`, encodeURIComponent(s));
    } else query[p.name] = s;
  }
  if (/\{[^}]+\}/.test(route)) throw new Error(`percorso con parametri non risolti: ${route}`);
  const req = { method: o.method, path: route, query, headers: { accept: "application/json" } };
  if (o.hasBody && args.body !== undefined) {
    req.body = typeof args.body === "string" ? args.body : JSON.stringify(args.body);
    req.headers["content-type"] = "application/json";
  }
  return req;
}

/** Risposta del broker (`{ status, body, truncated }`) in testo per l'agente, con tetto e indicatore. */
export function formatResponse(res, { max, save } = {}) {
  const status = Number(res?.status ?? 0);
  let body = typeof res?.body === "string" ? res.body : res?.bodyBase64 ? `[binario, ${res.bodyBytes ?? "?"} byte]` : "";
  try { body = JSON.stringify(JSON.parse(body)); } catch { /* non è JSON: resta com'è */ }
  const head = `HTTP ${status}${res?.truncated ? " (risposta troncata dal broker a 1 MiB)" : ""}`;
  const capped = capResult(body, { max, save });
  return { isError: status >= 400 || status === 0, text: `${head}\n${capped ?? body}` };
}

export { matches };

/**
 * Le tre operazioni che l'agente vede (cerca, descrivi, chiama), con le dipendenze iniettate:
 *  policy   profilo MCP dell'agente: governa anche le API, con identificatori `segreto.operazione`
 *  usable   () => Promise<Set<string>|null>: i segreti che il broker concede a questo team (null = non so)
 *  broker   (segreto, richiesta, comando) => Promise<{ status, body… }>: chiama /v1/http e gestisce da sé le autorizzazioni del broker (428)
 *  refuse   (segreto, comando, motivo) => Promise<string|null>: l'autorizzazione di chi ha chiesto il lavoro; testo se negata o in attesa
 *  command  richiesta → comando canonico per l'autorizzazione (lo stesso di yano_http)
 *  record   misura di una chiamata (mai argomenti né contenuti)
 *  save     testo intero → percorso del file con l'integrale
 * Gli errori sono eccezioni: pi li riporta all'agente come errore dello strumento.
 */
export function createApiTools({ catalog, policy = null, usable = async () => null, broker, refuse = async () => null, command = (r) => `${r.method} ${r.path}`, record = () => {}, save, max }) {
  const find = (id) => catalog.ops.find((o) => o.id === String(id ?? ""));
  const timed = async (tool, server, fn) => {
    const t0 = Date.now();
    let out, isError = false, decision = "allow";
    try { out = await fn((d) => (decision = d)); return out; } catch (err) { isError = true; throw err; } finally {
      const text = typeof out === "string" ? out : "";
      record({ server, tool, ms: Date.now() - t0, bytes: Buffer.byteLength(text), tokensEst: estimateTokens(text), isError, via: "api", decision });
    }
  };
  const visible = async () => {
    const granted = await usable().catch(() => null);
    return (o) => decideId(policy, o.secret, o.name).action !== "deny" && (!granted || granted.has(o.secret));
  };
  return {
    search: ({ query, limit, secret } = {}) => timed("search", secret ?? "api", async () => {
      const ok = await visible();
      const hits = search(catalog.ops, query, { limit: limit ?? 5, allowed: (o) => ok(o) && (!secret || o.secret === secret) });
      return hits.length ? `${hits.map(line).join("\n")}\nDescrivi un'operazione con yano_api_describe({ id }).` : "Nessuna operazione trovata: prova altre parole, in italiano o in inglese.";
    }),
    describe: ({ id } = {}) => timed("describe", find(id)?.secret ?? "api", async (decision) => {
      const o = find(id);
      const ok = await visible();
      if (!o || !ok(o)) { decision("deny"); throw new Error(`operazione sconosciuta o non consentita: ${id}. Cercala con yano_api_search.`); }
      return describe(o);
    }),
    call: ({ id, args } = {}, { toolCallId } = {}) => timed("call", find(id)?.secret ?? "api", async (decision) => {
      const o = find(id);
      const ok = await visible();
      if (!o || !ok(o)) { decision("deny"); throw new Error(`operazione sconosciuta o non consentita: ${id}. Cercala con yano_api_search.`); }
      const verdict = decideId(policy, o.secret, o.name);
      const req = buildRequest(o, args ?? {});
      if (verdict.action === "approve") {
        const why = await refuse(o.secret, `API ${o.id} ${summarizeArgs(args)}`, verdict.reason);
        if (why) { decision("deny"); throw new Error(why); }
      }
      const res = await broker(o.secret, req, command(req));
      const { isError, text } = formatResponse(res, { max, save: save ? (t) => save(t, toolCallId) : undefined });
      if (isError) throw new Error(text);
      return text;
    }),
  };
}

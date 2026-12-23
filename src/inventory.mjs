// Inventario deterministico del progetto: nessun LLM, nessun token (contratto v36, C).
// O è completo, o non è un inventario: ogni costrutto visto e non classificato finisce in
// `unrecognized` e l'esito ha `hash: null`.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ALWAYS_SKIP = new Set(["node_modules", ".git", ".yano"]);
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");

// Glob minima della perimetro dichiarata: `dist/` esclude la cartella, `*.min.js` i file.
function globRe(glob) {
  const g = String(glob).replace(/^\.?\//, "");
  const body = g
    .split("/")
    .filter(Boolean)
    .map((seg) => (seg === "**" ? ".*" : seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")))
    .join("/");
  const tail = g.endsWith("/") ? "/" : "";
  return new RegExp(`^${body}${tail}`, "i");
}

// Dipendenze note: integrazione = SDK riconoscibile fra le dipendenze del progetto.
const INTEGRATIONS = {
  stripe: "stripe",
  "@stripe/stripe-js": "stripe",
  "@aws-sdk/client-s3": "aws",
  "aws-sdk": "aws",
  twilio: "twilio",
  "@sendgrid/mail": "sendgrid",
  openai: "openai",
  "@anthropic-ai/sdk": "anthropic",
  "@supabase/supabase-js": "supabase",
  firebase: "firebase",
  "@google-cloud/storage": "gcp",
  "@slack/web-api": "slack",
  "@octokit/rest": "github",
};

const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const base = (file) => path.basename(file).replace(/\.[^.]+$/, "");

function walk(dir, root, rel = "") {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (ALWAYS_SKIP.has(e.name)) continue;
      out.push(...walk(dir, root, r));
    } else out.push(r);
  }
  return out;
}

// Riconosce una rotta/API scritta come stringa letterale: `router.get("/api/x", …)`.
const ROUTE = /\b(?:router|app|server|fastify)\s*\.\s*(get|post|put|patch|delete|all)\s*\(/g;
// Un job: `cron.schedule("…", …)`, `nodeCron.schedule`, `setInterval(…)` in una cartella jobs/.
const CRON = /([\w$.]+)\s*\.\s*schedule\s*\(/g;
const PRISMA_MODEL = /^\s*model\s+(\w+)\s*\{/gm;
const PRISMA_FIELD = /^\s{2,}(\w+)\s+\w+/gm;
const SQL_TABLE = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`']?([\w.]+)["`']?/gi;
const ENV = /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g;
const ENV_FILE = /^([A-Z][A-Z0-9_]+)\s*=/gm;
const NEXT_ROUTE_METHOD = /export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;

const literalOrNull = (text, from) => {
  const m = text.slice(from).match(/^\s*(["'`])((?:\\.|(?!\1).)*)\1/);
  return m ? m[2] : null;
};

function scanFile(rel, text, entries, unrecognized) {
  // Pagine del router Next: app/**/page.* e pages/**/*. Non sono costruzioni ambigue.
  if (/^app\/.*\/page\.[jt]sx?$/.test(rel) || /^app\/page\.[jt]sx?$/.test(rel)) {
    entries.push({ id: `page:/${rel}`, kind: "page", name: rel, source: rel, meta: {} });
  } else if (/^pages\/.*\.(?:js|jsx|ts|tsx)$/.test(rel) && !/^pages\/_/.test(rel)) {
    entries.push({ id: `page:/${rel}`, kind: "page", name: rel, source: rel, meta: {} });
  }
  // Route handler Next (app/**/route.ts): un'API per ogni metodo esportato.
  if (/^app\/.*route\.[jt]s$/.test(rel)) {
    const routePath = `/${rel.replace(/^app\//, "").replace(/\/?route\.[jt]s$/, "").replace(/\([^)]*\)\//g, "").replace(/^\//, "")}`;
    let found = false;
    for (const m of text.matchAll(NEXT_ROUTE_METHOD)) {
      found = true;
      entries.push({ id: `api:${m[1]} ${routePath || "/"}`, kind: "api", name: `${m[1]} ${routePath || "/"}`, source: rel, meta: { method: m[1] } });
    }
    if (!found && /export\s+default/.test(text)) {
      unrecognized.push({ source: `${rel}:1`, reason: "route handler without a recognizable HTTP method" });
    }
  }
  // Rotte express/fastify: percorso letterale; un percorso calcolato è un costrutto non riconosciuto.
  for (const m of text.matchAll(ROUTE)) {
    const at = m.index + m[0].length;
    const route = literalOrNull(text, at);
    const method = m[1].toUpperCase();
    if (route === null) {
      unrecognized.push({ source: `${rel}:${lineOf(text, m.index)}`, reason: `route ${method} without a literal path` });
      continue;
    }
    const kind = route.startsWith("/api") ? "api" : "route";
    const id = kind === "api" ? `api:${method} ${route}` : `route:${route}`;
    entries.push({ id, kind, name: `${method} ${route}`, source: rel, meta: { method, path: route } });
  }
  // Job: espressione cron letterale; altrimenti non classicabile.
  for (const m of text.matchAll(CRON)) {
    const at = m.index + m[0].length;
    const expr = literalOrNull(text, at);
    if (expr === null) {
      unrecognized.push({ source: `${rel}:${lineOf(text, m.index)}`, reason: "job without a literal cron expression" });
      continue;
    }
    const name = base(rel);
    entries.push({ id: `job:${name}`, kind: "job", name, source: rel, meta: { cron: expr } });
  }
  // Schema Prisma: tabelle e colonne.
  if (rel.endsWith(".prisma")) {
    for (const m of text.matchAll(PRISMA_MODEL)) {
      entries.push({ id: `db:table:${m[1]}`, kind: "db-table", name: m[1], source: rel, meta: {} });
      const start = m.index + m[0].length;
      const block = text.slice(start, text.indexOf("}", start));
      for (const f of block.matchAll(PRISMA_FIELD)) entries.push({ id: `db:column:${m[1]}.${f[1]}`, kind: "db-column", name: `${m[1]}.${f[1]}`, source: rel, meta: {} });
    }
  }
  // Schema SQL.
  if (rel.endsWith(".sql")) {
    for (const m of text.matchAll(SQL_TABLE)) entries.push({ id: `db:table:${m[1]}`, kind: "db-table", name: m[1], source: rel, meta: {} });
  }
  // Variabili: solo nomi, mai valori.
  for (const m of text.matchAll(ENV)) entries.push({ id: `env:${m[1]}`, kind: "env", name: m[1], source: rel, meta: {} });
}

export function inventory(projectRoot) {
  const pkgFile = path.join(projectRoot, "package.json");
  if (!fs.existsSync(pkgFile)) throw new Error(`inventory: ${projectRoot} is not a project (package.json is missing)`);
  const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
  // Perimetro dichiarato: `.refactor/inventory.json`, applicato prima dell'analisi.
  const scopeFile = path.join(projectRoot, ".refactor", "inventory.json");
  const exclude = fs.existsSync(scopeFile) ? (JSON.parse(fs.readFileSync(scopeFile, "utf8")).exclude ?? []) : [];
  const globs = exclude.map((g) => ({ glob: g, re: globRe(g) }));
  const entries = [];
  const unrecognized = [];
  const excluded = globs.map((g) => ({ glob: g.glob, count: 0 }));

  // Integrazioni dalle dipendenze del progetto.
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    if (INTEGRATIONS[name]) entries.push({ id: `integration:${INTEGRATIONS[name]}`, kind: "integration", name: INTEGRATIONS[name], source: "package.json", meta: { package: name } });
  }
  if (fs.existsSync(path.join(projectRoot, ".env.example"))) {
    const text = fs.readFileSync(path.join(projectRoot, ".env.example"), "utf8");
    for (const m of text.matchAll(ENV_FILE)) entries.push({ id: `env:${m[1]}`, kind: "env", name: m[1], source: ".env.example", meta: {} });
  }

  for (const rel of walk(projectRoot, projectRoot).sort()) {
    const hit = globs.findIndex((g) => g.re.test(rel));
    if (hit >= 0) {
      excluded[hit].count += 1;
      continue;
    }
    if (!/\.(?:[cm]?[jt]sx?|prisma|sql)$/.test(rel)) continue;
    const text = fs.readFileSync(path.join(projectRoot, rel), "utf8");
    scanFile(rel, text, entries, unrecognized);
  }

  // Id stabili e unici: due costrutti identici sono un errore di analisi? No: id uguale, una voce.
  const byId = new Map();
  for (const e of entries) if (!byId.has(e.id)) byId.set(e.id, e);
  const list = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  const complete = unrecognized.length === 0;
  const sortedExcluded = [...excluded].sort((a, b) => a.glob.localeCompare(b.glob));
  const hash = complete ? sha(JSON.stringify({ entries: list, excluded: sortedExcluded })) : null;
  return { version: 1, project: pkg.name ?? path.basename(projectRoot), at: new Date().toISOString(), complete, hash, entries: list, excluded: sortedExcluded, unrecognized };
}

export const entryIds = (inv) => (inv?.entries ?? []).map((e) => e.id);

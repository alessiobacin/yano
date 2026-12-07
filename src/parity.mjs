// Gate di parità deterministico (contratto v34, G): confronto di risultati, probe e DB.
// Funzioni pure: l'esecuzione dei comandi la fa il daemon, qui si decidono uguaglianza e copertura.
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

export const sha = (text) => crypto.createHash("sha256").update(String(text ?? "")).digest("hex");
// I comandi della suite li scrive l'agente tester: l'ambiente non deve portarsi dietro i segreti
// del daemon (stessa allowlist della suite, src/tests.mjs). DATABASE_URL resta: è l'input del gate.
const SAFE_ENV = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "CI", "NO_COLOR", "FORCE_COLOR"];
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;
const isSecretName = (name) => SECRET_NAME.test(name) || name.startsWith("YANO_MQTT_");
function gateEnv(extra = {}) {
  const env = {};
  for (const name of SAFE_ENV) if (process.env[name] !== undefined) env[name] = process.env[name];
  for (const [name, value] of Object.entries(extra)) if (value !== undefined && !isSecretName(name)) env[name] = value;
  return env;
}


// Normalizzazione dei risultati della suite: ordinati, senza campi volatili.
export function normalizeResults(list, { drop = [] } = {}) {
  // `drop` è scritto dall'agente tester: una regex invalida non deve lanciare, ma diventare un errore.
  const drops = drop.map((re) => {
    try {
      return new RegExp(re);
    } catch {
      throw new Error(`normalize.drop non valida: ${re}`);
    }
  });
  return [...list]
    .map((r) => ({
      test: r.test,
      status: r.status,
      outputHash: sha(JSON.stringify(dropFields(r.output ?? r, drops))),
    }))
    .sort((a, b) => String(a.test).localeCompare(String(b.test)));
}

function dropFields(value, drops) {
  if (Array.isArray(value)) return value.map((v) => dropFields(v, drops));
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) if (!drops.some((re) => re.test(k))) out[k] = dropFields(value[k], drops);
    return out;
  }
  return value;
}

// Validazione di `coverage.json` al congelamento (G2): un errore è un difetto di baseline.
export function validateCoverage({ map, probes = [], inventoryIds = [], suiteIds = [], drop = [] } = {}) {
  const errors = [];
  for (const re of drop) {
    try {
      new RegExp(re);
    } catch {
      errors.push(`parity.config.json: normalize.drop non valida: ${re}`);
    }
  }
  const entries = Object.keys(map ?? {});
  const want = new Set(inventoryIds);
  const missing = inventoryIds.filter((id) => !Object.hasOwn(map ?? {}, id));
  const extra = entries.filter((id) => !want.has(id));
  if (missing.length) errors.push(`coverage.json: voci mancanti: ${missing.slice(0, 5).join(", ")}`);
  if (extra.length) errors.push(`coverage.json: voci in più: ${extra.slice(0, 5).join(", ")}`);
  const probeIds = new Set(probes.map((p) => p.id));
  const used = new Set();
  const kindOf = (id) => id.split(":")[0];
  for (const [entry, ref] of Object.entries(map ?? {})) {
    const probe = probes.find((p) => p.id === ref);
    if (!probe) {
      errors.push(`coverage.json: la prova "${ref}" non esiste in parity.config.json (voce ${entry})`);
      continue;
    }
    used.add(ref);
    const k = kindOf(entry);
    const coherent =
      (k === "api" && probe.kind === "http") ||
      ((k === "db-table" || k === "db-column") && probe.kind === "db") ||
      (["page", "route", "job", "integration", "env"].includes(k) && probe.kind === "test");
    if (!coherent) errors.push(`coverage.json: la voce ${entry} vuole una prova ${kindOf} ma ${ref} è ${probe.kind}`);
    if (probe.kind === "test" && suiteIds.length && !suiteIds.includes(probe.ref)) errors.push(`coverage.json: il test "${probe.ref}" non è nella suite`);
  }
  for (const p of probes) if (!used.has(p.id)) errors.push(`coverage.json: la prova "${p.id}" non è riferita da nessuna voce`);
  return { errors, missing, extra };
}

// Copertura calcolata, mai dichiarata: una voce è coperta solo se la sua prova ha girato su
// ENTRAMBI i lati. `runs` = { old: Set(ref), new: Set(ref) } delle prove eseguite.
export function coverageOf({ map = {}, runs = { old: new Set(), new: new Set() } } = {}) {
  const entries = Object.keys(map);
  const covered = entries.filter((id) => runs.old.has(map[id]) && runs.new.has(map[id]));
  const missing = entries.filter((id) => !covered.includes(id));
  return { entries: entries.length, covered: covered.length, missing };
}

// La vecchia app è la radice del progetto (resta su task.base); la nuova è il worktree del task.
// Se non c'è un secondo albero la parità non esiste: fail-closed, mai confrontare l'app con sé stessa.
export function sideRoots(task) {
  const newRoot = task.worktree ?? task.root;
  const oldRoot = task.oldWorktree ?? (task.root && task.root !== newRoot ? task.root : null);
  if (!oldRoot) return { error: "parità: manca la vecchia app: serve un worktree separato su task.base" };
  return { old: oldRoot, new: newRoot };
}

const statusOf = (results, test) => results.find((r) => r.test === test)?.status ?? "missing";

// Esecuzione di un comando del config. L'ambiente è il solo canale: nessuna porta scritta fissa.
export function shell(cmd, { cwd, env = {}, timeoutMs = 120000 } = {}) {
  const r = spawnSync("/bin/bash", ["-lc", cmd], { cwd, env: gateEnv(env), timeout: timeoutMs, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: (r.status ?? 1) === 0 && !r.error, status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error?.message };
}

// La suite deve produrre un JSON: un array di {test, status} o {tests: [...]}.
export function parseResults(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return [];
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const list = Array.isArray(data) ? data : Array.isArray(data.tests) ? data.tests : [];
  return list.map((x) => ({ test: String(x.test ?? x.name ?? x.title ?? ""), status: String(x.status ?? x.state ?? "passed"), output: x.output ?? x }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitReady(url, timeoutMs) {
  const until = Date.now() + Math.min(timeoutMs, 60000);
  while (Date.now() < until) {
    try {
      await fetch(url);
      return true;
    } catch {
      await sleep(200);
    }
  }
  return false;
}

// Esegue un lato del gate (G3): avvio, attesa, suite, probe http. Restituisce esiti normalizzati,
// valori delle probe e l'insieme delle prove davvero eseguite (su cui si calcola la copertura).
export async function runSide({ side, config, appRoot, suiteDir, port, databaseUrl, timeoutMs = 120000 }) {
  const env = { TARGET_SIDE: side, TARGET_URL: `http://127.0.0.1:${port}`, PORT: String(port), DATABASE_URL: databaseUrl, APP_ROOT: appRoot, SUITE_DIR: suiteDir };
  let child;
  const ran = new Set();
  const values = {};
  try {
    if (config.start) {
      child = spawn("/bin/bash", ["-lc", config.start], { cwd: appRoot, env: gateEnv(env), detached: true, stdio: "ignore" });
      child.unref();
      const ready = config.ready ? String(config.ready).replace("$TARGET_URL", env.TARGET_URL) : `${env.TARGET_URL}/`;
      if (!(await waitReady(ready, timeoutMs))) return { ok: false, results: [], values, ran, error: `il lato ${side} non risponde su TARGET_URL` };
    }
    // DB (G3): reset prima dello scenario, dump dopo. Un reset/dump fallito è un lato non eseguito.
    if (config.db?.reset) {
      const r = shell(config.db.reset, { cwd: suiteDir, env, timeoutMs });
      if (!r.ok) return { ok: false, results: [], values, ran, db: null, error: `reset DB fallito (${r.status})` };
    }
    const suite = shell(config.suite, { cwd: suiteDir, env, timeoutMs });
    const results = normalizeResults(parseResults(suite.stdout), { drop: config.normalize?.drop ?? [] });
    for (const p of config.probes ?? []) {
      if (p.kind === "test" && results.some((r) => r.test === p.ref && r.status !== "skip")) ran.add(p.id);
    }
    let db = null;
    let dbText = "";
    if (config.db?.dump) {
      const d = shell(config.db.dump, { cwd: suiteDir, env, timeoutMs });
      if (!d.ok) return { ok: false, results, values, ran, db: null, error: `dump DB fallito (${d.status})` };
      dbText = d.stdout;
      db = sha(dbText);
      for (const p of config.probes ?? []) {
        if (p.kind !== "db") continue;
        const rows = dbText.split("\n").filter((line) => line.includes(p.ref)).sort();
        if (rows.length) {
          ran.add(p.id);
          values[p.id] = sha(rows.join("\n"));
        } else values[p.id] = null;
      }
    }
    for (const p of config.probes ?? []) {
      if (p.kind !== "http") continue;
      try {
        const res = await fetch(`${env.TARGET_URL}${p.path}`, { method: p.method ?? "GET", headers: { "content-type": "application/json" }, body: p.body === undefined ? undefined : JSON.stringify(p.body) });
        const body = await res.text();
        ran.add(p.id);
        values[p.id] = `${res.status}:${sha(body)}`;
      } catch {
        values[p.id] = null;
      }
    }
    return { ok: suite.ok, results, values, ran, db, error: suite.ok ? undefined : `suite fallita (${suite.status}): ${(suite.stderr ?? "").slice(0, 300)}` };
  } catch (err) {
    // Un config scritto dall'agente non deve far cadere il tick del daemon: errore del lato.
    return { ok: false, results: [], values, ran, db: null, error: err.message };
  } finally {
    if (child) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        /* già uscito */
      }
    }
  }
}


// La formula di §G4, unica e verificabile.
export function compare({ old: oldResults = [], new: newResults = [], probes = [], db = [], differences = [], baselineFailures = [], coverage, frozenMatch = true, pending = null } = {}) {
  const tests = [...new Set([...oldResults.map((r) => r.test), ...newResults.map((r) => r.test)])].sort();
  const differentTests = tests.filter((t) => statusOf(oldResults, t) !== statusOf(newResults, t));
  const different = [
    ...differentTests.map((t) => `test:${t}`),
    ...probes.filter((p) => p.old !== p.new).map((p) => `probe:${p.id}`),
    ...db.filter((d) => d.old !== d.new).map((d) => `db:${d.id}`),
  ];
  // La decisione è dell'utente per provenienza (user: true da decisionBugs), non per il nome: il by
  // reale è chi ha approvato ("Alessio da terminale"). `by: "utente"` resta accettato per i task vecchi.
  const isUser = (d) => d.user === true || d.by === "utente";
  const userFix = differences.filter((d) => d.decision === "fix" && isUser(d) && baselineFailures.includes(d.test));
  const allowed = new Set();
  const expected = [];
  const proof = [];
  for (const d of userFix) {
    const from = statusOf(oldResults, d.test);
    const to = statusOf(newResults, d.test);
    proof.push({ test: d.test, old: from, new: to, ok: from === "failed" && to === "passed" });
    if (from === "failed" && to === "passed") {
      allowed.add(`test:${d.test}`);
      expected.push({ test: d.test, from: "failed", to: "passed", decision: "fix" });
    }
  }
  const mismatches = different.filter((k) => !allowed.has(k));
  // Le copie non divergono: un test `copy` che cambia è una correzione non richiesta.
  const copies = differences.filter((d) => d.decision === "copy").map((d) => d.test);
  const copyOk = copies.every((t) => statusOf(oldResults, t) === statusOf(newResults, t));
  const cov = coverage ?? { entries: 0, covered: 0, missing: [] };
  const ok =
    mismatches.length === 0 &&
    (cov.missing ?? []).length === 0 &&
    cov.covered === cov.entries &&
    frozenMatch &&
    pending?.kind !== "bugs" &&
    copyOk &&
    proof.every((p) => p.ok);
  return { different, expected, proof, mismatches, coverage: cov, verdict: ok ? "equal" : "diff", ok };
}

// La suite la esegue il motore, una volta per commit: il rapporto vive fuori da git, in .yano/tests.
// Nessun I/O fuori dalla cartella del progetto: mai ~/.yano né ~/.ssh.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { head, changedFiles, diffRange } from "./git.mjs";

// Tetto tecnico dell'uscita: gli errori non si accorciano, ma un processo impazzito non riempie il disco.
const MAX_OUTPUT = 64 * 1024;

// La suite è codice del progetto, non codice del motore: non deve poter leggere le credenziali.
const SAFE_ENV = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "CI", "NO_COLOR", "FORCE_COLOR"];
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;
const isSecretName = (name) => SECRET_NAME.test(name) || name.startsWith("YANO_MQTT_");

// Ambiente minimo per eseguire comandi: niente segreti, nemmeno passandoli nel parametro env.
function suiteEnv(extra = {}) {
  const env = {};
  for (const name of SAFE_ENV) if (process.env[name] !== undefined) env[name] = process.env[name];
  for (const [name, value] of Object.entries(process.env)) if (name.startsWith("YANO_TESTS_") && !isSecretName(name)) env[name] = value;
  for (const [name, value] of Object.entries(extra)) if (value !== undefined && !isSecretName(name)) env[name] = value;
  return env;
}

const secretValues = (extra = {}) =>
  [...Object.entries(process.env), ...Object.entries(extra)]
    .filter(([name, value]) => isSecretName(name) && typeof value === "string" && value.length >= 4)
    .map(([, value]) => value)
    .sort((a, b) => b.length - a.length)
    .filter((v, i, all) => all.indexOf(v) === i);

// Seconda barriera: se un valore noto compare nell'uscita, non entra nel rapporto.
export function redact(text, secrets = secretValues()) {
  let out = String(text ?? "");
  for (const value of secrets) if (out.includes(value)) out = out.split(value).join("[REDACTED]");
  return out;
}

export const timeoutMs = () => Number(process.env.YANO_TESTS_TIMEOUT_MS ?? 600_000);

// Quale comando esegue la suite: YANO_TESTS_CMD vince, altrimenti lo script test del progetto.
export function suiteCommand(dir) {
  const custom = process.env.YANO_TESTS_CMD?.trim();
  if (custom) return custom.split(/\s+/);
  let scripts;
  try {
    scripts = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).scripts;
  } catch {
    return null;
  }
  return scripts?.test ? ["npm", "test", "--silent"] : null;
}

// Conteggi solo se l'uscita li dice senza ambiguità: mai numeri inventati.
const COUNT_PARSERS = [
  // node --test / TAP
  (t) => {
    const pass = /^# pass (\d+)$/m.exec(t);
    const fail = /^# fail (\d+)$/m.exec(t);
    return pass && fail ? { pass: +pass[1], fail: +fail[1] } : null;
  },
  // jest
  (t) => {
    const m = /^Tests:\s+(.+)$/m.exec(t);
    if (!m) return null;
    const pass = /(\d+) passed/.exec(m[1]);
    const fail = /(\d+) failed/.exec(m[1]);
    return pass || fail ? { pass: pass ? +pass[1] : 0, fail: fail ? +fail[1] : 0 } : null;
  },
  // pytest
  (t) => {
    const line = /^=+ (.*) in [\d.]+s =+$/m.exec(t);
    if (!line) return null;
    const pass = /(\d+) passed/.exec(line[1]);
    const fail = /(\d+) failed/.exec(line[1]);
    return pass || fail ? { pass: pass ? +pass[1] : 0, fail: fail ? +fail[1] : 0 } : null;
  },
];
const parseCounts = (text) => COUNT_PARSERS.map((f) => f(text)).find(Boolean) ?? null;

export function runSuite(dir, { timeoutMs: limit = timeoutMs(), env } = {}) {
  const args = suiteCommand(dir);
  const commit = head(dir);
  const base = { version: 1, commit, command: args?.join(" ") ?? null };
  if (!args) return { ...base, status: "not_run", exitCode: null, durationMs: 0, counts: null, errors: "", truncated: false };
  const started = Date.now();
  // shortcut: il limite uccide il comando diretto, non l'intero albero; se serve un gruppo di
  // processi si passa a spawn detached e kill(-pid).
  const r = spawnSync(args[0], args.slice(1), {
    cwd: dir,
    encoding: "utf8",
    timeout: limit,
    killSignal: "SIGTERM",
    maxBuffer: 64 * 1024 * 1024,
    env: suiteEnv(env),
  });
  const durationMs = Date.now() - started;
  const raw = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const truncated = raw.length > MAX_OUTPUT;
  // Prima si lavano i valori noti, poi il tetto: gli errori restano completi.
  const errors = redact(raw, secretValues(env)).slice(0, MAX_OUTPUT);
  // passed solo con exit 0: un test non eseguito o ucciso non è mai superato. `timeout` solo quando
  // il limite è nostro (ETIMEDOUT): un segnale arrivato da fuori è failed.
  const timedOut = r.error?.code === "ETIMEDOUT";
  const status = r.error?.code === "ENOENT" ? "not_run" : timedOut ? "timeout" : r.status === 0 ? "passed" : "failed";
  // Ucciso da un segnale non ha codice di uscita: null, non un numero inventato.
  return { ...base, status, exitCode: status === "passed" ? 0 : r.status ?? null, durationMs, counts: parseCounts(raw), errors, truncated };
}

export const reportPath = (root, sha) => path.join(root, ".yano", "tests", `${sha}.json`);

// L'etichetta vera del triage, dall'esito della suite dopo (contratto §E): stessa firma = difetto
// vero; passa senza cambiare commit = instabile. L'ambiente si riconosce dai metadati del lanciatore
// (suite non partita o andata in timeout), non da ricerche nel testo dei test.
export function labelTriage({ status, commit, prev }) {
  if (!prev) return null;
  if (status === "not_run" || status === "timeout") return "ambiente";
  if (status === "passed") return prev.commit === commit ? "instabile" : "difetto";
  return "difetto";
}

// Anche un rapporto vecchio o scritto prima passa dal filtro quando si riusa.
export function readReport(root, sha) {
  try {
    const report = JSON.parse(fs.readFileSync(reportPath(root, sha), "utf8"));
    return { ...report, errors: redact(report.errors) };
  } catch {
    return null;
  }
}

export function writeReport(root, report) {
  const file = reportPath(root, report.commit);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...report, errors: redact(report.errors) }, null, 2) + "\n");
  return file;
}

// Stesso commit = stesso rapporto: la suite parte una volta sola, anche dopo un riavvio del motore.
// `env` sono le variabili della singola esecuzione (il TMPDIR del task, contratto v17 E).
export function ensureReport({ root, dir, env }) {
  const commit = head(dir);
  const cached = readReport(root, commit);
  if (cached) return { report: cached, file: reportPath(root, commit), cached: true };
  const report = runSuite(dir, { env });
  return { report, file: writeReport(root, report), cached: false };
}

// Dentro il container del team gira lo stesso modulo e stampa il risultato: il Mac scrive i file.
// --pack: file e diff rispetto alla base, per il pacchetto di revisione (il worktree è nel container).
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [dir = process.cwd(), base, flag] = process.argv.slice(2);
  const out = flag === "--pack" ? { commit: head(dir), files: changedFiles(dir, base), diff: diffRange(dir, base) } : runSuite(dir);
  process.stdout.write(JSON.stringify(out));
}

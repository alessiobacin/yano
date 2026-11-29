// La suite la esegue il motore, una volta per commit: il rapporto vive fuori da git, in .yano/tests.
// Nessun I/O fuori dalla cartella del progetto: mai ~/.yano né ~/.ssh.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { head, changedFiles, diffRange } from "./git.mjs";

// Tetto tecnico dell'uscita: gli errori non si accorciano, ma un processo impazzito non riempie il disco.
const MAX_OUTPUT = 64 * 1024;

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
    env: { ...process.env, ...env },
  });
  const durationMs = Date.now() - started;
  const raw = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const truncated = raw.length > MAX_OUTPUT;
  const errors = truncated ? raw.slice(0, MAX_OUTPUT) : raw;
  // passed solo con exit 0: un test non eseguito o ucciso non è mai superato. `timeout` solo quando
  // il limite è nostro (ETIMEDOUT): un segnale arrivato da fuori è failed.
  const timedOut = r.error?.code === "ETIMEDOUT";
  const status = r.error?.code === "ENOENT" ? "not_run" : timedOut ? "timeout" : r.status === 0 ? "passed" : "failed";
  // Ucciso da un segnale non ha codice di uscita: null, non un numero inventato.
  return { ...base, status, exitCode: status === "passed" ? 0 : r.status ?? null, durationMs, counts: parseCounts(raw), errors, truncated };
}

export const reportPath = (root, sha) => path.join(root, ".yano", "tests", `${sha}.json`);

export function readReport(root, sha) {
  try {
    return JSON.parse(fs.readFileSync(reportPath(root, sha), "utf8"));
  } catch {
    return null;
  }
}

export function writeReport(root, report) {
  const file = reportPath(root, report.commit);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  return file;
}

// Stesso commit = stesso rapporto: la suite parte una volta sola, anche dopo un riavvio del motore.
export function ensureReport({ root, dir }) {
  const commit = head(dir);
  const cached = readReport(root, commit);
  if (cached) return { report: cached, file: reportPath(root, commit), cached: true };
  const report = runSuite(dir);
  return { report, file: writeReport(root, report), cached: false };
}

// Dentro il container del team gira lo stesso modulo e stampa il risultato: il Mac scrive i file.
// --pack: file e diff rispetto alla base, per il pacchetto di revisione (il worktree è nel container).
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [dir = process.cwd(), base, flag] = process.argv.slice(2);
  const out = flag === "--pack" ? { commit: head(dir), files: changedFiles(dir, base), diff: diffRange(dir, base) } : runSuite(dir);
  process.stdout.write(JSON.stringify(out));
}

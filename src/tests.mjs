// La suite la esegue il motore, una volta per commit: il rapporto vive fuori da git, in .yano/tests.
// Nessun I/O fuori dalla cartella del progetto: mai ~/.yano né ~/.ssh.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readSecrets } from "./secrets.mjs";
import { isPublicIp } from "./design.mjs";
import dns from "node:dns";
import { head, changedFiles, diffRange } from "./git.mjs";
import { runIsolated, runLocal } from "./sandbox.mjs";
import { installCommands } from "./deps.mjs";

// Tetto tecnico dell'uscita: gli errori non si accorciano, ma un processo impazzito non riempie il disco.
const MAX_OUTPUT = 64 * 1024;

// La suite è codice del progetto, non codice del motore: non deve poter leggere le credenziali.
const SAFE_ENV = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "CI", "NO_COLOR", "FORCE_COLOR"];
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;
export const isSecretName = (name) => SECRET_NAME.test(name) || name.startsWith("YANO_MQTT_");

// Ambiente minimo per eseguire comandi: niente segreti, nemmeno passandoli nel parametro env.
export function suiteEnv(extra = {}) {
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
    .concat(Object.values(readSecrets() ?? {}).flatMap((v) => (typeof v === "string" ? [v] : Object.values(v ?? {}))).filter((v) => typeof v === "string" && v.length >= 4))
    .sort((a, b) => b.length - a.length)
    .filter((v, i, all) => all.indexOf(v) === i);

// Seconda barriera: se un valore noto compare nell'uscita, non entra nel rapporto.
export function redact(text, secrets = secretValues()) {
  let out = String(text ?? "");
  for (const value of secrets) if (out.includes(value)) out = out.split(value).join("[REDACTED]");
  return out;
}

export const timeoutMs = () => Number(process.env.YANO_TESTS_TIMEOUT_MS ?? 600_000);

// Prove dichiarate nel piano (contratto v39): un solo comando, senza shell, redirect o segreti.
export const declaredReportPath = (root) => path.join(root, ".yano", "tests", "declared.json");
const PROOF_COMMANDS = ["node", "npm", "curl"];
const PROOF_FORBIDDEN = /[;|`]|\$\(|[\r\n]|>|<|&/;
// I comandi del piano non sono codice fidato: solo percorsi relativi del progetto e poche opzioni note.
// Senza questo, `node -e`, `curl file:` e `npm exec` leggono/scrivono fuori dal worktree.
const PROOF_FLAGS = {
  node: ["--test", "--test-force-exit", "--version"],
  npm: ["--silent", "--ignore-scripts"],
  curl: ["-s", "-f", "-sf", "--silent", "--fail", "--max-time", "--resolve"],
};
const SAFE_ARG = /^(?![a-z]+:\/)[^\s]*$/i;
const SAFE_URL = /^https?:\/\//i;
// curl può toccare la rete: http solo loopback letterale, https solo host pubblico.
const safeProofUrl = (arg) => {
  let u;
  try { u = new URL(arg); } catch { return false; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (u.protocol === "http:") return host === "127.0.0.1" || host === "localhost";
  if (/(^|\.)localhost\.?$|\.(local|internal)$|^localtest\.me$/.test(host)) return false;
  if (host.includes(":") || net.isIP(host)) return isPublicIp(host);
  return true;
};
const curlOperands = (args) => args.filter((a, i) => !a.startsWith("-") && (i === 0 || args[i - 1] !== "--max-time"));
const badProofArg = (bin, arg) => arg.startsWith("-")
  ? !(PROOF_FLAGS[bin] ?? []).includes(arg)
  : (bin === "curl" ? !SAFE_URL.test(arg) : !SAFE_ARG.test(arg)) || arg.includes("..") || arg.startsWith("/");
// Una sola fonte dei vincoli sul comando: il motore riusa questa validazione.
export function proofIssue(e) {
  if (!e || typeof e !== "object" || Array.isArray(e) || typeof e.step !== "string" || !e.step.trim()
    || typeof e.command !== "string" || !e.command.trim() || !PROOF_COMMANDS.includes(e.command.trim().split(/\s+/)[0]) || PROOF_FORBIDDEN.test(e.command)) return "command";
  const [bin, ...args] = e.command.trim().split(/\s+/);
  if (args.some((a, i) => badProofArg(bin, a) && !(bin === "curl" && i > 0 && args[i - 1] === "--max-time"))) return "command";
  if (bin === "curl") {
    const operands = curlOperands(args);
    if (!operands.length || operands.some((a) => !SAFE_URL.test(a) || !safeProofUrl(a))) return "command";
  }
  if (bin === "npm" && !["test", "run"].includes(args[0])) return "command";
  if (typeof e.expected !== "string" || e.expected.trim().length < 8 || /[\r\n]/.test(e.expected)) return "expected";
  return null;
}

export function validProof(e) {
  return !proofIssue(e);
}

export async function runDeclared(dir, tests, { env, run, isolated, sandbox, lookup = dns.promises.lookup, timeoutMs: limit = timeoutMs(), reportDir = dir } = {}) {
  if (!Array.isArray(tests) || !tests.length || tests.length > 20 || tests.some((t) => !validProof(t))) return { ok: false, error: "prova non valida" };
  const runEnv = suiteEnv(env);
  const reports = [];
  for (const t of tests) {
    const started = Date.now();
    let command = t.command.trim().split(/\s+/);
    if (command[0] === "curl") {
      const urls = curlOperands(command.slice(1));
      const pins = [];
      for (const url of urls) {
        const u = new URL(url);
        if (u.protocol !== "https:") continue;
        const host = u.hostname.replace(/^\[|\]$/g, "");
        if (net.isIP(host)) continue;
        const found = await lookup(host, { all: true }).catch(() => []);
        if (!found.length || found.some((x) => !isPublicIp(x.address))) return { ok: false, error: "prova non valida" };
        const ips = found.map((a) => net.isIP(a.address) === 6 ? `[${a.address}]` : a.address);
        pins.push("--resolve", `${host}:${u.port || "443"}:${ips.join(",")}`);
      }
      command = [...command.slice(0, 1), ...pins, ...command.slice(1)];
    }
    const opts = { command, cwd: dir, env: runEnv, timeoutMs: limit };
    const r = run ? await run(opts)
      : sandbox === false ? await runLocal(opts)
        : await (async () => {
          const { r: result, isolation } = await (isolated ?? runIsolated)({ ...opts, projectRoot: dir, suiteDir: dir, declared: true });
          // Nessun container = niente rete e filesystem dell'host per le prove del piano.
          return isolation?.mode === "container" ? result
            : { status: 1, error: { code: "ENOTSUP" }, stdout: "", stderr: isolation?.warning ?? "isolamento assente: prova non eseguita" };
        })();
    const status = r.error?.code === "ENOENT" || r.error?.code === "ENOTSUP" ? "not_run" : r.error?.code === "ETIMEDOUT" ? "timeout" : r.status === 0 ? "passed" : "failed";
    reports.push({ step: t.step, command: t.command.trim(), expected: t.expected.trim(), status, exitCode: status === "passed" ? 0 : r.status ?? null, durationMs: Date.now() - started, output: redact(`${r.stdout ?? ""}${r.stderr ?? ""}`, secretValues(env)).slice(0, 64 * 1024) });
  }
  // Nei task in container il worktree non è sul Mac: il rapporto va in una cartella del Mac (reportDir).
  const file = declaredReportPath(reportDir);
  const folder = path.dirname(file);
  const stat = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
  if (stat(folder)?.isSymbolicLink() || stat(file)?.isSymbolicLink() || (stat(file)?.nlink ?? 0) > 1) return { ok: false, error: "rapporto non scrivibile: link fuori dal progetto", reports };
  fs.mkdirSync(folder, { recursive: true });
  if (!fs.realpathSync(folder).startsWith(fs.realpathSync(reportDir) + path.sep)) return { ok: false, error: "rapporto non scrivibile: fuori dal progetto", reports };
  const tmp = path.join(folder, `.declared-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, reports }, null, 2) + "\n", { flag: "wx" });
  fs.renameSync(tmp, file);
  return { ok: reports.every((r) => r.exitCode === 0), reports, file };
}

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
  // node --test / TAP: i saltati si contano e restano tali (saltato non è superato).
  (t) => {
    const pass = /^# pass (\d+)$/m.exec(t);
    const fail = /^# fail (\d+)$/m.exec(t);
    if (!pass || !fail) return null;
    const skipped = /^# skipped (\d+)$/m.exec(t);
    return { pass: +pass[1], fail: +fail[1], ...(skipped ? { skipped: +skipped[1] } : {}) };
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

// Dove si gira: container usa e getta di default, `sandbox: false` solo per i test del motore.
export async function runSuite(suiteDir, { timeoutMs: limit = timeoutMs(), env, projectRoot = suiteDir, sandbox } = {}) {
  const args = suiteCommand(suiteDir);
  const commit = head(suiteDir);
  const base = { version: 1, commit, command: args?.join(" ") ?? null };
  const isolation = { mode: sandbox === false ? "local" : "none", image: null, network: null, warning: null };
  if (!args) return { ...base, status: "not_run", exitCode: null, durationMs: 0, counts: null, errors: "", truncated: false, isolation };
  const started = Date.now();
  const runEnv = suiteEnv(env);
  // Installa solo i manifesti con moduli dichiarati mancanti, con gli stessi comandi dell'update.
  // Il broker deve avere queste tre dipendenze anche se un manifesto vecchio non le elenca ancora.
  const installRoots = [
    { ...installCommands(["package.json", "package-lock.json"], { root: suiteDir })[0], label: "." },
    { ...installCommands(["broker/package.json", "broker/package-lock.json"], { root: suiteDir })[0], label: "broker/", required: ["aedes", "ssh2", "mqtt"] },
  ];
  for (const root of installRoots) {
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(root.cwd, "package.json"), "utf8")); } catch { continue; }
    const declared = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {}), ...(root.required ?? [])];
    if (!declared.some((dep) => !fs.existsSync(path.join(root.cwd, "node_modules", dep)))) continue;
    // L'installazione precede il container: gli script dei pacchetti non devono eseguire codice sul Mac.
    let install = await runLocal({ command: [...root.args, "--ignore-scripts"], cwd: root.cwd, env: runEnv, timeoutMs: limit });
    // node_modules di un altro uid (creato da un agente, anche a metà): npm ci non può cancellarlo e la suite resterebbe
    // rossa per sempre senza colpa del diff. La cartella padre è scrivibile: si sposta da parte e si reinstalla una volta.
    if ((install.status !== 0 || install.error) && /\bEACCES\b|permission denied/i.test(`${install.stderr ?? ""}${install.stdout ?? ""}`)) {
      const nm = path.join(root.cwd, "node_modules");
      const stash = path.join("/work/tmp", `stale-node_modules-${path.basename(root.cwd)}-${Date.now()}`);
      let moved = false;
      for (const dest of [stash, `${nm}.stale-${Date.now()}`]) {
        try { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.renameSync(nm, dest); moved = true; break; } catch {}
      }
      if (moved) install = await runLocal({ command: [...root.args, "--ignore-scripts"], cwd: root.cwd, env: runEnv, timeoutMs: limit });
    }
    if (install.status !== 0 || install.error) {
      const raw = `npm ci in ${root.label} non riuscito\n${install.stdout ?? ""}${install.stderr ?? ""}${install.error?.message ?? ""}`;
      return { ...base, isolation, status: "failed", exitCode: install.status ?? null, errorCode: install.error?.code ?? null, signal: install.signal ?? null, durationMs: Date.now() - started, counts: null, errors: redact(raw, secretValues(env)).slice(0, MAX_OUTPUT), truncated: raw.length > MAX_OUTPUT };
    }
  }
  const out = sandbox === false
    ? { r: await runLocal({ command: args, cwd: suiteDir, env: runEnv, timeoutMs: limit }), isolation }
    : await runIsolated({ command: args, projectRoot, suiteDir, env: runEnv, timeoutMs: limit });
  const r = out.r;
  const durationMs = Date.now() - started;
  const raw = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const truncated = raw.length > MAX_OUTPUT;
  // Prima si lavano i valori noti, poi il tetto: il riepilogo dei fallimenti sta in fondo.
  const redacted = redact(raw, secretValues(env));
  const headSize = 8 * 1024;
  const errors = redacted.length <= MAX_OUTPUT ? redacted : `${redacted.slice(0, headSize)}\n… (output tagliato) …\n${redacted.slice(-(MAX_OUTPUT - headSize - 40))}`;
  // passed solo con exit 0: un test non eseguito o ucciso non è mai superato. `timeout` solo quando
  // il limite è nostro (ETIMEDOUT): un segnale arrivato da fuori è failed.
  const timedOut = r.error?.code === "ETIMEDOUT";
  const status = r.error?.code === "ENOENT" ? "not_run" : timedOut ? "timeout" : r.status === 0 ? "passed" : "failed";
  // Ucciso da un segnale non ha codice di uscita: null, non un numero inventato.
  const report = { ...base, isolation: out.isolation, status, exitCode: status === "passed" ? 0 : r.status ?? null, errorCode: r.error?.code ?? null, signal: r.signal ?? null, durationMs, counts: parseCounts(raw), errors, truncated };
  // Cerca il primo test nel testo completo prima del tetto: file, durata e segnali non si perdono.
  const failure = firstFailure({ ...report, errors: redacted });
  if (failure.name !== null || failure.flags.length) report.firstFailure = failure;
  return withChecks(report, await runChecks(suiteDir, { sandbox, projectRoot, env: runEnv, limit }));
}

// Controlli del progetto (yano-checks.json, versionato nel repo): ogni correzione diventa un controllo
// che gira sempre insieme alla suite, non una riga in un prompt che si può saltare. Niente shell: il
// comando è una lista di argomenti. Un controllo rosso rende rossa la suite, con un nome riconoscibile.
export const CHECKS_FILE = "yano-checks.json";
export const STAGES = ["static", "unit", "suite"];
// Senza yano-checks.json: gli script typecheck e lint del package.json, se ci sono, sono controlli statici
// del motore (deterministici e gratis): un errore di tipo torna allo sviluppatore senza passare da un reviewer.
export function scriptChecks(dir, stage) {
  if (stage !== undefined && stage !== "suite" && stage !== "static") return [];
  let scripts;
  try { scripts = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).scripts ?? {}; } catch { return []; }
  return ["typecheck", "lint"].filter((n) => typeof scripts[n] === "string" && scripts[n].trim())
    .map((n) => ({ id: n, command: ["npm", "run", "--silent", n], reason: `script ${n} del progetto`, stage: "suite" }));
}
export function readChecks(dir, { stage } = {}) {
  if (stage !== undefined && !STAGES.includes(stage)) return { checks: [], error: `stage non valido: ${stage} (${STAGES.join("|")})` };
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(dir, CHECKS_FILE), "utf8")); } catch (err) {
    if (err.code === "ENOENT") return { checks: scriptChecks(dir, stage), error: null };
    return { checks: [], error: `${CHECKS_FILE} non leggibile: ${err.message}` };
  }
  const list = Array.isArray(raw) ? raw : raw?.checks;
  if (!Array.isArray(list)) return { checks: [], error: `${CHECKS_FILE}: serve una lista "checks"` };
  const bad = list.find((c) => !c || typeof c.id !== "string" || !/^[\w.-]{1,80}$/.test(c.id) || !(Array.isArray(c.command) ? c.command.length && c.command.every((x) => typeof x === "string") : typeof c.command === "string" && c.command.trim()) || (c.stage !== undefined && !STAGES.includes(c.stage)));
  if (bad) return { checks: [], error: redact(`${CHECKS_FILE}: voce non valida (${JSON.stringify(bad).slice(0, 120)}): servono id e command`) };
  return { checks: list.map((c) => ({ id: c.id, command: Array.isArray(c.command) ? c.command : c.command.trim().split(/\s+/), reason: String(c.reason ?? ""), stage: c.stage ?? "suite" })), error: null };
}

// Le voci senza `stage` restano nella suite, come prima che il campo esistesse.
export function checksForStage(checks, stage = "suite") {
  if (!STAGES.includes(stage)) throw new Error(`stage non valido: ${stage}`);
  return (checks ?? []).filter((c) => (c.stage ?? "suite") === stage);
}

// I controlli `node --test` girano nel container del team con le variabili YANO_* dell'agente: i test
// parlerebbero col motore vero e falliscono (t171: 5 controlli rossi solo al merge, verdi fuori). Il preload
// del progetto li isola, come fa `npm test`.
export function scrubbed(command, dir) {
  const i = command.indexOf("node");
  if (i < 0 || !command.includes("--test") || command.includes("--import")) return command;
  if (!fs.existsSync(path.join(dir, "test", "scrub-env.mjs"))) return command;
  return [...command.slice(0, i + 1), "--import", "./test/scrub-env.mjs", ...command.slice(i + 1)];
}

export async function runChecks(dir, { sandbox, projectRoot, env, limit, stage } = {}) {
  const { checks, error } = readChecks(dir, { stage });
  if (error) return [{ id: CHECKS_FILE, ok: false, output: error }];
  const out = [];
  for (const c0 of checksForStage(checks, stage)) {
    const c = { ...c0, command: scrubbed(c0.command, dir) };
    const res = sandbox === false
      ? await runLocal({ command: c.command, cwd: dir, env, timeoutMs: limit })
      : (await runIsolated({ command: c.command, projectRoot, suiteDir: dir, env, timeoutMs: limit })).r;
    out.push({ id: c.id, ok: res.status === 0 && !res.error, output: redact(`${res.stdout ?? ""}${res.stderr ?? ""}`).slice(-2000) });
  }
  return out;
}

// Da un file sorgente ai test che lo coprono: nome uguale, più eventuali varianti `<nome>-*.test.mjs`.
export function targetedTests(changedFiles, testDir = "test") {
  const found = [];
  for (const file of changedFiles ?? []) {
    const base = path.basename(String(file)).replace(/\.[cm]?[jt]sx?$/, "");
    const exact = path.join(testDir, `${base}.test.mjs`);
    if (fs.existsSync(exact)) found.push(exact);
    let named = [];
    try { named = fs.readdirSync(testDir).filter((f) => f.startsWith(`${base}-`) && f.endsWith(".test.mjs")).sort().map((f) => path.join(testDir, f)); } catch {}
    found.push(...named);
  }
  return [...new Set(found)];
}

// Solo i test dei file toccati. Stesso ambiente della suite: niente segreti nei figli.
export async function runTargeted(dir, files, { env, run, timeoutMs: limit = timeoutMs(), sandbox } = {}) {
  const command = ["node", "--test", ...files];
  let sha = null;
  try { sha = head(dir); } catch {}
  const base = { version: 1, stage: "unit", files, command: command.join(" "), commit: sha };
  if (!files.length) return { ...base, status: "passed", exitCode: 0, durationMs: 0, counts: null, errors: "" };
  const started = Date.now();
  const runEnv = suiteEnv(env);
  const r = run ? await run({ command, cwd: dir, env: runEnv, timeoutMs: limit })
    : sandbox === false ? await runLocal({ command, cwd: dir, env: runEnv, timeoutMs: limit })
      : (await runIsolated({ command, projectRoot: dir, suiteDir: dir, env: runEnv, timeoutMs: limit })).r;
  const raw = redact(`${r.stdout ?? ""}${r.stderr ?? ""}`);
  const status = r.error?.code === "ENOENT" ? "not_run" : r.error?.code === "ETIMEDOUT" ? "timeout" : r.status === 0 ? "passed" : "failed";
  return { ...base, status, exitCode: r.status ?? null, durationMs: Date.now() - started, counts: parseCounts(raw), errors: raw.slice(0, MAX_OUTPUT) };
}

// Il riepilogo dei controlli sta in fondo e non si taglia mai: se la suite riempie già il tetto, si accorcia
// lei (testa e coda), non l'esito dei controlli. Prima il motivo di un controllo fallito spariva e gli agenti
// rifacevano all'infinito la stessa verifica "verde" senza vedere perché il merge restava fermo.
export function joinCheckErrors(errors, checkText) {
  const tail = String(checkText).slice(0, MAX_OUTPUT >> 1);
  const budget = MAX_OUTPUT - tail.length - 1;
  let base = String(errors ?? "");
  if (base.length > budget) {
    const head = Math.min(4096, budget >> 2);
    const marker = "\n… (output tagliato) …\n";
    base = `${base.slice(0, head)}${marker}${base.slice(-(budget - head - marker.length))}`;
  }
  return `${base}\n${tail}`;
}

export function withChecks(report, checks) {
  if (!checks.length) return report;
  const failed = checks.filter((c) => !c.ok);
  const lines = checks.map((c) => `${c.ok ? "\u2714" : "\u2716"} check:${c.id}`).join("\n");
  const detail = failed.map((c) => `--- check:${c.id} ---\n${c.output}`).join("\n");
  return {
    ...report,
    checks: checks.map((c) => ({ id: c.id, ok: c.ok })),
    status: failed.length && report.status === "passed" ? "failed" : report.status,
    errors: joinCheckErrors(report.errors, `${lines}${detail ? `\n${detail}` : ""}`),
  };
}

// Nomi dei test falliti, solo se l'uscita li dice in un formato noto: insieme vuoto = non si sa.
// node --test (spec e TAP), jest, pytest. Serve a distinguere i fallimenti nuovi da quelli preesistenti.
export function failingTests(text) {
  const out = new Set();
  const t = String(text ?? "");
  for (const m of t.matchAll(/^\s*not ok \d+ - (.+?)\s*(#.*)?$/gm)) out.add(m[1].trim());
  for (const m of t.matchAll(/^\s*\u2716 (.+?)(?: \([\d.]+m?s\))?\s*$/gm)) if (!/^failing tests:?$/i.test(m[1].trim())) out.add(m[1].trim());
  for (const m of t.matchAll(/^\s*\u25cf (.+)$/gm)) out.add(m[1].trim());
  for (const m of t.matchAll(/^FAILED (\S+)/gm)) out.add(m[1].trim());
  return [...out];
}

// Primo fallimento dichiarato dall'uscita, con i soli dettagli presenti: niente nomi o tempi inventati.
export function firstFailure(report) {
  const errors = String(report?.errors ?? "");
  const evidence = [errors, report?.errorCode, report?.error?.code, report?.signal].filter(Boolean).join("\n");
  const signalFlags = ["ETIMEDOUT", "EADDRINUSE", "SIGKILL", "OOM"].filter((f) => new RegExp(`\\b${f}\\b`).test(evidence));
  if (report?.firstFailure) {
    return { ...report.firstFailure, exitCode: report.firstFailure.exitCode ?? report.exitCode ?? null, flags: [...new Set([...(report.firstFailure.flags ?? []), ...signalFlags])] };
  }
  let name = null;
  let durationMs = null;
  for (const line of errors.split("\n")) {
    const tap = /^\s*not ok \d+ - (.+?)\s*(?:#\s*(.*))?$/.exec(line);
    const spec = /^\s*\u2716 (.+?)(?: \(([\d.]+)(m?s)\))?\s*$/.exec(line);
    if (tap) { name = tap[1].trim(); durationMs = /duration_ms=(\d+)/i.exec(tap[2] ?? "")?.[1]; }
    else if (spec) { name = spec[1].trim(); durationMs = spec[2]; }
    else continue;
    if (durationMs !== undefined && durationMs !== null) {
      const ms = spec?.[3] === "s" ? Number(durationMs) * 1000 : Number(durationMs);
      durationMs = Number.isFinite(ms) ? ms : null;
    }
    break;
  }
  const flags = signalFlags;
  if (name === null) return { file: null, name: null, durationMs: null, exitCode: report?.exitCode ?? null, flags };
  const parts = name.split(" > ");
  const file = parts.length > 1 && /[\\/]/.test(parts[0]) ? parts.shift().trim() : null;
  return { file, name: parts.join(" > ").trim(), durationMs: durationMs ?? null, exitCode: report?.exitCode ?? null, flags };
}

// Il merge si ferma solo per i fallimenti nuovi: quelli che c'erano già sulla base non sono colpa del
// task (q67, q81 bloccati a fine lavoro). Senza nomi certi su entrambi i lati si resta prudenti.
export function newFailures(report, baseline) {
  if (report?.status !== "failed") return { blocking: false, fresh: [], preexisting: [] };
  const now = failingTests(report.errors);
  const before = baseline?.status === "failed" ? new Set(failingTests(baseline.errors)) : null;
  if (!now.length || !before?.size) return { blocking: true, fresh: now, preexisting: [] };
  const fresh = now.filter((n) => !before.has(n));
  return { blocking: fresh.length > 0, fresh, preexisting: now.filter((n) => before.has(n)) };
}

// Un rapporto non riuscito non è un fallimento noto: timeout e not_run bloccano sempre, anche se i
// nomi dei test rossi sono gli stessi della baseline. `failed` conserva la regola dei fallimenti nuovi.
export function suiteBlocking({ report, baseline } = {}) {
  const status = report?.status;
  if (status === "passed") return { blocking: false, reason: "passed", fresh: [], preexisting: [] };
  if (status === "timeout" || status === "not_run") return { blocking: true, reason: status, fresh: [], preexisting: [] };
  if (status !== "failed") return { blocking: true, reason: "not_run", fresh: [], preexisting: [] };
  const verdict = newFailures(report, baseline);
  return { ...verdict, reason: verdict.blocking ? "fresh" : "preexisting" };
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

// Un rapporto è riusabile solo se parla del commit corrente ed è nato nel passo corrente.
// startedAt=0 conserva la cache fra i gate; il merge passa il proprio inizio e riesegue sempre i dati vecchi.
export function cachedReport(projectRoot, commit, { startedAt = 0, reuseFailed = true } = {}) {
  const file = reportPath(projectRoot, commit);
  const cached = readReport(projectRoot, commit);
  const mtimeMs = (() => { try { return fs.statSync(file).mtimeMs; } catch { return null; } })();
  let invalidated = null;
  if (cached) {
    if (cached.commit !== commit) invalidated = { sha: cached.commit ?? null, reason: "commit vecchio", mtimeMs };
    else if (mtimeMs === null || mtimeMs <= startedAt) invalidated = { sha: commit, reason: "file non successivo all'inizio del passo", mtimeMs };
  }
  if (cached && !invalidated && (reuseFailed || cached.status === "passed")) return { report: cached, file, cached: true };
  return { report: null, file, cached: false, ...(invalidated ? { invalidated } : {}) };
}

// Stesso commit = stesso rapporto: la suite parte una volta sola, anche dopo un riavvio del motore.
// `projectRoot` è il progetto testato (cache, rapporti, node_modules): `suiteDir` è l'unico percorso
// montato ed eseguito (il worktree, o la checkout del motore per il self-update).
// `env` sono le variabili della singola esecuzione (il TMPDIR del task, contratto v17 E).
// `reuseFailed: false` è per chi riprova esplicitamente (il retry del self-update, che non può cambiare
// commit): un esito rosso è un fatto della singola esecuzione, non un verdetto sul commit.
export async function ensureReport({ projectRoot, suiteDir = projectRoot, env, sandbox, reuseFailed = true, startedAt = 0 }) {
  const commit = head(suiteDir);
  const cache = cachedReport(projectRoot, commit, { startedAt, reuseFailed });
  if (cache.cached) return cache;
  const report = await runSuite(suiteDir, { env, sandbox, projectRoot });
  return { report, file: writeReport(projectRoot, report), cached: false, ...(cache.invalidated ? { invalidated: cache.invalidated } : {}) };
}

// Dentro il container del team gira lo stesso modulo e stampa il risultato: il Mac scrive i file.
// --pack: file e diff rispetto alla base, per il pacchetto di revisione (il worktree è nel container).
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [dir = process.cwd(), base, flag] = process.argv.slice(2);
  // Qui siamo già dentro il container del team: nessun container annidato.
  const out = flag === "--pack" ? { commit: head(dir), files: changedFiles(dir, base), diff: diffRange(dir, base) } : await runSuite(dir, { sandbox: false });
  process.stdout.write(JSON.stringify(out));
}

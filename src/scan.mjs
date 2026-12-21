// Scansione di sicurezza deterministica: stessi input, stesso rapporto. Nessun LLM.
// Gli strumenti sono fissati in src/scan/tools.json (versione e impronta); un controllo che non
// gira non è mai "pulito". I valori dei segreti non entrano mai nel rapporto.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ROOT } from "./config.mjs";

const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json"];
const SEVERITIES = new Set(["critical", "high", "medium", "low", "info", "unknown"]);
const DEP_TOOLS = new Set(["npm", "osv-scanner"]);
const SEMGREP_SEVERITY = { ERROR: "high", WARNING: "medium", INFO: "low" };
// OSV riporta le severità di GitHub (MODERATE compreso).
const OSV_SEVERITY = { critical: "critical", high: "high", moderate: "medium", medium: "medium", low: "low" };
export const RULES_DIR = path.join(ROOT, "src", "scan", "semgrep");
// Regole di default più l'esclusione degli artefatti di yano (`.yano/`), che non sono progetto.
export const GITLEAKS_CONFIG = path.join(ROOT, "src", "scan", "gitleaks.toml");

export const toolsFile = () => process.env.YANO_SCAN_TOOLS || path.join(ROOT, "src", "scan", "tools.json");

// I bin relativi si leggono rispetto al file degli strumenti: i test usano i loro finti.
export function readTools(file = toolsFile()) {
  const base = path.dirname(file);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  return Object.fromEntries(Object.entries(raw).map(([name, t]) => [name, { ...t, bin: t.bin.startsWith(".") ? path.resolve(base, t.bin) : t.bin }]));
}

function defaultExec({ bin, args, cwd }) {
  try {
    return { status: 0, stdout: execFileSync(bin, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 300_000, stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
  } catch (err) {
    if (err.code === "ENOENT") return { status: 127, stdout: "", stderr: "" };
    return { status: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const resolveBin = (bin) =>
  bin.includes("/") ? (fs.existsSync(bin) ? bin : null) : (process.env.PATH ?? "").split(":").map((d) => path.join(d, bin)).find(fs.existsSync) ?? null;
const oneLine = (s, max = 60) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

// Versione e impronta: se non tornano lo strumento è failed, e lo si dice senza copiare output.
function verify(name, t, exec, cwd, errors) {
  const v = exec({ bin: t.bin, args: ["--version"], cwd });
  if (v.status === 127) {
    errors.push(`${name}: strumento non trovato`);
    return "missing";
  }
  if (t.version && !`${v.stdout}\n${v.stderr}`.includes(t.version)) {
    // L'output dello strumento non si copia: può contenere un valore.
    errors.push(`${name}: versione diversa da quella fissata (${t.version})`);
    return "failed";
  }
  // `false` solo nelle fixture; "version" per gli strumenti la cui impronta si verifica sul pacchetto.
  if (t.verify === false || t.verify === "version") return "ok";
  const file = resolveBin(t.bin);
  if (!file) {
    errors.push(`${name}: binario non trovato per il controllo dell'impronta`);
    return "failed";
  }
  const key = `${process.platform}-${process.arch}`;
  if (!t.sha256?.[key]) {
    errors.push(`${name}: nessuna impronta fissata per ${key}`);
    return "failed";
  }
  if (sha256(file) !== t.sha256[key]) {
    errors.push(`${name}: impronta del binario diversa da quella fissata`);
    return "failed";
  }
  return "ok";
}

// Il perimetro del task: i commit del proprio ramo non ancora nella base, anche se poi corretti.
// `null` se la base non è determinabile: chi chiama torna a tutta la storia, mai più stretto.
function branchRange(root, base) {
  if (!base) return null;
  try {
    const sha = execFileSync("git", ["merge-base", base, "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    return sha ? `${sha}..HEAD` : null;
  } catch {
    return null;
  }
}

// Due passate: la storia del solo ramo (o tutta la storia se la base non si determina) e la
// cartella di lavoro, che `detect` non guarda (`--no-git` non legge `.git`, quindi non porta in
// dote i rami degli altri task).
function gitleaksPasses(t, root, scope) {
  const range = branchRange(root, scope.base);
  return [range ? [...(t.args ?? []), `--log-opts=${range}`] : t.args ?? [], [...(t.args ?? []), "--no-git"]];
}

// Output illeggibile o strumento uscito male: nessun dettaglio (potrebbe contenere un segreto).
function runTool(name, t, { root, lockfile, outDir, exec, args: base = t.args }) {
  const reportFile = path.join(outDir, `${name}.raw.json`);
  const args = (base ?? []).map((a) =>
    a === "{rules}" ? RULES_DIR : a === "{config}" ? GITLEAKS_CONFIG : a === "{dir}" ? "." : a === "{lockfile}" ? path.basename(lockfile) : a === "{report}" ? reportFile : a,
  );
  fs.mkdirSync(outDir, { recursive: true });
  const r = exec({ bin: t.bin, args, cwd: root });
  let text = r.stdout;
  if (fs.existsSync(reportFile)) {
    text = fs.readFileSync(reportFile, "utf8");
    fs.rmSync(reportFile, { force: true });
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const finding = (f) => ({ tool: null, rule: null, severity: "unknown", file: "", line: null, commit: null, message: "", fixAvailable: false, grave: false, ...f });

const parse = {
  gitleaks: (json) =>
    (Array.isArray(json) ? json : []).map((f) =>
      // Di gitleaks si tengono solo posizione e regola: Match e Secret non si copiano mai.
      finding({ tool: "gitleaks", rule: String(f.RuleID ?? "segreto"), severity: "high", file: String(f.File ?? ""), line: f.StartLine ?? null, commit: f.Commit || null, message: "segreto rilevato" }),
    ),
  semgrep: (json) =>
    (json?.results ?? []).map((r) =>
      finding({ tool: "semgrep", rule: String(r.check_id ?? ""), severity: SEMGREP_SEVERITY[r.extra?.severity] ?? "unknown", file: String(r.path ?? ""), line: r.start?.line ?? null, message: oneLine(r.extra?.message, 120) || "segnalazione statica" }),
    ),
  npm: (json) =>
    Object.values(json?.vulnerabilities ?? {}).map((v) =>
      finding({ tool: "npm", rule: String(v.name ?? ""), severity: SEVERITIES.has(v.severity) ? v.severity : "unknown", file: "package-lock.json", message: "dipendenza vulnerabile", fixAvailable: !!v.fixAvailable }),
    ),
  "osv-scanner": (json) =>
    (json?.results ?? []).flatMap((r) =>
      (r.packages ?? []).flatMap((p) =>
        (p.vulnerabilities ?? []).map((v) =>
          finding({
            tool: "osv-scanner",
            rule: String(v.id ?? ""),
            severity: OSV_SEVERITY[String(v.database_specific?.severity ?? "").toLowerCase()] ?? "unknown",
            file: path.basename(r.source?.path ?? "") || "lockfile",
            message: "dipendenza vulnerabile",
            fixAvailable: (v.affected ?? []).some((a) => (a.ranges ?? []).some((x) => (x.events ?? []).some((e) => e.fixed))),
          }),
        ),
      ),
    ),
};

// Chi torna subito a chi sviluppa: un segreto vero, o una dipendenza critica che si può correggere.
const isGrave = (f) =>
  (f.tool === "gitleaks" && (f.severity === "high" || f.severity === "critical")) ||
  (DEP_TOOLS.has(f.tool) && f.severity === "critical" && f.fixAvailable);

// Un lockfile senza pacchetti (progetto vuoto) non ha niente da controllare: gli strumenti che lo
// leggono escono in errore, e non è un guasto della scansione.
const hasPackages = (file) => /"node_modules\/|"dependencies"\s*:\s*\{\s*"/.test(fs.readFileSync(file, "utf8"));

const SKIP_DIRS = new Set([".git", ".yano"]);
// node_modules e le sue copie messe da parte (node_modules.stale-*) sono dipendenze, non codice del progetto.
const skipDir = (name) => SKIP_DIRS.has(name) || name === "node_modules" || name.startsWith("node_modules.stale-");
const OWN_EXEMPT = new Set([".yano-scan-ignore.json"]);
const TEXT = /\.(m?js|cjs|jsx|tsx?|py|go|rb|php|ya?ml|json|env|toml|sh|pem|key|txt|html)$|^\.env/;
const walk = (dir, base = dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skipDir(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
};

// Controlli propri, in codice: pochi e ripetibili.
function ownChecks(root) {
  const found = [];
  const sensitive = /^\.env($|\.)|\.(pem|key|p12|pfx)$|^id_(rsa|ed25519|ecdsa)$/;
  for (const file of walk(root).sort()) {
    const full = path.join(root, file);
    const mode = fs.statSync(full).mode;
    if (sensitive.test(path.basename(file)) && mode & 0o044) {
      found.push(finding({ tool: "yano", rule: "file-sensibile-leggibile", severity: "medium", file, message: "file sensibile leggibile da gruppo o altri" }));
    }
    if (!TEXT.test(path.basename(file)) || fs.statSync(full).size > 512 * 1024) continue;
    // Il file delle eccezioni approvate descrive proprio le segnalazioni (es. 0.0.0.0 nei motivi): non è codice.
    if (OWN_EXEMPT.has(file)) continue;
    const lines = fs.readFileSync(full, "utf8").split("\n");
    const hit = (re) => lines.findIndex((l) => re.test(l)) + 1;
    const listen = hit(/['"]0\.0\.0\.0['"]/);
    if (listen) found.push(finding({ tool: "yano", rule: "ascolto-0.0.0.0", severity: "medium", file, line: listen, message: "il servizio ascolta su tutte le interfacce" }));
    const ORIGIN_HEADER = new RegExp(["access", "control", "allow", "origin"].join("-"), "i");
    const ALLOW_HEADER = new RegExp(["access", "control", "allow"].join("-"), "i");
    const wildcard = hit(ORIGIN_HEADER);
    if (wildcard && lines.some((l) => ORIGIN_HEADER.test(l) && /\*/.test(l)) && lines.some((l) => ALLOW_HEADER.test(l) && /credential/i.test(l))) {
      found.push(finding({ tool: "yano", rule: "cors-aperto", severity: "high", file, line: wildcard, message: "CORS aperto a tutti insieme alle credenziali" }));
    }
  }
  return found;
}

// Le eccezioni le scrive yano, solo dopo l'ok dell'utente (contratto v10). Senza motivo non valgono.
// Chi chiama decide quali file leggere: per i task solo quello della radice del progetto.
function loadIgnore(files, errors) {
  const list = [];
  for (const file of [files].flat().filter(Boolean)) list.push(...loadOne(file, errors));
  return list;
}

function loadOne(file, errors) {
  if (!fs.existsSync(file)) return [];
  let json;
  try {
    json = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    errors.push(".yano-scan-ignore.json non leggibile");
    return [];
  }
  const list = [];
  for (const [i, e] of (json?.ignore ?? []).entries()) {
    if (!String(e?.reason ?? "").trim()) {
      errors.push(`eccezione ${i + 1} senza motivo: ignorata`);
      continue;
    }
    if (!e.tool || !e.rule || !e.file) {
      errors.push(`eccezione ${i + 1} incompleta: ignorata`);
      continue;
    }
    list.push(e);
  }
  return list;
}

const matches = (ignore, f) =>
  ignore.find((e) => e.tool === f.tool && e.rule === f.rule && e.file === f.file && (e.line == null || e.line === f.line) && (e.commit == null || e.commit === f.commit));

const order = (a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.tool.localeCompare(b.tool) || a.rule.localeCompare(b.rule);

function summarize(report) {
  const bySeverity = Object.fromEntries([...SEVERITIES].map((s) => [s, report.findings.filter((f) => f.severity === s).length]));
  const lines = [
    `Scansione ${report.grave ? "GRAVE" : report.clean ? "pulita" : "non conclusa"}: ${report.findings.length} segnalazioni, ${report.suppressed.length} soppresse`,
    `Strumenti: ${report.tools.map((t) => `${t.name} ${t.status}${t.found ? ` (${t.found})` : ""}`).join(", ")}`,
    `Severità: ${Object.entries(bySeverity).filter(([, n]) => n).map(([s, n]) => `${s} ${n}`).join(", ") || "nessuna"}`,
  ];
  for (const f of report.findings.slice(0, 10)) lines.push(`- ${f.tool} ${f.rule} ${f.file}:${f.line ?? "?"}${f.grave ? " (grave)" : ""}`);
  if (report.findings.length > 10) lines.push(`- … altre ${report.findings.length - 10}`);
  for (const e of report.errors) lines.push(`! ${e}`);
  return lines.join("\n");
}

export function scan(dir, { tools = readTools(), exec = defaultExec, ignoreFile = path.join(dir, ".yano-scan-ignore.json"), outDir = path.join(dir, ".yano", "scan"), scope } = {}) {
  const root = path.resolve(dir);
  const errors = [];
  const raw = [];
  const entries = [];
  const lockfile = LOCKFILES.map((f) => path.join(root, f)).find((f) => fs.existsSync(f) && hasPackages(f));
  for (const name of Object.keys(tools).sort()) {
    const t = tools[name];
    const applicable = DEP_TOOLS.has(name) ? !!lockfile : true;
    const entry = { name, status: "ok", version: t.version ?? null, applicable, found: 0 };
    entries.push(entry);
    if (!applicable) {
      entry.status = "skipped";
      continue;
    }
    const state = verify(name, t, exec, root, errors);
    if (state !== "ok") {
      entry.status = state;
      continue;
    }
    const passes = name === "gitleaks" && scope ? gitleaksPasses(t, root, scope) : [t.args ?? []];
    const findings = [];
    const seen = new Set();
    let broken = false;
    for (const [i, args] of passes.entries()) {
      const json = runTool(name, t, { root, lockfile, outDir, exec, args });
      if (json === null) {
        broken = true;
        break;
      }
      for (const f of parse[name] ? parse[name](json) : []) {
        // Una segnalazione della cartella che la storia ha già trovato (stesso punto): una sola,
        // quella con il commit. Nessuna passata può cancellare una segnalazione dell'altra.
        const key = [f.rule, f.file, f.line].join("|");
        if (i > 0 && seen.has(key)) continue;
        seen.add(key);
        findings.push({ ...f, grave: isGrave(f) });
      }
    }
    if (broken) {
      entry.status = "failed";
      errors.push(`${name}: output non leggibile o strumento fallito`);
      continue;
    }
    entry.found = findings.length;
    raw.push(...findings);
  }
  raw.push(...ownChecks(root));
  const ignore = loadIgnore(ignoreFile, errors);
  const findings = [];
  const suppressed = [];
  const seen = new Set();
  for (const f of raw) {
    // Lo stesso advisory può arrivare da più pacchetti: in rapporto una volta sola.
    const key = [f.tool, f.rule, f.file, f.line, f.commit].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    const e = matches(ignore, f);
    if (e) suppressed.push({ ...f, reason: String(e.reason) });
    else findings.push(f);
  }
  findings.sort(order);
  suppressed.sort(order);
  const grave = findings.some((f) => f.grave);
  const clean = !errors.length && !grave && entries.every((t) => t.status === "ok" || t.status === "skipped");
  const report = { version: 1, dir: "", clean, grave, tools: entries, findings, suppressed, errors };
  return { report, summary: summarize(report) };
}

export function writeScan(outDir, { report, summary }, name = "report") {
  fs.mkdirSync(outDir, { recursive: true });
  const json = path.join(outDir, name === "report" ? "report.json" : `${name}.json`);
  const md = path.join(outDir, name === "report" ? "summary.md" : `${name}.md`);
  fs.writeFileSync(json, JSON.stringify(report, null, 2) + "\n");
  fs.writeFileSync(md, summary + "\n");
  return { report: json, summary: md };
}

// Uso diretto dentro il container del team (gli strumenti stanno nell'immagine): stampa il
// risultato in JSON, senza scrivere file. Il motore lo salva dove serve.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  // `--base <nome>` (modalità container): perimetro del ramo del task; senza, tutta la storia.
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--base");
  const base = at < 0 ? undefined : (argv[at + 1] ?? null);
  const [dir, ...ignoreFile] = at < 0 ? argv : [...argv.slice(0, at), ...argv.slice(at + 2)];
  const options = { ...(ignoreFile.length ? { ignoreFile } : {}), ...(at < 0 ? {} : { scope: { base } }) };
  process.stdout.write(JSON.stringify(scan(dir, options)));
}

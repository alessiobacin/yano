import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { scan, writeScan, readTools } from "../src/scan.mjs";
import { ROOT } from "../src/config.mjs";

const FIX = path.join(ROOT, "test/fixtures/scan");
const BIN = path.join(FIX, "bin/gitleaks.mjs");
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/lodash": { version: "4.17.11" } } }) + "\n";
// Valore finto, senza la forma di un segreto: gitleaks scansiona anche i test di yano stesso.
const SECRET = "valore finto, non un segreto";
const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// Progetto finto: un lockfile (così npm applicabile) e niente da segnalare per i controlli propri.
const project = (files = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-scan-"));
  fs.writeFileSync(path.join(dir, "package-lock.json"), LOCK);
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
};

const tools = (over = {}) =>
  Object.fromEntries(
    ["gitleaks", "semgrep", "npm", "osv-scanner"].map((name) => [
      name,
      { bin: path.join(FIX, "bin", `${name}.mjs`), version: "9.9.9", verify: false, ...over[name] },
    ]),
  );

// exec finto: la versione viene da --version, il resto dal JSON del caso.
const fakeExec = (caseName, patch = {}) => ({ bin, args }) => {
  const name = path.basename(bin, ".mjs");
  if (patch[name]) return patch[name]({ bin, args });
  if (args.includes("--version")) return { status: 0, stdout: `${name} version 9.9.9\n`, stderr: "" };
  const report = args[args.indexOf("--report-path") + 1];
  const json = fs.readFileSync(path.join(FIX, "cases", caseName, `${name}.json`), "utf8");
  if (report && report !== "-") fs.writeFileSync(report, json);
  return { status: 0, stdout: report ? "" : json, stderr: "" };
};

test("trova segreto, dipendenza critica con correzione e iniezione", () => {
  const { report, summary } = scan(project(), { tools: tools(), exec: fakeExec("grave") });
  const found = report.findings.map((f) => `${f.tool}:${f.rule}`);
  assert.ok(found.includes("gitleaks:generic-api-key"), JSON.stringify(found));
  assert.ok(found.includes("semgrep:yano.sql-injection"), JSON.stringify(found));
  assert.ok(found.includes("npm:lodash"), JSON.stringify(found));
  const secret = report.findings.find((f) => f.tool === "gitleaks");
  assert.deepEqual([secret.file, secret.line, secret.commit, secret.severity], ["src/config.js", 3, "abc1234", "high"]);
  const injection = report.findings.find((f) => f.tool === "semgrep");
  assert.deepEqual([injection.file, injection.line, injection.severity], ["app/page.js", 12, "high"]);
  assert.equal(report.grave, true);
  assert.equal(report.clean, false);
  // Il valore del segreto non compare né nel rapporto né nel riassunto.
  assert.equal(JSON.stringify(report).includes(SECRET), false);
  assert.equal(summary.includes(SECRET), false);
  assert.match(summary, /src\/config\.js:3/);
});

test("solo iniezione o dipendenza senza correzione: non è grave, va all'agente", () => {
  const { report } = scan(project(), { tools: tools(), exec: fakeExec("nofix") });
  assert.equal(report.grave, false);
  assert.equal(report.clean, true);
  assert.equal(report.findings[0].tool, "npm");
  assert.equal(report.findings[0].fixAvailable, false);
});

test("due esecuzioni sullo stesso input danno lo stesso rapporto", () => {
  const dir = project();
  const a = scan(dir, { tools: tools(), exec: fakeExec("grave") });
  const b = scan(dir, { tools: tools(), exec: fakeExec("grave") });
  assert.equal(JSON.stringify(a.report), JSON.stringify(b.report));
  assert.equal(a.summary, b.summary);
  assert.equal(a.report.dir, "");
  assert.deepEqual(JSON.parse(JSON.stringify(a.report)).tools.map((t) => t.name), ["gitleaks", "npm", "osv-scanner", "semgrep"]);
});

test("strumento assente non è pulito", () => {
  const { report } = scan(project(), { tools: tools(), exec: fakeExec("clean", { gitleaks: () => ({ status: 127, stdout: "", stderr: "" }) }) });
  assert.equal(report.clean, false);
  assert.equal(report.tools.find((t) => t.name === "gitleaks").status, "missing");
  assert.ok(report.errors.some((e) => /gitleaks/.test(e)), report.errors.join("\n"));
});

test("versione diversa da quella fissata: fallito", () => {
  const { report } = scan(project(), {
    tools: tools(),
    exec: (c) => (c.args.includes("--version") ? { status: 0, stdout: "gitleaks version 8.0.0\n", stderr: "" } : fakeExec("clean")(c)),
  });
  assert.equal(report.clean, false);
  assert.equal(report.tools.find((t) => t.name === "gitleaks").status, "failed");
  assert.ok(report.errors.some((e) => /versione diversa da quella fissata \(9\.9\.9\)/.test(e)), report.errors.join("\n"));
});

test("impronta del binario sbagliata: fallito, mai pulito", () => {
  const wrong = tools({ gitleaks: { verify: true, sha256: { [`${process.platform}-${process.arch}`]: "0".repeat(64) } } });
  const { report } = scan(project(), { tools: wrong, exec: fakeExec("clean") });
  assert.equal(report.tools.find((t) => t.name === "gitleaks").status, "failed");
  assert.equal(report.clean, false);
  const right = tools({ gitleaks: { verify: true, sha256: { [`${process.platform}-${process.arch}`]: sha(BIN) } } });
  assert.equal(scan(project(), { tools: right, exec: fakeExec("clean") }).report.clean, true);
});

test("strumento non applicabile è skipped, non fallito", () => {
  const dir = project();
  fs.rmSync(path.join(dir, "package-lock.json"));
  const { report } = scan(dir, { tools: tools(), exec: fakeExec("clean") });
  assert.deepEqual(report.tools.filter((t) => t.name !== "gitleaks" && t.name !== "semgrep").map((t) => t.status), ["skipped", "skipped"]);
  assert.equal(report.clean, true);
});

test("eccezione con motivo sopprime; senza motivo è un errore segnalato", () => {
  const dir = project({
    ".yano-scan-ignore.json": JSON.stringify({ version: 1, ignore: [{ tool: "gitleaks", rule: "generic-api-key", file: "src/config.js", reason: "chiave finta di un fixture" }] }),
  });
  const ok = scan(dir, { tools: tools(), exec: fakeExec("ignore") }).report;
  assert.equal(ok.grave, false);
  assert.equal(ok.findings.some((f) => f.tool === "gitleaks"), false);
  assert.equal(ok.suppressed.length, 1);
  assert.equal(ok.suppressed[0].reason, "chiave finta di un fixture");
  const bad = project({ ".yano-scan-ignore.json": JSON.stringify({ version: 1, ignore: [{ tool: "gitleaks", rule: "generic-api-key", file: "src/config.js" }] }) });
  const r = scan(bad, { tools: tools(), exec: fakeExec("ignore") }).report;
  assert.equal(r.suppressed.length, 0);
  assert.equal(r.findings.some((f) => f.tool === "gitleaks"), true);
  assert.equal(r.clean, false);
  assert.ok(r.errors.some((e) => /motivo/.test(e)), r.errors.join("\n"));
});

test("controlli propri: permessi larghi, ascolto su 0.0.0.0, CORS aperto", () => {
  const dir = project({
    ".env": "SECRET=1\n",
    "server.js": 'app.listen(3000, "0.0.0.0");\nres.setHeader("Access-Control-Allow-Origin", "*");\nres.setHeader("Access-Control-Allow-Credentials", "true");\n',
  });
  fs.chmodSync(path.join(dir, ".env"), 0o644);
  const { report } = scan(dir, { tools: tools(), exec: fakeExec("clean") });
  const rules = report.findings.map((f) => f.rule);
  assert.ok(rules.includes("file-sensibile-leggibile"), JSON.stringify(rules));
  assert.ok(rules.includes("ascolto-0.0.0.0"), JSON.stringify(rules));
  assert.ok(rules.includes("cors-aperto"), JSON.stringify(rules));
  assert.equal(report.findings.find((f) => f.rule === "cors-aperto").line, 2);
  assert.equal(report.findings.find((f) => f.rule === "ascolto-0.0.0.0").line, 1);
  assert.ok(report.findings.every((f) => f.tool === "yano"));
  fs.chmodSync(path.join(dir, ".env"), 0o600);
  const quiet = scan(dir, { tools: tools(), exec: fakeExec("clean") });
  assert.equal(quiet.report.findings.some((f) => f.rule === "file-sensibile-leggibile"), false);
});

test("writeScan scrive rapporto e riassunto, senza valori", () => {
  const dir = project();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "yano-scan-out-"));
  const result = scan(dir, { tools: tools(), exec: fakeExec("grave") });
  const files = writeScan(out, result);
  assert.ok(files.report.endsWith("report.json"));
  assert.ok(files.summary.endsWith("summary.md"));
  const text = fs.readFileSync(files.report, "utf8");
  assert.equal(text.includes(SECRET), false);
  assert.equal(JSON.parse(text).grave, true);
  assert.match(fs.readFileSync(files.summary, "utf8"), /gitleaks/);
});

test("il file degli strumenti si legge dal percorso e risolve i bin relativi", () => {
  const tools = readTools(path.join(FIX, "tools.json"));
  assert.equal(tools.gitleaks.version, "9.9.9");
  assert.ok(path.isAbsolute(tools.gitleaks.bin));
  assert.ok(fs.existsSync(tools.gitleaks.bin));
});

test("eccezioni: valgono sia quelle del progetto sia quelle appena scritte nel worktree", () => {
  const worktree = project({
    ".yano-scan-ignore.json": JSON.stringify({ version: 1, ignore: [{ tool: "npm", rule: "lodash", file: "package-lock.json", reason: "falso positivo dimostrato" }] }),
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yano-scan-root-"));
  fs.writeFileSync(path.join(root, ".yano-scan-ignore.json"), JSON.stringify({ version: 1, ignore: [{ tool: "gitleaks", rule: "generic-api-key", file: "src/config.js", reason: "chiave finta" }] }));
  const { report } = scan(worktree, {
    tools: tools(),
    exec: fakeExec("grave"),
    ignoreFile: [path.join(root, ".yano-scan-ignore.json"), path.join(worktree, ".yano-scan-ignore.json")],
  });
  assert.equal(report.suppressed.length, 2, JSON.stringify(report.suppressed));
  assert.equal(report.grave, false);
  assert.deepEqual(report.findings.map((f) => f.tool), ["semgrep"]);
});

test("lo stesso advisory da più pacchetti compare una volta sola", () => {
  const twice = JSON.stringify([{ RuleID: "generic-api-key", File: "src/config.js", StartLine: 3, Commit: "abc1234" }, { RuleID: "generic-api-key", File: "src/config.js", StartLine: 3, Commit: "abc1234" }]);
  const dup = ({ args }) => (args.includes("--version") ? { status: 0, stdout: "gitleaks version 9.9.9", stderr: "" } : { status: 0, stdout: twice, stderr: "" });
  const { report } = scan(project(), { tools: tools(), exec: fakeExec("clean", { gitleaks: dup }) });
  assert.equal(report.findings.length, 1);
});

// Difetti trovati in review: gli strumenti la cui impronta si verifica sul pacchetto (npm, semgrep)
// usano "verify": "version" nel file vero; senza gestirlo, in produzione risultavano sempre falliti.
test('"verify": "version" vale come versione fissata, senza impronta del binario', () => {
  const versioned = Object.fromEntries(
    ["gitleaks", "semgrep", "npm", "osv-scanner"].map((name) => [name, { bin: path.join(FIX, "bin", `${name}.mjs`), version: "9.9.9", verify: "version" }]),
  );
  const { report } = scan(project(), { tools: versioned, exec: fakeExec("clean") });
  assert.deepEqual(report.errors, []);
  assert.equal(report.clean, true);
  assert.equal(report.tools.find((t) => t.name === "npm").status, "ok");
  assert.equal(report.tools.find((t) => t.name === "semgrep").status, "ok");
});

test("il riassunto non contiene percorsi assoluti", () => {
  const dir = project();
  const { summary } = scan(dir, { tools: tools(), exec: fakeExec("grave") });
  assert.equal(summary.includes(dir), false, summary);
  assert.match(summary, /src\/config\.js:3/);
});

test("un errore non copia l'output dello strumento: potrebbe contenere un valore", () => {
  const leaky = fakeExec("clean", {
    gitleaks: ({ args }) => (args.includes("--version") ? { status: 0, stdout: `gitleaks version 8.0.0 ${SECRET}`, stderr: "" } : { status: 0, stdout: "[]", stderr: "" }),
  });
  const { report, summary } = scan(project(), { tools: tools(), exec: leaky });
  assert.equal(report.tools.find((t) => t.name === "gitleaks").status, "failed");
  assert.equal(JSON.stringify(report).includes(SECRET), false);
  assert.equal(summary.includes(SECRET), false);
  assert.match(report.errors.join("\n"), /versione diversa da quella fissata/);
});

test("il file vero degli strumenti: versione sempre, impronta o verify:version, mai verify:false", () => {
  const real = readTools(path.join(ROOT, "src/scan/tools.json"));
  const key = `linux-${process.arch}`; // gli strumenti girano nel contenitore Linux
  for (const [name, t] of Object.entries(real)) {
    assert.ok(t.version, `${name}: manca la versione`);
    assert.notEqual(t.verify, false, `${name}: verify:false vale solo nelle fixture`);
    assert.ok(t.sha256?.[key] || t.verify === "version", `${name}: senza impronta per ${key}`);
  }
  assert.equal(real.npm.verify, "version");
  assert.equal(real.semgrep.verify, "version");
  assert.ok(real.gitleaks.sha256?.["linux-arm64"]);
  assert.ok(real["osv-scanner"].sha256?.["linux-arm64"]);
});

test("lockfile senza pacchetti: niente da controllare, skipped e non fallito", () => {
  const dir = project({ "package-lock.json": "{}\n" });
  const { report } = scan(dir, { tools: tools(), exec: fakeExec("clean") });
  assert.deepEqual(report.tools.filter((t) => t.name === "npm" || t.name === "osv-scanner").map((t) => t.status), ["skipped", "skipped"]);
  assert.deepEqual(report.errors, []);
  assert.equal(report.clean, true);
});

test("i sorgenti di yano non contengono valori con la forma che gitleaks segnala", () => {
  // Il repo di yano si scansiona da solo: un valore finto scritto per intero nei test fa un finding
  // "segreto" a ogni scansione (stripe-access-token, curl-auth-header). I test lo compongono a runtime.
  const shapes = [/\bsk_(?:live|test)_[A-Za-z0-9]{10,}/, /\bsk-[A-Za-z0-9_-]{20,}/, /curl\s[^\n]*-H\s+['"]?authorization\s*:/i];
  const skip = new Set(["node_modules", ".git", ".yano"]);
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return skip.has(e.name) ? [] : walk(full);
      return /\.(m?js|cjs|json|md|ts|ya?ml|sh)$/.test(e.name) ? [full] : [];
    });
  for (const file of walk(ROOT)) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (const [i, line] of lines.entries()) {
      for (const shape of shapes) assert.doesNotMatch(line, shape, `${path.relative(ROOT, file)}:${i + 1}`);
    }
  }
});

test("controlli propri: il file delle eccezioni approvate non segnala se stesso (motivi con 0.0.0.0)", async () => {
  const { default: fs } = await import("node:fs");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");
  const { scan } = await import("../src/scan.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-own-"));
  fs.writeFileSync(path.join(dir, ".yano-scan-ignore.json"), JSON.stringify({ version: 1, ignore: [{ tool: "yano", rule: "ascolto-0.0.0.0", file: "a.mjs", reason: "il literal '0.0.0.0' è solo in un test" }] }, null, 2));
  fs.writeFileSync(path.join(dir, "server.mjs"), "server.listen(80, '0.0.0.0');\n");
  const { report } = scan(dir, { tools: [], outDir: path.join(dir, ".yano", "scan") });
  const own = report.findings.filter((f) => f.rule === "ascolto-0.0.0.0").map((f) => f.file);
  assert.deepEqual(own, ["server.mjs"]);
});

test("controlli propri: il codice di src/scan.mjs non segnala se stesso", () => {
  const dir = project();
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "src/scan.mjs"), path.join(dir, "src/scan.mjs"));
  const { report } = scan(dir, { tools: [], outDir: path.join(dir, ".yano", "scan") });
  assert.deepEqual(report.findings.filter((f) => f.file === "src/scan.mjs"), []);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as engine from "../src/engine.mjs";
import { scan } from "../src/scan.mjs";
import { ROOT, loadPlaybook } from "../src/config.mjs";
import { planProofs, approveProofs } from "./fixtures/proofs.mjs";

// HOME/TMPDIR isolati: nessun accesso a ~/.yano o ~/.ssh reali.
const TMP = fs.mkdtempSync(path.join("/work/tmp/t119", "ownchecks-"));
process.env.HOME = path.join(TMP, "home");
process.env.TMPDIR = path.join(TMP, "tmp");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.TMPDIR, { recursive: true });
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const FIX = path.join(ROOT, "test/fixtures/scan");
const tools = () =>
  Object.fromEntries(
    ["gitleaks", "semgrep", "npm", "osv-scanner"].map((name) => [name, { bin: path.join(FIX, "bin", `${name}.mjs`), version: "9.9.9", verify: false }]),
  );
// exec finto: gli strumenti esterni non trovano nulla; le segnalazioni vere vengono dai
// controlli propri di yano (`ownChecks`), che girano sul progetto.
const cleanExec = ({ bin, args }) => {
  const name = path.basename(bin, ".mjs");
  if (args.includes("--version")) return { status: 0, stdout: `${name} version 9.9.9\n`, stderr: "" };
  const report = args[args.indexOf("--report-path") + 1];
  const json = fs.readFileSync(path.join(FIX, "cases/clean", `${name}.json`), "utf8");
  if (report && report !== "-") fs.writeFileSync(report, json);
  return { status: 0, stdout: report ? "" : json, stderr: "" };
};

// Le 5 segnalazioni reali: le stesse righe del repository. Le stringhe si compongono a pezzi,
// così il file di test non è a sua volta un finding dello scanner.
const LISTEN = ["0", "0", "0", "0"].join(".");
const header = (name) => `res.setHeader("${name}", `;
const ORIGIN = ["Access", "Control", "Allow", "Origin"].join("-");
const CREDS = ["Access", "Control", "Allow", "Credentials"].join("-");
const at = (line, body) => [...Array(line - 1).fill("// fixture"), body].join("\n") + "\n";
const REAL = {
  "broker/test/mfa-login.test.mjs": at(70, `for (const bad of ['${LISTEN}']) assert.ok(bad);`),
  "broker/test/release.test.mjs": at(51, `const l = "${LISTEN}";`),
  "test/statuspage.test.mjs": at(98, `const l = "${LISTEN}";`),
  "test/suite-isolation.test.mjs": at(90, `app.listen(3000, "${LISTEN}");`),
  "src/scan.mjs": at(184, [
    `${header(ORIGIN)}${'"*"'});`,
    `${header(CREDS)}${'"true"'});`,
  ].join("\n")),
};

const project = () => {
  const dir = fs.mkdtempSync(path.join(TMP, "proj-"));
  fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/lodash": { version: "4.17.11" } } }) + "\n");
  for (const [name, body] of Object.entries(REAL)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
};

const scanOf = (dir) => scan(dir, { tools: tools(), exec: cleanExec, outDir: path.join(TMP, "out"), ignoreFile: path.join(TMP, "no-ignore.json") });

const make = () => engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: path.join(TMP, "wt"), port: 3110 }).task;
const send = (t, role, verdict, extra = {}) => {
  const a = t.assignments[role];
  const models = [a?.kind === "review" || a?.kind === "gate" ? "controllore" : "autore"];
  const plan = a?.kind === "work" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip ? { paths: ["src/"], tests: planProofs(t, extra.skip) } : {};
  const r = engine.submit(t, role, { assignmentId: a?.id, verdict, summary: "s", models, ...plan, ...extra });
  assert.ok(r.ok, r.error);
  if (a?.kind === "work" && t.steps[a.step].status === "waiting_proof") approveProofs(engine, t, extra.skip);
  if (a?.kind === "review" && verdict === "approved" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip) engine.admit(t);
  return r;
};
const visualDone = (t) => {
  if (t.steps.visual?.status !== "visual_qa") return null;
  const r = engine.visualResult(t, "visual", { status: "ok", summary: "QA visuale superata", findings: [] });
  assert.ok(r.ok, r.error);
  return r;
};
const toScan = () => {
  const t = make();
  send(t, "backend", "done");
  send(t, "cto", "approved");
  send(t, "backend", "done");
  send(t, "reviewer", "approved");
  send(t, "frontend", "done");
  send(t, "reviewer", "approved");
  visualDone(t);
  send(t, "qa", "passed");
  assert.equal(t.steps.scan.status, "scanning");
  return t;
};
const afterFixes = (t) => {
  send(t, "backend", "done");
  send(t, "reviewer", "approved");
  send(t, "frontend", "done");
  send(t, "reviewer", "approved");
  visualDone(t);
  send(t, "qa", "passed");
  assert.equal(t.steps.scan.status, "scanning");
};
const okResult = (t, dir) => {
  const { report, summary } = scanOf(dir);
  return engine.scanResult(t, "scan", { status: "ok", ...report, summary });
};
const judge = (t, extra = {}) =>
  engine.submit(t, "security", { assignmentId: t.assignments.security?.id, verdict: "done", summary: "giudizio", models: ["security"], ...extra });

const EXPECTED = [
  { tool: "yano", rule: "cors-aperto", file: "src/scan.mjs", line: 184, commit: null },
  { tool: "yano", rule: "ascolto-0.0.0.0", file: "broker/test/mfa-login.test.mjs", line: 70, commit: null },
  { tool: "yano", rule: "ascolto-0.0.0.0", file: "broker/test/release.test.mjs", line: 51, commit: null },
  { tool: "yano", rule: "ascolto-0.0.0.0", file: "test/statuspage.test.mjs", line: 98, commit: null },
  { tool: "yano", rule: "ascolto-0.0.0.0", file: "test/suite-isolation.test.mjs", line: 90, commit: null },
];

test("le 5 segnalazioni reali sono nel rapporto, non gravi, e dello scanner locale", () => {
  const { report } = scanOf(project());
  assert.equal(report.grave, false);
  assert.equal(report.findings.length, 5, JSON.stringify(report.findings.map((f) => `${f.rule} ${f.file}:${f.line}`)));
  for (const e of EXPECTED) assert.ok(report.findings.some((f) => f.tool === e.tool && f.rule === e.rule && f.file === e.file && f.line === e.line), JSON.stringify(e));
  assert.deepEqual([...new Set(report.findings.map((f) => f.grave))], [false]);
});

test("il file di test non introduce finding propri", () => {
  const dir = fs.mkdtempSync(path.join(TMP, "self-"));
  fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/lodash": { version: "4.17.11" } } }) + "\n");
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.copyFileSync(fileURLToPath(import.meta.url), path.join(dir, "test/scan-ownchecks-suppressions.test.mjs"));
  const { report } = scan(dir, { tools: {} });
  assert.deepEqual(report.findings.filter((f) => f.tool === "yano"), []);
});

test("primo giro con le 5 non gravi: torna agli sviluppatori, nessun incarico a security", () => {
  const t = toScan();
  const dir = project();
  const r = okResult(t, dir);
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.scan.status, "pending");
  assert.equal(t.steps.security.status, "pending");
  assert.equal(t.assignments.security, undefined);
  assert.deepEqual(Object.keys(t.assignments).sort(), ["backend", "frontend"]);
  for (const role of ["backend", "frontend"]) {
    for (const e of EXPECTED) assert.match(t.steps[role].feedback.at(-1), new RegExp(`${e.file.replace(/[.]/g, "\\.")}:${e.line} ${e.rule}`));
  }
});

test("secondo giro stesse 5 chiavi: giudizio a security con i 5 rilievi nel brief", () => {
  const t = toScan();
  const dir = project();
  assert.ok(okResult(t, dir).ok);
  afterFixes(t);
  const r = okResult(t, dir);
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.scan.status, "judging");
  assert.deepEqual(Object.keys(t.assignments), ["security"]);
  const d = r.effects.find((e) => e.type === "dispatch");
  assert.deepEqual([d.role, d.assignment.step, d.assignment.kind], ["security", "scan", "judgment"]);
  const brief = engine.brief(t, t.assignments.security);
  assert.match(brief, /già bocciato una volta gli stessi rilievi/);
  assert.match(brief, /Rilievi rilevanti \(senza valori\):/);
  assert.doesNotMatch(brief, /Rilievi gravi/);
  for (const e of EXPECTED) assert.ok(brief.includes(`- yano ${e.rule} ${e.file}:${e.line}`), brief);
});

test("suppressions valide per le 5: pending.kind scan in attesa dell'utente, nessun file scritto", () => {
  const t = toScan();
  const dir = project();
  const worktree = fs.mkdtempSync(path.join(TMP, "wt-"));
  t.worktree = worktree;
  assert.ok(okResult(t, dir).ok);
  afterFixes(t);
  assert.ok(okResult(t, dir).ok);
  const suppressions = EXPECTED.map((e, i) => ({ ...e, reason: `falso positivo dimostrato numero ${i + 1}` }));
  // Una soppressione non corrispondente o ripetuta è rifiutata con l'errore esistente.
  let bad = judge(t, { suppressions: [{ ...suppressions[0], rule: "altra-regola", reason: "x" }] });
  assert.equal(bad.error, "suppressione 1 non corrisponde a una segnalazione grave: yano altra-regola src/scan.mjs:184");
  bad = judge(t, { suppressions: [suppressions[0], suppressions[0]] });
  assert.equal(bad.error, "suppressione 2 ripetuta: yano cors-aperto src/scan.mjs:184");
  assert.equal(t.steps.scan.status, "judging");
  const r = judge(t, { suppressions });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.scan.status, "approval");
  assert.equal(t.pending.kind, "scan");
  assert.equal(t.pending.step, "scan");
  assert.equal(t.pending.entries.length, 5);
  for (const e of EXPECTED) {
    const hit = t.pending.entries.find((p) => p.tool === e.tool && p.rule === e.rule && p.file === e.file && p.line === e.line);
    assert.ok(hit, JSON.stringify(e));
    assert.equal(hit.commit, null);
    assert.ok(String(hit.reason).trim());
  }
  assert.equal(fs.existsSync(path.join(worktree, ".yano-scan-ignore.json")), false, "nessuna scrittura nel worktree");
  assert.equal(fs.existsSync(path.join(dir, ".yano-scan-ignore.json")), false, "il motore non scrive il file: lo fa il daemon dopo l'ok");
});

test("ok dell'utente: solo effetto scan-ignore con le 5 voci (nessuna soppressione automatica)", () => {
  const t = toScan();
  const dir = project();
  assert.ok(okResult(t, dir).ok);
  afterFixes(t);
  assert.ok(okResult(t, dir).ok);
  const suppressions = EXPECTED.map((e, i) => ({ ...e, reason: `falso positivo dimostrato numero ${i + 1}` }));
  assert.ok(judge(t, { suppressions }).ok);
  const r = engine.decisionScan(t, { ok: true, by: "Alessio" });
  assert.ok(r.ok, r.error);
  const ignore = r.effects.filter((e) => e.type === "scan-ignore");
  assert.equal(ignore.length, 1);
  assert.equal(ignore[0].entries.length, 5);
  for (const e of EXPECTED) assert.ok(ignore[0].entries.some((p) => p.tool === e.tool && p.rule === e.rule && p.file === e.file && p.line === e.line));
  assert.equal(t.pending, undefined);
  assert.equal(t.steps.scan.status, "scanning");
});

test("judgment senza suppressions o con []: torna a fullstack con le 5 chiavi, nessun pending", () => {
  for (const extra of [{}, { suppressions: [] }]) {
    const t = toScan();
    const dir = project();
    assert.ok(okResult(t, dir).ok);
    afterFixes(t);
    assert.ok(okResult(t, dir).ok);
    const r = judge(t, extra);
    assert.ok(r.ok, r.error);
    assert.equal(t.steps.scan.status, "pending");
    assert.equal(t.pending, undefined);
    assert.deepEqual(Object.keys(t.assignments).sort(), ["backend", "frontend"]);
    for (const e of EXPECTED) assert.match(t.steps.backend.feedback.at(-1), new RegExp(`yano ${e.rule.replace(/[.]/g, "\\.")} ${e.file.replace(/[.]/g, "\\.")}:${e.line}`));
  }
});

test("finding non deterministici o non gravi restano ignorati: la scansione chiude done", () => {
  const t = toScan();
  const findings = [
    { tool: "gitleaks", rule: "generic-api-key", file: "src/config.js", line: 3, commit: null, severity: "high", grave: false },
    { tool: "yano", rule: "file-sensibile-leggibile", file: ".env", line: null, commit: null, severity: "medium", grave: false },
    { tool: "semgrep", rule: "yano.sql-injection", file: "app/page.js", line: 12, commit: null, severity: "high", grave: false },
  ];
  const r = engine.scanResult(t, "scan", { status: "ok", clean: true, grave: false, summary: "Scansione pulita", findings });
  assert.ok(r.ok, r.error);
  assert.equal(t.steps.scan.status, "done");
  assert.equal(t.assignments.security.step, "security");
});
